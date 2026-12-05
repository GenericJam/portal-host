/**
 * The pi side: entries and events as omp's guest reads them, snapshot
 * chunks, dialogs raced against a phone, the registry the directory host
 * reads, and the Collab host end to end over a localhost relay.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { join } from "node:path";
import type { Json, PiEntry, UI } from "../src/pi/api.ts";
import { CollabHost, PROTO, type Session } from "../src/pi/collab.ts";
import { hostLink, listHosts, publish, registryDir } from "../src/pi/registry.ts";
import { createPiExtension } from "../src/pi/extension.ts";
import { Prompts } from "../src/pi/prompts.ts";
import { CHUNK_BYTES, MAX_ITEM, capEvent, chunks, compactionEvent, entries, entry } from "../src/pi/translate.ts";
import { NO, type Question, YES, wrapDialogs } from "../src/pi/ui.ts";
import { b64 } from "../src/text.ts";
import { decode, encode } from "../src/wire.ts";
import { startRelay } from "./support/relay.ts";

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const c of cleanups.splice(0).reverse()) c();
});

async function waitFor(check: () => boolean, ms = 4000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await Bun.sleep(10);
	}
}

const at = "2026-12-04T22:26:39.373Z";
const e = (id: string, fields: Json): PiEntry => ({ type: "message", id, parentId: null, timestamp: at, ...fields });

describe("pi entries as omp's", () => {
	test("model_change gets omp's one model; ! commands are asides; bookkeeping and system messages aren't sent", () => {
		expect(
			entry({ type: "model_change", id: "a", parentId: null, timestamp: at, provider: "anthropic", modelId: "claude" }),
		).toEqual({
			type: "model_change",
			id: "a",
			parentId: null,
			timestamp: at,
			model: "anthropic/claude",
		});
		expect(entry(e("b", { message: { role: "bashExecution", command: "ls", output: "a\nb", exitCode: 0 } }))).toMatchObject({
			type: "custom_message",
			content: "$ ls\na\nb",
			display: true,
		});
		expect(
			entry(e("c", { message: { role: "bashExecution", command: "ls", output: "", excludeFromContext: true } })),
		).toBeUndefined();
		expect(entry(e("d", { message: { role: "system", content: "You are pi" } }))).toBeUndefined();
		for (const type of ["session_info", "label", "custom", "usage", "context_edit"]) {
			expect(entry({ type, id: "x", parentId: null, timestamp: at })).toBeUndefined();
		}
		const user = e("u", { message: { role: "user", content: [{ type: "text", text: "hi" }] } });
		expect(entry(user)).toEqual(user);
		const compaction = {
			type: "compaction",
			id: "k",
			parentId: "u",
			timestamp: at,
			summary: "s",
			firstKeptEntryId: "u",
			tokensBefore: 9,
		};
		expect(entries([user, e("d", { message: { role: "system", content: "" } }), compaction])).toEqual([user, compaction]);
	});

	test("an entry or tool output too big for a relay frame keeps its shape, not its content", () => {
		const big = "x".repeat(MAX_ITEM + 10);
		const message = entry(
			e("m", { message: { role: "toolResult", toolCallId: "t", toolName: "read", content: [{ type: "text", text: big }] } }),
		);
		expect(JSON.stringify(message).length).toBeLessThan(10_000);
		expect(message).toMatchObject({ type: "message", message: { role: "toolResult", toolCallId: "t" } });
		const tool = capEvent({ type: "tool_execution_update", toolCallId: "t", toolName: "bash", args: {}, partialResult: big });
		expect(JSON.stringify(tool).length).toBeLessThan(10_000);
		const update = capEvent({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: big }] } });
		expect(update).toMatchObject({ type: "message_update", message: { role: "assistant" } });
		expect(JSON.stringify(update).length).toBeLessThan(10_000);
		const notice = capEvent({ type: "notice", level: "info", message: big });
		expect(notice).toMatchObject({ type: "notice", level: "info" });
		expect(JSON.stringify(notice).length).toBeLessThan(20_000);
		const result = entry(e("r", { message: { role: "toolResult", toolCallId: "t", content: [], details: { diff: "x" } } }));
		expect(result?.message).toEqual({ role: "toolResult", toolCallId: "t", content: [] });
	});

	test("pi's compaction events are omp's auto_compaction ones", () => {
		expect(compactionEvent("session_before_compact", {})).toMatchObject({ type: "auto_compaction_start" });
		expect(compactionEvent("session_compact", { willRetry: true })).toEqual({
			type: "auto_compaction_end",
			aborted: false,
			willRetry: true,
		});
		expect(compactionEvent("session_compact_failed", { error: "boom" })).toEqual({
			type: "auto_compaction_end",
			aborted: false,
			willRetry: false,
			errorMessage: "boom",
		});
	});

	test("snapshot chunks: in order, each at most 512 KiB unless one entry alone is bigger, one empty chunk for none", () => {
		const items = Array.from({ length: 40 }, (_, i) => ({
			type: "custom_message",
			id: String(i),
			content: "y".repeat(i === 7 ? 600_000 : 50_000),
		}));
		const parts = chunks(items);
		expect(parts.flat()).toEqual(items);
		for (const part of parts) {
			if (part.length > 1) expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThanOrEqual(CHUNK_BYTES);
		}
		expect(parts.find(p => p.some(i => i.id === "7"))).toHaveLength(1);
		expect(chunks([])).toEqual([[]]);
	});
});

/** A terminal whose dialogs wait until answered by hand or dismissed through their signal. */
function terminal() {
	const open: Array<{ kind: string; answer: (v: unknown) => void; dismissed: () => boolean }> = [];
	const dialog = (kind: string, dismissedValue: unknown) => (_a: unknown, _b?: unknown, opts?: { signal?: AbortSignal }) => {
		const { promise, resolve } = Promise.withResolvers<unknown>();
		opts?.signal?.addEventListener("abort", () => resolve(dismissedValue));
		open.push({ kind, answer: resolve, dismissed: () => opts?.signal?.aborted === true });
		return promise;
	};
	const ui = {
		select: dialog("select", undefined),
		confirm: dialog("confirm", false),
		input: dialog("input", undefined),
		editor: dialog("editor", undefined),
		notify() {},
	} as unknown as UI;
	return { ui, open };
}

