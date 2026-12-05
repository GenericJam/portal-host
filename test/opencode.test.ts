/**
 * The opencode side: a session's messages and events (recorded from a real
 * OpenCode 2.4.5 run: `test/fixtures/opencode/`) as omp's guest reads them,
 * permission requests and forms as questions, session ids, the server plugin's
 * `notify_phone`, and the bridge end to end against a stand-in opencode server
 * and a localhost relay.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ensureConfig } from "../src/config.ts";
import { isSid } from "../src/directory.ts";
import type { Json } from "../src/opencode/api.ts";
import { OpencodeBridge } from "../src/opencode/bridge.ts";
import plugin from "../src/opencode/plugin.ts";
import type { ToolInfo } from "../src/opencode/plugin-api.ts";
import {
	ALLOW_ALWAYS,
	ALLOW_ONCE,
	REJECT,
	Stream,
	TYPE_ANSWER,
	entries,
	fieldAsk,
	mergeMessages,
	permissionDecision,
	permissionQuestion,
	shown,
} from "../src/opencode/translate.ts";
import { PROTO } from "../src/pi/collab.ts";
import { entries as wire } from "../src/pi/translate.ts";
import { addToken, saveTokens, tokensPath } from "../src/push.ts";
import { goneDaemon, servicePath } from "../src/service.ts";
import { known } from "../src/sessions.ts";
import { b64 } from "../src/text.ts";
import { decode, encode } from "../src/wire.ts";
import { startRelay } from "./support/relay.ts";

const fixtures = join(import.meta.dirname, "fixtures", "opencode");
const messages: Json[] = JSON.parse(readFileSync(join(fixtures, "messages.json"), "utf8"));
const events: Json[] = readFileSync(join(fixtures, "events.jsonl"), "utf8")
	.split("\n")
	.filter(l => l !== "")
	.map(l => JSON.parse(l));
const SID = "ses_dbbc38334ffe1YTLlfl079eH59";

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

const messageOf = (e: Json) => e.message as Json;

describe("opencode's messages as omp's entries", () => {
	const out = entries(messages);

	test("user and assistant messages, each settled tool's result after its assistant, idle markers left out, a parent chain", () => {
		expect(out.map(e => [e.type, messageOf(e).role])).toEqual([
			["message", "user"],
			["message", "assistant"],
			["message", "user"],
			["message", "assistant"],
			["message", "user"],
			["message", "assistant"],
			["message", "toolResult"],
			["message", "user"],
			["message", "assistant"],
			["message", "toolResult"],
			["message", "assistant"],
		]);
		out.forEach((e, i) => expect(e.parentId).toBe(i === 0 ? null : (out[i - 1].id ?? null)));
		const question = out[6];
		expect(question.id).toBe(`${out[5].id}/${messageOf(question).toolCallId}`);
		expect(messageOf(question)).toMatchObject({ toolName: "question", isError: false });
		expect(JSON.stringify(messageOf(question).content)).toContain('\\"Pick a color\\"=\\"Blue\\"');
	});

	test("an assistant: its text, tool calls with their input, model, stop reason and usage, as omp's", () => {
		expect(messageOf(out[1])).toMatchObject({
			role: "assistant",
			content: [{ type: "text", text: "Echo: hello there" }],
			model: "scripted",
			provider: "portal-test",
			stopReason: "stop",
			usage: { input: 10, output: 5, totalTokens: 15, cost: { total: 0 } },
		});
		// The interrupted step: aborted, what it streamed kept.
		expect(messageOf(out[3])).toMatchObject({ stopReason: "aborted" });
		expect(messageOf(out[8])).toMatchObject({
			stopReason: "toolUse",
			content: [{ type: "toolCall", name: "shell", arguments: { command: "echo portal-perm", description: "Echo a word" } }],
		});
		expect(messageOf(out[9]).content).toEqual([{ type: "text", text: "portal-perm\n" }]);
	});

	test("the guest gets them as omp entries (pi's translation passes them through)", () => {
		expect(wire(out)).toHaveLength(out.length);
		expect(wire(out)[0]).toMatchObject({
			type: "message",
			message: { role: "user", content: [{ type: "text", text: "hello there" }] },
		});
	});

	test("the history stops at the first message still being written", () => {
		// The question's assistant, as it was while it waited for the answer.
		const i = messages.findIndex(m => m.type === "assistant" && JSON.stringify(m.content).includes('"question"'));
		const { finish: _finish, ...rest } = messages[i];
		const streaming = { ...rest, time: { created: 1 } };
		const cut = entries([...messages.slice(0, i), streaming, ...messages.slice(i + 1)]);
		expect(cut.map(e => e.id)).toEqual(entries(messages.slice(0, i)).map(e => e.id));
	});

	test("! commands are pi's bash asides, subagent results asides, compactions and model switches omp's", () => {
		const t = { created: 1796441144948 };
		const more = entries([
			{ id: "msg_1", type: "shell", time: t, command: "ls", status: "exited", exit: 0, output: { output: "a\nb" } },
			{ id: "msg_2", type: "synthetic", time: t, text: "<background-result>done</background-result>" },
			{
				id: "msg_3",
				type: "compaction",
				time: t,
				status: "completed",
				reason: "auto",
				summary: "So far",
				tokens: { input: 900 },
			},
			{ id: "msg_4", type: "model-switched", time: t, model: { providerID: "anthropic", id: "claude" } },
			{ id: "msg_5", type: "system", time: t, text: "hidden" },
			{ id: "msg_6", type: "shell", time: t, command: "sleep 9", status: "running" },
			{ id: "msg_7", type: "user", time: t, text: "after the running command" },
		]);
		expect(wire(more)).toEqual([
			expect.objectContaining({ type: "custom_message", customType: "bash", content: "$ ls\na\nb", display: true }),
			expect.objectContaining({ type: "custom_message", customType: "opencode", display: true }),
			expect.objectContaining({ type: "compaction", summary: "So far", tokensBefore: 900 }),
			expect.objectContaining({ type: "model_change", model: "anthropic/claude" }),
		]);
	});

	test("a user's image attachment (a data: URL) is an image block", () => {
		const [e] = entries([
			{ id: "msg_1", type: "user", time: { created: 1 }, text: "see", files: [{ uri: "data:image/png;base64,iVBO" }] },
		]);
		expect(messageOf(e).content).toEqual([
			{ type: "text", text: "see" },
			{ type: "image", data: "iVBO", mimeType: "image/png" },
		]);
	});

	test("the newest messages merge into the cached history, or ask for all of it", () => {
		expect(mergeMessages(messages.slice(0, 8), messages.slice(6), 6)).toEqual(messages);
		expect(mergeMessages(messages.slice(0, 3), messages.slice(6), 6)).toBeUndefined();
		expect(mergeMessages(messages, messages.slice(0, 2), 6)).toEqual(messages.slice(0, 2));
	});
});

describe("opencode's events as omp's", () => {
	const out = (() => {
		const stream = new Stream();
		return events.flatMap(e => stream.on(e));
	})();

	test("runs start and end; a step streams the whole message so far, which ends as the server saved it", () => {
		expect(out.filter(e => e.type === "agent_start")).toHaveLength(3);
		expect(out.filter(e => e.type === "agent_end")).toHaveLength(3);
		const ends = out.filter(e => e.type === "message_end").map(e => messageOf(e));
		expect(ends.map(m => m.stopReason)).toEqual(["stop", "aborted", "toolUse", "toolUse", "stop"]);
		const saved = messages.filter(m => m.type === "assistant").map(m => entries([m])[0]);
		expect(ends.map(m => m.content)).toEqual(saved.map(e => messageOf(e).content));
		// Each update of the long reply carries more of it than the last.
		const words = out
			.filter(e => e.type === "message_update")
			.map(e => String(((messageOf(e).content as Json[])[0] ?? {}).text ?? ""))
			.filter(text => text.startsWith("word"))
			.map(text => text.split(" ").length);
		expect(words.length).toBeGreaterThan(5);
		expect(words).toEqual([...words].sort((a, b) => a - b));
	});

	test("tools start with their input and end with their result", () => {
		expect(out.filter(e => e.type === "tool_execution_start").map(e => [e.toolName, e.args])).toEqual([
			["question", expect.objectContaining({ questions: expect.any(Array) })],
			["shell", { command: "echo portal-perm", description: "Echo a word" }],
		]);
		const ends = out.filter(e => e.type === "tool_execution_end");
		expect(ends.map(e => [e.toolName, e.isError])).toEqual([
			["question", false],
			["shell", false],
		]);
		expect(ends[1].result).toEqual({ content: [{ type: "text", text: "portal-perm\n" }] });
	});

	test("a room opened mid-step goes on from what the server holds", () => {
		const stream = new Stream();
		stream.seed({ id: "msg_x", type: "assistant", time: { created: 1 }, content: [{ type: "text", text: "Hel" }], model: {} });
		const [update] = stream.on({ type: "session.text.delta", data: { assistantMessageID: "msg_x", ordinal: 0, delta: "lo" } });
		expect(messageOf(update).content).toEqual([{ type: "text", text: "Hello" }]);
	});

	test("mid-step after a thought and a tool: text and reasoning are numbered apart, as opencode's ordinals", () => {
		const stream = new Stream();
		stream.seed({
			id: "msg_x",
			type: "assistant",
			time: { created: 1 },
			model: {},
			content: [
				{ type: "reasoning", text: "think" },
				{ type: "tool", id: "c1", name: "read", state: { status: "completed", input: {} } },
				{ type: "text", text: "Hel" },
			],
		});
		stream.on({ type: "session.text.delta", data: { assistantMessageID: "msg_x", ordinal: 0, delta: "lo" } });
		stream.on({ type: "session.reasoning.delta", data: { assistantMessageID: "msg_x", ordinal: 0, delta: "ing" } });
		const [end] = stream.on({ type: "session.step.ended", data: { assistantMessageID: "msg_x", finish: "stop" } });
		expect(messageOf(end).content).toEqual([
			{ type: "thinking", thinking: "thinking" },
			{ type: "toolCall", id: "c1", name: "read", arguments: {} },
			{ type: "text", text: "Hello" },
		]);
	});

	test("a failed run says why; compaction and retries are omp's events", () => {
		const stream = new Stream();
		expect(stream.on({ type: "session.execution.failed", data: { error: { type: "x", message: "rate limited" } } })).toEqual([
			{ type: "notice", level: "error", message: "rate limited" },
			{ type: "agent_end" },
		]);
		expect(stream.on({ type: "session.compaction.started", data: { reason: "auto" } })).toEqual([
			{ type: "auto_compaction_start", reason: "threshold", action: "compact" },
		]);
		expect(
			stream.on({ type: "session.retry.scheduled", created: 1000, data: { attempt: 2, at: 4000, error: { message: "busy" } } }),
		).toEqual([{ type: "auto_retry_start", attempt: 2, delayMs: 3000, errorMessage: "busy" }]);
	});
});

describe("permission requests and forms as questions", () => {
	const asked = events.find(e => e.type === "permission.asked")!.data as Json;
	const form = (events.find(e => e.type === "form.created")!.data as Json).form as Json;

	test("a permission request is a select: allow once, always (saved for the project), or reject them all", () => {
		expect(permissionQuestion(asked)).toEqual({
			kind: "select",
			title: "shell: echo portal-perm",
			options: [ALLOW_ONCE, ALLOW_ALWAYS, REJECT],
			approval: true,
		});
		expect(permissionQuestion({ ...asked, message: "Run it?" }).title).toBe("shell: echo portal-perm\nRun it?");
		expect([ALLOW_ONCE, ALLOW_ALWAYS, REJECT, undefined, "other"].map(permissionDecision)).toEqual([
			"once",
			"always",
			"reject",
			undefined,
			undefined,
		]);
	});

	test("the question tool's form: its options and a typed answer; an answer maps to the option's value", () => {
		const field = (form.fields as Json[])[0];
		const ask = fieldAsk(form, field);
		expect(ask.question).toEqual({ kind: "select", title: "Color\nPick a color", options: ["Red", "Blue", TYPE_ANSWER] });
		expect(ask.answer("Blue")).toEqual({ value: "Blue" });
		expect(ask.answer(undefined)).toBeUndefined();
		const typed = ask.answer(TYPE_ANSWER);
		if (!typed || !("ask" in typed)) throw new Error("expected an editor");
		expect(typed.ask).toEqual({ kind: "editor", title: "Color\nPick a color" });
		expect(typed.then("Green")).toEqual({ value: "Green" });
	});

	test("booleans are Yes/No, numbers are typed and asked again until they are one", () => {
		expect(fieldAsk({}, { key: "ok", type: "boolean", title: "Deploy?" }).answer("No")).toEqual({ value: false });
		const count = fieldAsk({}, { key: "n", type: "integer", title: "How many?" });
		const again = count.answer("2.5");
		if (!again || !("ask" in again)) throw new Error("expected another question");
		expect(again.ask.title).toBe("A whole number, please.\nHow many?");
		expect(again.then(" 3 ")).toEqual({ value: 3 });
	});

	test("a multiselect is typed comma-separated, matched to its options", () => {
		const pick = fieldAsk(
			{},
			{
				key: "m",
				type: "multiselect",
				title: "Targets",
				options: [
					{ value: "eu", label: "Europe" },
					{ value: "us", label: "America" },
				],
			},
		);
		expect(pick.question.title).toBe("Targets\nOne or more of: Europe, America (comma-separated)");
		expect(pick.answer("america, Europe")).toEqual({ value: ["us", "eu"] });
		const wrong = pick.answer("Asia");
		expect(wrong && "ask" in wrong ? wrong.ask.title : "").toStartWith("Not an option: Asia.");
	});

	test("a field shows when its conditions hold on the answers so far, never when hidden", () => {
		const field = { key: "why", type: "string", when: [{ key: "ok", op: "eq", value: false }] };
		expect(shown(field, { ok: false })).toBe(true);
		expect(shown(field, { ok: true })).toBe(false);
		expect(shown({ key: "h", type: "string", hidden: true }, {})).toBe(false);
	});
});

describe("session ids", () => {
	test("opencode's ids are session ids; nothing that could read as an option or a path is", () => {
		for (const sid of [SID, "01a18de2-53c8-72f6-ab5a-bc6ec2b558cb", "0B6F5D1E"]) expect(isSid(sid)).toBe(true);
		for (const sid of ["_ses_3f9a1c", "-ses_3f9a1c", "ses_3f9a.1c", "ses_1c2/../x", "ses_*1234", "short"])
			expect(isSid(sid)).toBe(false);
	});

	test("a saved file is known by its whole id: ses_X isn't the session whose id ends in _ses_X", () => {
		const root = join(process.env.HOME!, "known-sessions");
		mkdirSync(join(root, "p"), { recursive: true });
		writeFileSync(join(root, "p", "2026-12-04T14-40-36-231Z_abc_ses_Xyz12345.jsonl"), "");
		expect(known("ses_Xyz12345", root)).toBe(false);
		writeFileSync(join(root, "p", "2026-12-04T14-40-36-231Z_ses_Xyz12345.jsonl"), "");
		expect(known("ses_Xyz12345", root)).toBe(true);
	});
});

describe("a login service left on a removed copy", () => {
	test("named when the daemon.ts it runs is gone (an opencode plugin update), not while it is there", () => {
		const path = servicePath();
		if (!path) return;
		mkdirSync(join(path, ".."), { recursive: true });
		cleanups.push(() => rmSync(path, { force: true }));
		const old = join(process.env.HOME!, "cache", "1796442929048", "portal-host", "src", "daemon.ts");
		writeFileSync(path, `<array>\n    <string>/usr/bin/node</string>\n    <string>${old}</string>\n  </array>`);
		expect(goneDaemon()).toBe(old);
		mkdirSync(join(old, ".."), { recursive: true });
		writeFileSync(old, "");
		expect(goneDaemon()).toBeUndefined();
	});
});

describe("the opencode plugin's notify_phone", () => {
	async function tools() {
		const added: ToolInfo[] = [];
		await plugin.setup({ location: { directory: "/w" }, tool: { transform: async edit => edit({ add: t => added.push(t) }) } });
		return added;
	}

	test("offered only once this computer is paired with a phone that takes pushes; says when no host would send it", async () => {
		expect(await tools()).toEqual([]);
		const config = ensureConfig({ relay: "ws://127.0.0.1:9", fallbacks: [] });
		if (!config.ok) throw new Error(config.error);
		saveTokens(tokensPath(process.env.PORTAL_HOST_CONFIG!), addToken(new Map(), config.value.link.roomId, "ios", "tok", 1));
		const [tool] = await tools();
		expect(tool.name).toBe("notify_phone");
		const run = tool.execute as unknown as (i: Json, c: { sessionID: string }) => Promise<{ content: string }>;
		expect((await run({ message: "done" }, { sessionID: SID })).content).toStartWith("Not sent: Portal's host isn't running");
		expect(existsSync(process.env.PORTAL_NOTIFY_DIR!) ? readdirSync(process.env.PORTAL_NOTIFY_DIR!) : []).toEqual([]);
	});
});

// ── the bridge, end to end ──

class Guest {
	ws: WebSocket;
	frames: Json[] = [];
	opened: Promise<void>;
	key: Uint8Array;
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

/** A stand-in OpenCode 2 server: the recorded session, running, one permission request pending; events pushed by hand. */
function fakeServer(version = "2.4.5") {
	const requests: Array<{ method: string; path: string; body: Json | undefined }> = [];
	const streams: Array<ReadableStreamDefaultController<Uint8Array>> = [];
	const permission = events.find(e => e.type === "permission.asked")!.data as Json;
	const state: { running: boolean; pending: Json[]; gate?: Promise<void> } = { running: true, pending: [permission] };
	const session = { id: SID, title: "Portal test", time: { created: 1796441144527 }, location: { directory: "/w" } };
	const json = (data: unknown) => Response.json(data);
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		async fetch(req) {
			const url = new URL(req.url);
			const body = req.method === "GET" ? undefined : ((await req.json().catch(() => undefined)) as Json | undefined);
			requests.push({ method: req.method, path: url.pathname, body });
			if (req.headers.get("authorization") !== `Basic ${btoa("opencode:pw")}`) return new Response("", { status: 401 });
			const p = url.pathname;
			if (p === "/api/info") return version ? json({ version }) : new Response("", { status: 404 });
			if (p === "/api/event") {
				const stream = new ReadableStream<Uint8Array>({ start: c => void streams.push(c) });
				return new Response(stream, { headers: { "content-type": "text/event-stream" } });
			}
			if (p === "/api/session/active") return json({ data: state.running ? { [SID]: { type: "running" } } : {} });
			if (p === `/api/session/${SID}`) return json({ data: session });
			if (p === `/api/session/${SID}/message`) {
				const desc = url.searchParams.get("order") === "desc";
				const limit = Number(url.searchParams.get("limit") ?? 200);
				return json({ data: desc ? [...messages].reverse().slice(0, limit) : messages.slice(0, limit), cursor: {} });
			}
			if (p === `/api/session/${SID}/inbox` || p === `/api/session/${SID}/form`) return json({ data: [] });
			if (p === `/api/session/${SID}/permission`) {
				await state.gate;
				return json({ data: state.pending });
			}
			if (p.startsWith(`/api/session/${SID}/permission/`) && p.endsWith("/reply")) {
				state.pending = state.pending.filter(r => !p.includes(String(r.id)));
				return json({});
			}
			if (p === `/api/session/${SID}/prompt`) return json({ data: {} });
			if (p === `/api/session/${SID}/command`) {
				const name = String(body?.name);
				if (name === "review") return new Response(null, { status: 204 });
				if (name === "broken")
					return Response.json({ _tag: "CommandExecutionError", command: name, message: "boom" }, { status: 500 });
				return Response.json(
					{ _tag: "CommandNotFoundError", command: name, message: `Command not found: ${name}` },
					{ status: 404 },
				);
			}
			return new Response("", { status: 404 });
		},
	});
	cleanups.push(() => server.stop(true));
	const push = (event: Json) => {
		for (const c of streams) c.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
	};
	return { url: `http://127.0.0.1:${server.port}`, requests, push, state, streams: () => streams.length };
}