/** Phones that remember each question and can answer it. */
function phones() {
	const asked: Array<{ question: Question; answer: (v: string | undefined) => void; withdrawn: boolean }> = [];
	const ask = (question: Question, answered: (v: string | undefined) => void) => {
		const q = { question, answer: answered, withdrawn: false };
		asked.push(q);
		return () => {
			q.withdrawn = true;
		};
	};
	return { ask, asked };
}

describe("dialogs raced against the phones", () => {
	test("a phone's answer wins: the terminal's dialog is dismissed; confirm is a Yes/No select", async () => {
		const t = terminal();
		const p = phones();
		const restore = wrapDialogs(t.ui, p.ask);
		const confirmed = t.ui.confirm("Delete?", "rm -rf build");
		expect(p.asked[0].question).toEqual({ kind: "select", title: "Delete?\nrm -rf build", options: [YES, NO], approval: true });
		p.asked[0].answer(YES);
		expect(await confirmed).toBe(true);
		expect(t.open[0].dismissed()).toBe(true);
		expect(p.asked[0].withdrawn).toBe(true);

		const picked = t.ui.select("Pick", ["a", "b"]);
		p.asked[1].answer("not offered");
		expect(await picked).toBeUndefined();
		restore();
		expect(t.ui.select("Plain", ["a"])).toBeInstanceOf(Promise);
		expect(p.asked).toHaveLength(2);
	});

	test("the terminal's answer wins: the phones' question is withdrawn; input goes as an editor question", async () => {
		const t = terminal();
		const p = phones();
		wrapDialogs(t.ui, p.ask);
		const typed = t.ui.input("Branch name?", "main");
		expect(p.asked[0].question).toEqual({ kind: "editor", title: "Branch name?" });
		t.open[0].answer("feature");
		expect(await typed).toBe("feature");
		expect(p.asked[0].withdrawn).toBe(true);
		// A late phone answer changes nothing.
		p.asked[0].answer("late");
	});

	test("long options reach the phones clipped and distinct, and map back to the originals", async () => {
		const t = terminal();
		const p = phones();
		wrapDialogs(t.ui, p.ask);
		const long = "z".repeat(5000);
		const picked = t.ui.select("t".repeat(10_000), [`${long}1`, `${long}2`, "short"]);
		const q = p.asked[0].question as { title: string; options: string[] };
		expect(q.title.length).toBeLessThanOrEqual(2000);
		expect(new Set(q.options).size).toBe(3);
		for (const o of q.options) expect(o.length).toBeLessThanOrEqual(500);
		p.asked[0].answer(q.options[1]);
		expect(await picked).toBe(`${long}2`);
	});

	test("wrapping twice wraps once", async () => {
		const t = terminal();
		const p = phones();
		wrapDialogs(t.ui, p.ask);
		wrapDialogs(t.ui, p.ask);
		void t.ui.select("Once?", ["y"]);
		expect(p.asked).toHaveLength(1);
	});
});

describe("the registry", () => {
	test("the host lists a published pi session and fetches its link through the socket; a wrong bearer gets nothing", async () => {
		const dir = registryDir();
		const link = "relay.example.com/r/RoomRoomRoom.key";
		const published = await publish({
			snapshot: () => ({
				generation: 1,
				sessionId: "01a2432a-aa63-7600-831a-f75f26055429",
				sessionName: "pi work",
				cwd: "/w",
				model: null,
				startedAt: 1,
				participants: 0,
				relayConnected: true,
				busy: false,
				inputRequired: false,
				access: "control",
				agent: "pi",
			}),
			link: () => link,
		});
		cleanups.push(() => published.close());
		const hosts = await listHosts();
		expect(hosts).toEqual([
			expect.objectContaining({ instanceId: published.instanceId, pid: process.pid, sessionName: "pi work", agent: "pi" }),
		]);
		expect(await hostLink(published.instanceId)).toEqual({ ok: true, value: link });
		// The link isn't on disk.
		for (const name of readdirSync(dir)) {
			if (name.endsWith(".json")) expect(Bun.file(join(dir, name)).text()).resolves.not.toContain("RoomRoomRoom");
		}
		const answer = await new Promise<string>(resolve => {
			const conn = createConnection(join(dir, `${published.instanceId}.sock`));
			let got = "";
			conn.on("connect", () => conn.write(`${JSON.stringify({ op: "link", bearer: "guess" })}\n`));
			conn.on("data", d => (got += d));
			conn.on("close", () => resolve(got));
		});
		expect(JSON.parse(answer)).toEqual({ ok: false, error: "not allowed" });
		published.close();
		expect(existsSync(join(dir, `${published.instanceId}.json`))).toBe(false);
	});

	test("a file whose pi is gone is removed", async () => {
		const dir = registryDir();
		const file = join(dir, "00000000000000aa.json");
		writeFileSync(
			file,
			JSON.stringify({
				v: 1,
				instanceId: "00000000000000aa",
				pid: 2 ** 22 + 12345,
				socket: join(dir, "x.sock"),
				bearer: "b",
				createdAt: 1,
			}),
		);
		expect(await listHosts()).toEqual([]);
		expect(existsSync(file)).toBe(false);
	});
});

/** A guest on the relay, as Portal's: it reads what the host sends. */
class Guest {
	ws: WebSocket;
	frames: Json[] = [];
	opened: Promise<void>;
	readonly key: Uint8Array;
	constructor(url: string, key: Uint8Array) {
		this.key = key;
		this.ws = new WebSocket(`${url}?role=guest`);
		this.ws.binaryType = "arraybuffer";
		const { promise, resolve } = Promise.withResolvers<void>();
		this.opened = promise;
		this.ws.onopen = () => resolve();
		this.ws.onmessage = ev => {
			if (typeof ev.data === "string") return;
			const d = decode(new Uint8Array(ev.data as ArrayBuffer), key);
			if ("frame" in d) this.frames.push(d.frame);
		};
		cleanups.push(() => this.ws.close());
	}
	send(frame: Json) {
		this.ws.send(encode(frame, this.key));
	}
	of(t: string) {
		return this.frames.filter(f => f.t === t);
	}
}