function useServer(url: string) {
	const before = [process.env.PORTAL_OPENCODE_URL, process.env.OPENCODE_PASSWORD];
	process.env.PORTAL_OPENCODE_URL = url;
	process.env.OPENCODE_PASSWORD = "pw";
	cleanups.push(() => {
		process.env.PORTAL_OPENCODE_URL = before[0];
		process.env.OPENCODE_PASSWORD = before[1];
		if (before[0] === undefined) delete process.env.PORTAL_OPENCODE_URL;
		if (before[1] === undefined) delete process.env.OPENCODE_PASSWORD;
	});
}

/** The bridge's listing, once it has a session. */
async function listed(bridge: OpencodeBridge): Promise<Json[]> {
	const deadline = Date.now() + 4000;
	for (;;) {
		const listing = await bridge.list();
		if (!listing.ok) throw new Error(listing.error);
		if (listing.value.length > 0 || Date.now() > deadline) return listing.value;
		await Bun.sleep(20);
	}
}

describe("the opencode bridge", () => {
	test("a running session gets a room; a guest sees its history, its pending permission, its stream; answers go back", async () => {
		const relay = startRelay();
		cleanups.push(relay.stop);
		const server = fakeServer();
		useServer(server.url);
		const bridge = new OpencodeBridge({ log: () => {}, relay: relay.url });
		cleanups.push(() => bridge.stop());

		const hosts = await listed(bridge);
		expect(hosts).toEqual([
			expect.objectContaining({
				sessionId: SID,
				sessionName: "Portal test",
				cwd: "/w",
				busy: true,
				inputRequired: true,
				agent: "opencode",
			}),
		]);
		const link = bridge.link(hosts[0]);
		if (!link.ok) throw new Error(link.error);

		const g = new Guest(link.value.wsUrl, link.value.key);
		await g.opened;
		g.send({ t: "hello", proto: PROTO, name: "Phone", writeToken: b64(link.value.writeToken!) });
		await waitFor(() => g.of("snapshot-chunk").some(f => f.final === true) && g.of("ui-request").length > 0);
		const [welcome] = g.of("welcome");
		expect(welcome).toMatchObject({ header: { id: SID, cwd: "/w" }, entryCount: entries(messages).length });
		expect((welcome.state as Json).participants).toContainEqual({ name: "opencode", role: "host" });
		const request = g.of("ui-request")[0].request as Json;
		expect(request.title).toBe("shell: echo portal-perm");

		g.send({ t: "ui-response", reqId: request.reqId, value: ALLOW_ONCE });
		await waitFor(() => server.requests.some(r => r.path.endsWith("/reply")));
		expect(server.requests.find(r => r.path.endsWith("/reply"))!.body).toEqual({ decision: "once" });

		// Another request, answered on the computer: the phone's question goes.
		await waitFor(() => server.streams() > 0);
		server.push({
			type: "permission.replied",
			data: { sessionID: SID, requestID: "per_2443d0ec5001Wwp3CXkbrDWN4V", reply: "once" },
		});
		server.push({ type: "permission.asked", data: { id: "per_2", sessionID: SID, action: "edit", resources: ["a.ts"] } });
		await waitFor(() => g.of("ui-request").length > 1);
		const second = (g.of("ui-request")[1].request as Json).reqId;
		server.push({ type: "permission.replied", data: { sessionID: SID, requestID: "per_2", reply: "always" } });
		await waitFor(() => g.of("ui-request-end").some(f => f.reqId === second));
		expect(bridge.notices()).toContainEqual(["input", expect.objectContaining({ sessionId: SID })]);

		server.push({
			type: "session.step.started",
			data: { sessionID: SID, assistantMessageID: "msg_new", model: { id: "m", providerID: "p" } },
		});
		server.push({
			type: "session.text.delta",
			data: { sessionID: SID, assistantMessageID: "msg_new", ordinal: 0, delta: "Strea" },
		});
		server.push({
			type: "session.text.delta",
			data: { sessionID: SID, assistantMessageID: "msg_new", ordinal: 0, delta: "ming" },
		});
		await waitFor(() => g.of("event").some(f => JSON.stringify((f.event as Json).message ?? "").includes("Streaming")));

		g.send({ t: "prompt", text: "more", followUp: true });
		await waitFor(() => server.requests.some(r => r.path.endsWith("/prompt")));
		expect(server.requests.find(r => r.path.endsWith("/prompt"))!.body).toEqual({ text: "more", delivery: "queue" });
	});

	test("a question dismissed on the phone comes back; after events missed, the server's state wins", async () => {
		const relay = startRelay();
		cleanups.push(relay.stop);
		const server = fakeServer();
		useServer(server.url);
		const bridge = new OpencodeBridge({ log: () => {}, relay: relay.url });
		cleanups.push(() => bridge.stop());
		let hosts: Json[] = [];
		for (let i = 0; i < 200 && hosts.length === 0; i++) {
			const listed = await bridge.list();
			hosts = listed.ok ? listed.value : [];
			if (hosts.length === 0) await Bun.sleep(20);
		}
		const link = bridge.link(hosts[0]);
		if (!link.ok) throw new Error(link.error);
		const g = new Guest(link.value.wsUrl, link.value.key);
		await g.opened;
		g.send({ t: "hello", proto: PROTO, name: "Phone", writeToken: b64(link.value.writeToken!) });
		await waitFor(() => g.of("ui-request").length > 0);
		const first = g.of("ui-request")[0].request as Json;

		g.send({ t: "ui-response", reqId: first.reqId });
		await waitFor(() => g.of("ui-request").length > 1);
		const again = g.of("ui-request")[1].request as Json;
		expect(again.title).toBe(first.title);
		expect(server.requests.some(r => r.path.endsWith("/reply"))).toBe(false);

		// Answered on the computer and the run ended while the bridge heard nothing: the next look settles both.
		server.state.pending = [];
		server.state.running = false;
		await bridge.list();
		await waitFor(() => g.of("ui-request-end").some(f => f.reqId === again.reqId));
		await waitFor(() => g.of("state").some(f => (f.state as Json).isStreaming === false));
	});

	test("a look read while an event came in doesn't undo it: the event's question stays", async () => {
		const relay = startRelay();
		cleanups.push(relay.stop);
		const server = fakeServer();
		useServer(server.url);
		const bridge = new OpencodeBridge({ log: () => {}, relay: relay.url });
		cleanups.push(() => bridge.stop());
		let hosts: Json[] = [];
		for (let i = 0; i < 200 && hosts.length === 0; i++) {
			const listed = await bridge.list();
			hosts = listed.ok ? listed.value : [];
			if (hosts.length === 0) await Bun.sleep(20);
		}
		const link = bridge.link(hosts[0]);
		if (!link.ok) throw new Error(link.error);
		const g = new Guest(link.value.wsUrl, link.value.key);
		await g.opened;
		g.send({ t: "hello", proto: PROTO, name: "Phone", writeToken: b64(link.value.writeToken!) });
		await waitFor(() => g.of("ui-request").length > 0 && server.streams() > 0);

		// The server is read (and answers "nothing pending") while a new request arrives as an event.
		const { promise: gate, resolve: open } = Promise.withResolvers<void>();
		server.state.gate = gate;
		server.state.pending = [];
		const asked = server.requests.length;
		const look = bridge.list();
		await waitFor(() => server.requests.slice(asked).some(r => r.path.endsWith("/permission")));
		server.push({ type: "permission.asked", data: { id: "per_3", sessionID: SID, action: "edit", resources: ["b.ts"] } });
		await waitFor(() => g.of("ui-request").some(f => (f.request as Json).title === "edit: b.ts"));
		const third = g.of("ui-request").find(f => (f.request as Json).title === "edit: b.ts")!.request as Json;
		open();
		await look;
		// Frames arrive in order: once a later state frame is here, a withdrawal would have been too.
		g.send({ t: "resume" });
		await waitFor(() => g.of("error").length > 0);
		expect(g.of("ui-request-end").some(f => f.reqId === third.reqId)).toBe(false);
	});

	test("no server: the first look starts opencode's service, once a run; later ones say how; a phone asking starts it", async () => {
		const dir = mkdtempSync(join(process.env.HOME!, "fake-opencode-"));
		const calls = join(dir, "calls");
		const exe = join(dir, "opencode");
		writeFileSync(exe, `#!/bin/sh\necho "$*" >> '${calls}'\n[ "$1" = "--version" ] && echo "opencode v2.4.5"\nexit 0\n`, {
			mode: 0o755,
		});
		const before = process.env.PORTAL_OPENCODE;
		process.env.PORTAL_OPENCODE = exe;
		cleanups.push(() => {
			process.env.PORTAL_OPENCODE = before;
		});
		const starts = () =>
			existsSync(calls)
				? readFileSync(calls, "utf8")
						.split("\n")
						.filter(l => l === "service start").length
				: 0;
		let now = 0;
		const bridge = new OpencodeBridge({ log: () => {}, monotonic: () => now });
		cleanups.push(() => bridge.stop());

		expect(await bridge.list()).toEqual({ ok: false, error: expect.stringContaining("starting it (opencode service start)") });
		await waitFor(() => starts() === 1);
		expect(await bridge.list()).toEqual({
			ok: false,
			error: expect.stringContaining("run opencode on the computer (or opencode service start)"),
		});
		// A minute on, a phone resuming an opencode session starts it again.
		now += 61_000;
		expect(await bridge.open("ses_0123456789")).toEqual({ ok: false, error: expect.stringContaining("starting it") });
		await waitFor(() => starts() === 2);
	});

	test("a guest's slash command runs as one when opencode has it, in order; an unknown /word is a prompt; a failure is a notice", async () => {
		const relay = startRelay();
		cleanups.push(relay.stop);
		const server = fakeServer();
		useServer(server.url);
		const bridge = new OpencodeBridge({ log: () => {}, relay: relay.url });
		cleanups.push(() => bridge.stop());
		const link = bridge.link((await listed(bridge))[0]);
		if (!link.ok) throw new Error(link.error);
		const g = new Guest(link.value.wsUrl, link.value.key);
		await g.opened;
		g.send({ t: "hello", proto: PROTO, name: "Phone", writeToken: b64(link.value.writeToken!) });
		await waitFor(() => g.of("snapshot-chunk").some(f => f.final === true));

		g.send({ t: "prompt", text: "/review HEAD~1" });
		g.send({ t: "prompt", text: "/nope x", followUp: true });
		g.send({ t: "prompt", text: "/review", followUp: true });
		g.send({ t: "prompt", text: "/broken now" });
		g.send({ t: "prompt", text: "plain" });
		const sent = () =>
			server.requests.filter(r => /\/(command|prompt)$/.test(r.path)).map(r => [r.path.split("/").at(-1), r.body]);
		await waitFor(() => sent().length === 6);
		expect(sent()).toEqual([
			["command", { name: "review", text: "HEAD~1", delivery: "steer" }],
			["command", { name: "nope", text: "x", delivery: "queue" }],
			["prompt", { text: "/nope x", delivery: "queue" }],
			["command", { name: "review", text: "", delivery: "queue" }],
			["command", { name: "broken", text: "now", delivery: "steer" }],
			["prompt", { text: "plain", delivery: "steer" }],
		]);
		const notices = () => g.of("event").filter(f => (f.event as Json).type === "notice");
		await waitFor(() => notices().length > 0);
		expect(notices()).toEqual([
			{
				t: "event",
				event: {
					type: "notice",
					level: "error",
					message: `Couldn't run /broken: opencode POST /api/session/${SID}/command: 500 boom`,
				},
			},
		]);
	});

	test("an OpenCode 1 server is named in the listing's error, not spoken to", async () => {
		const server = fakeServer("");
		useServer(server.url);
		const bridge = new OpencodeBridge({ log: () => {} });
		cleanups.push(() => bridge.stop());
		const listed = await bridge.list();
		expect(listed).toEqual({ ok: false, error: expect.stringContaining("is OpenCode 1. Portal speaks OpenCode 2") });
	});
});