function world(branch: PiEntry[]) {
	const relay = startRelay();
	cleanups.push(relay.stop);
	const prompts: Array<[string, boolean]> = [];
	let aborted = 0;
	const session: Session = {
		header: () => ({ id: "01a2432a-aa63-7600-831a-f75f26055429", timestamp: at, cwd: "/w" }),
		branch: () => branch,
		state: () => ({ isStreaming: false, queuedMessageCount: 0, cwd: "/w", sessionName: "pi work" }),
		prompt: (text, _images, followUp, tell) => {
			prompts.push([text, followUp]);
			if (text.startsWith("/")) tell("info", `${text} waits`);
		},
		abort: () => aborted++,
	};
	const host = new CollabHost(session, { relay: relay.url });
	host.start();
	cleanups.push(() => host.stop("test over"));
	return { relay, host, prompts, aborted: () => aborted, branch };
}

async function join_(w: ReturnType<typeof world>, writable: boolean) {
	await waitFor(() => w.host.relayConnected && w.relay.rooms.size > 0);
	const g = new Guest(w.host.link.wsUrl, w.host.link.key);
	await g.opened;
	g.send({ t: "hello", proto: PROTO, name: "Phone", ...(writable ? { writeToken: b64(w.host.link.writeToken!) } : {}) });
	await waitFor(() => g.of("snapshot-chunk").some(f => f.final === true));
	return g;
}

describe("the Collab host", () => {
	test("a guest with the write token: welcome, the snapshot, prompts and aborts reach pi", async () => {
		const user = e("u1", { message: { role: "user", content: "hi" } });
		const w = world([user, e("s", { message: { role: "system", content: "" } })]);
		const g = await join_(w, true);
		const [welcome] = g.of("welcome");
		expect(welcome).toMatchObject({
			proto: 3,
			readOnly: false,
			entryCount: 1,
			agents: [],
			header: { type: "session", cwd: "/w" },
		});
		expect((welcome.state as Json).participants).toEqual([
			{ name: "pi", role: "host" },
			{ name: "Phone", role: "guest", readOnly: false },
		]);
		expect(g.of("snapshot-chunk")).toEqual([{ t: "snapshot-chunk", entries: [user], final: true }]);
		g.send({ t: "prompt", text: "do it" });
		g.send({ t: "abort" });
		await waitFor(() => w.prompts.length > 0 && w.aborted() > 0);
		expect(w.prompts).toEqual([["do it", false]]);
	});

	test("a guest without it is read-only: its prompt is refused, it never sees questions", async () => {
		const w = world([]);
		const g = await join_(w, false);
		expect(g.of("welcome")[0].readOnly).toBe(true);
		g.send({ t: "prompt", text: "sneaky" });
		await waitFor(() => g.of("error").length > 0);
		expect(w.prompts).toEqual([]);
		w.host.ask({ kind: "editor", title: "Name?" }, () => {});
		// Frames arrive in order: once this one's error is back, a question would have been too.
		g.send({ t: "resume" });
		await waitFor(() => g.of("error").length > 1);
		expect(g.of("ui-request")).toEqual([]);
	});

	test("questions: pending ones reach a guest that joins; the first answer wins and ends it for all", async () => {
		const w = world([]);
		const answers: Array<string | undefined> = [];
		w.host.ask({ kind: "select", title: "Pick", options: ["a", "b"] }, v => answers.push(v));
		const g1 = await join_(w, true);
		const g2 = await join_(w, true);
		await waitFor(() => g1.of("ui-request").length > 0 && g2.of("ui-request").length > 0);
		const reqId = (g1.of("ui-request")[0].request as Json).reqId;
		g1.send({ t: "ui-response", reqId, value: "b" });
		g2.send({ t: "ui-response", reqId, value: "a" });
		await waitFor(() => g2.of("ui-request-end").length > 0);
		// The host handled g2's late answer once it answered the frame after it.
		g2.send({ t: "resume" });
		await waitFor(() => g2.of("error").length > 0);
		expect(answers).toEqual(["b"]);
	});

	test("streaming is throttled: a burst of updates is a few frames, the last one carrying everything; entries follow", async () => {
		const branch: PiEntry[] = [];
		const w = world(branch);
		const g = await join_(w, true);
		w.host.event({ type: "agent_start" });
		w.host.event({ type: "message_start", message: { role: "assistant", content: [] } });
		for (let i = 1; i <= 200; i++)
			w.host.event({ type: "message_update", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(i) }] } });
		const done = { role: "assistant", content: [{ type: "text", text: "x".repeat(200) }] };
		branch.push(e("a1", { message: done }));
		w.host.event({ type: "message_end", message: done });
		w.host.entriesSoon();
		await waitFor(() => g.of("entry").length > 0);
		const events = g.of("event").map(f => f.event as Json);
		const updates = events.filter(ev => ev.type === "message_update");
		expect(updates.length).toBeLessThan(10);
		expect(events.map(ev => ev.type).filter(t => t !== "message_update")).toEqual([
			"agent_start",
			"message_start",
			"message_end",
		]);
		expect(g.of("entry")).toEqual([{ t: "entry", entry: e("a1", { message: done }) }]);
	});

	test("stop says bye", async () => {
		const w = world([]);
		const g = await join_(w, true);
		w.host.stop("the session ended");
		await waitFor(() => g.of("bye").length > 0);
		expect(g.of("bye")).toEqual([{ t: "bye", reason: "the session ended" }]);
	});

	test("what the session says about a guest's prompt goes to that guest alone", async () => {
		const w = world([]);
		const g1 = await join_(w, true);
		const g2 = await join_(w, true);
		g1.send({ t: "prompt", text: "/later" });
		await waitFor(() => g1.of("event").length > 0);
		expect(g1.of("event")).toEqual([{ t: "event", event: { type: "notice", level: "info", message: "/later waits" } }]);
		// Frames arrive in order: once g2's answer to this is back, the notice would have been too.
		g2.send({ t: "resume" });
		await waitFor(() => g2.of("error").length > 0);
		expect(g2.of("event")).toEqual([]);
	});
});

describe("a guest's slash commands in pi", () => {
	function setup(names: string[]) {
		const sent: Array<[unknown, unknown]> = [];
		const told: Array<[string, string]> = [];
		const prompts = new Prompts({
			getCommands: () => names.map(name => ({ name, source: "extension" as const })),
			sendUserMessage: (content, options) => void sent.push([content, options]),
		});
		const tell = (level: string, message: string) => void told.push([level, message]);
		return { prompts, sent, told, tell };
	}
	const image = { type: "image", data: "AAAA", mimeType: "image/png" };

	test("one pi can run (an extension command, a template, a skill) runs as a command; an unknown /word goes to the model", () => {
		const s = setup(["review", "skill:lint"]);
		s.prompts.send("/review src/a.ts", undefined, false, false, s.tell);
		s.prompts.send("/skill:lint", [image], false, false, s.tell);
		s.prompts.send("/nope x", undefined, false, false, s.tell);
		s.prompts.send("/Users/me/a.ts is broken", undefined, false, false, s.tell);
		expect(s.sent).toEqual([
			["/review src/a.ts", { expandPromptTemplates: true }],
			[[{ type: "text", text: "/skill:lint" }, image], { expandPromptTemplates: true }],
			["/nope x", undefined],
			["/Users/me/a.ts is broken", undefined],
		]);
		expect(s.told).toEqual([]);
	});

	test("while a run streams, a command waits for the run to settle (the guest is told); what follows it waits behind it; all go in order", () => {
		const s = setup(["review", "deploy"]);
		s.prompts.send("steer this", undefined, false, true, s.tell);
		s.prompts.send("/review", undefined, false, true, s.tell);
		s.prompts.send("also check tests", undefined, false, true, s.tell);
		s.prompts.send("/deploy now", undefined, true, true, s.tell);
		expect(s.sent).toEqual([["steer this", { deliverAs: "steer" }]]);
		expect(s.told).toEqual([
			["info", "/review runs when pi's current run ends."],
			["info", "This prompt waits for /review, sent before it: it goes after it, when pi's current run ends."],
			["info", "/deploy runs when pi's current run ends."],
		]);
		s.sent.length = 0;
		s.prompts.settled(false);
		s.prompts.settled(false);
		expect(s.sent).toEqual([
			["/review", { expandPromptTemplates: true }],
			["also check tests", undefined],
			["/deploy now", { expandPromptTemplates: true }],
		]);
		// Nothing waits any more: a prompt in the next run steers again.
		s.prompts.send("next", undefined, false, true, s.tell);
		expect(s.sent.at(-1)).toEqual(["next", { deliverAs: "steer" }]);
	});

	test("a run stopped (Esc, Stop, /new, quitting) drops what waited, and each guest is told", () => {
		const s = setup(["review"]);
		s.prompts.send("/review", undefined, false, true, s.tell);
		s.prompts.send("and then this", undefined, false, true, s.tell);
		s.told.length = 0;
		s.prompts.settled(true);
		s.prompts.settled(false);
		expect(s.sent).toEqual([]);
		expect(s.told).toEqual([
			["info", "/review didn't run: the run it waited for was stopped."],
			["info", "A prompt that waited for a command wasn't sent: the run was stopped."],
		]);
	});

	test("pi's own commands only run in its terminal: the guest is told, nothing is sent, even when an extension has the name", () => {
		const s = setup(["model"]);
		s.prompts.send("/model sonnet", undefined, false, false, s.tell);
		s.prompts.send("/tree", undefined, false, true, s.tell);
		s.prompts.settled(false);
		expect(s.sent).toEqual([]);
		expect(s.told).toEqual([
			["error", "/model is one of pi's own commands: it only runs in pi's terminal."],
			["error", "/tree is one of pi's own commands: it only runs in pi's terminal."],
		]);
	});
});

describe("the pi extension", () => {
	test("a paired pi session publishes itself; only a dialog no phone can answer counts as waiting; shutdown unpublishes", async () => {
		const handlers = new Map<string, Array<(event: Json, ctx: unknown) => unknown>>();
		const pi = {
			on: (name: string, h: (event: Json, ctx: unknown) => unknown) => handlers.set(name, [...(handlers.get(name) ?? []), h]),
			registerCommand() {},
			registerTool() {},
			registerEntryRenderer() {},
			appendEntry() {},
			sendUserMessage() {},
			getSessionName: () => "pi work",
			getThinkingLevel: () => "off",
		};
		const t = terminal();
		const ctx = {
			ui: t.ui,
			mode: "tui",
			hasUI: true,
			cwd: "/w",
			model: undefined,
			sessionManager: {
				getSessionId: () => "01a2432a-aa63-7600-831a-f75f26055429",
				getSessionFile: () => undefined,
				getSessionName: () => "pi work",
				getCwd: () => "/w",
				getHeader: () => ({ type: "session", id: "01a2432a-aa63-7600-831a-f75f26055429", timestamp: at, cwd: "/w" }),
				getBranch: () => [],
			},
			isIdle: () => true,
			abort() {},
			hasPendingMessages: () => false,
			getContextUsage: () => undefined,
		};
		const fire = async (name: string, event: Json = {}) => {
			for (const h of handlers.get(name) ?? []) await h({ type: name, ...event }, ctx);
		};
		await createPiExtension({ paired: () => true })(pi as never);
		await fire("session_start", { reason: "startup" });
		const mine = async () => (await listHosts()).find(h => h.sessionId === ctx.sessionManager.getSessionId());
		expect(await mine()).toMatchObject({ agent: "pi", sessionName: "pi work", inputRequired: false });

		// pi's editor can't be dismissed when a phone answers it: its prompt events say nothing.
		await fire("ui_prompt_start", { kind: "editor" });
		expect((await mine())?.inputRequired).toBe(false);
		await fire("ui_prompt_start", { kind: "custom" });
		expect((await mine())?.inputRequired).toBe(true);
		await fire("ui_prompt_end", { kind: "custom" });
		expect((await mine())?.inputRequired).toBe(false);

		await fire("session_shutdown", { reason: "quit" });
		expect(await mine()).toBeUndefined();
	});
});
