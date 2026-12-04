/**
 * The host end to end: a real relay socket to a localhost relay, a phone
 * (guest) on it, and stand-ins for omp and pi, the saved sessions, the runner
 * and the push relay.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Agent } from "../src/agents.ts";
import { type Config, ensureConfig } from "../src/config.ts";
import { type OmpHost, type Platform, listFrame, newFrame, openListing, pushFrame, resumeFrame } from "../src/directory.ts";
import { Host, type Level } from "../src/host.ts";
import { type Link, parseLink } from "../src/link.ts";
import type { Payload, PushResult } from "../src/push.ts";
import type { StartRequest } from "../src/runner.ts";
import type { Entry, FolderUse } from "../src/sessions.ts";
import { openHostSocket } from "../src/socket.ts";
import { decode, encode } from "../src/wire.ts";
import { startRelay } from "./support/relay.ts";

const SID = "01a18de2-53c8-72f6-ab5a-bc6ec2b558cb";
const SAVED = "11111111-2222-4333-8444-555566667777";
const FRESH = "33333333-2222-4333-8444-555566667777";

function sessionLink(n: number): Link {
	const key = Buffer.alloc(48, n).toString("base64url");
	const parsed = parseLink(`room-of-session-${n}.${key}`);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.value;
}

/** Polls `check` until it holds: these tests run over a real relay socket, so there is no event to await. */
async function waitFor(check: () => boolean, ms = 4000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await Bun.sleep(20);
	}
}

/** A phone in the directory room: every listing it gets, opened and checked. */
class Phone {
	ws: WebSocket;
	listings: Array<Record<string, unknown>> = [];
	#waiters: Array<() => void> = [];
	opened: Promise<void>;
	readonly config: Config;

	constructor(config: Config, url = config.link.wsUrl) {
		this.config = config;
		this.ws = new WebSocket(`${url}?role=guest`);
		this.ws.binaryType = "arraybuffer";
		this.opened = new Promise(resolve => (this.ws.onopen = () => resolve()));
		this.ws.onmessage = event => {
			if (typeof event.data === "string") return;
			const decoded = decode(new Uint8Array(event.data as ArrayBuffer), config.link.key);
			if (!("frame" in decoded)) return;
			const listing = openListing(decoded.frame, config.publicKey, config.link.roomId);
			if (!listing) throw new Error("a listing the paired key didn't sign");
			this.listings.push(listing);
			for (const w of this.#waiters.splice(0)) w();
		};
	}

	send(frame: object) {
		this.ws.send(encode(frame, this.config.link.key));
	}

	/** Sends `list` and waits for the answer: every frame sent before it was handled. */
	async roundTrip(): Promise<Record<string, unknown>> {
		const before = this.listings.length;
		this.send(listFrame());
		await waitFor(() => this.listings.length > before);
		return this.listings.at(-1)!;
	}

	/** The next listing that passes `check`. */
	async until(check: (l: Record<string, unknown>) => boolean, ms = 4000): Promise<Record<string, unknown>> {
		const deadline = Date.now() + ms;
		for (;;) {
			const found = this.listings.find(check);
			if (found) return found;
			if (Date.now() > deadline) throw new Error(`no such listing; last: ${JSON.stringify(this.listings.at(-1))}`);
			const { promise, resolve } = Promise.withResolvers<void>();
			this.#waiters.push(resolve);
			setTimeout(resolve, 100);
			await promise;
		}
	}
}

interface World {
	dir: string;
	relay: ReturnType<typeof startRelay>;
	config: Config;
	hosts: OmpHost[];
	saved: Entry[];
	piHosts: OmpHost[];
	piSaved: Entry[];
	piInstalled: boolean;
	folders: FolderUse[];
	starts: StartRequest[];
	pushes: Array<{ token: string; platform: Platform; payload: Payload }>;
	pushAnswer: PushResult;
	logs: string[];
	ompError?: string;
	host: Host;
	phones: Phone[];
}

let w: World;

function makeHost(config: Config, extra: { fallbackRelay?: string } = {}) {
	const omp: Agent = {
		name: "omp",
		installed: () => true,
		list: async () => (w.ompError ? { ok: false, error: w.ompError } : { ok: true, value: w.hosts }),
		link: async host => ({ ok: true, value: sessionLink(host.instanceId === "i-1" ? 1 : 2) }),
		lease: async sids => ({ ok: true, value: new Set(sids.filter(s => s === "held-none")) }),
		sessionsDir: () => "/omp-sessions",
	};
	const pi: Agent = {
		name: "pi",
		installed: () => w.piInstalled,
		list: async () => ({ ok: true, value: w.piHosts }),
		link: async () => ({ ok: true, value: sessionLink(3) }),
		lease: async () => ({ ok: true, value: new Set() }),
		sessionsDir: () => "/pi-sessions",
	};
	return new Host(
		{
			agents: [omp, pi],
			runner: {
				start: async req => {
					w.starts.push(req);
					return { ok: true, value: "headless" };
				},
				stopAll() {},
			},
			openSocket: openHostSocket,
			log: (level: Level, text: string) => w.logs.push(`[${level}] ${text}`),
			push: async (token, platform, payload) => {
				w.pushes.push({ token, platform, payload });
				return w.pushAnswer;
			},
			sessions: {
				newest: (n, _m, exclude, _catalog, root) => ({
					entries: (root === "/pi-sessions" ? w.piSaved : w.saved).filter(e => !exclude.has(e.sid)).slice(0, n),
					folders: root === "/pi-sessions" ? [] : w.folders,
					catalog: new Map(),
				}),
				known: () => false,
			},
			isDir: () => true,
		},
		{
			config,
			tokensPath: join(w.dir, "push_tokens.json"),
			spool: join(w.dir, "notify"),
			pollMs: 100,
			pushMs: 100,
			platforms: ["android", "ios"],
			...extra,
		},
	);
}

beforeEach(() => {
	const dir = mkdtempSync(join(tmpdir(), "omp-portal-host-"));
	const relay = startRelay();
	const made = ensureConfig({ relay: relay.url, name: "Test Mac" }, join(dir, "mac_host.json"));
	if (!made.ok) throw new Error(made.error);
	w = {
		dir,
		relay,
		config: made.value,
		hosts: [
			{
				instanceId: "i-1",
				generation: 1,
				sessionId: SID,
				sessionName: "Fix the relay",
				cwd: "/work/relay",
				model: { provider: "anthropic", id: "claude" },
				busy: true,
				inputRequired: false,
				participants: 1,
				startedAt: 1,
			},
		],
		saved: [{ sid: SAVED, title: "Old work", cwd: "/work/old", modified: 1_796_000_012_345, path: "/s/old.jsonl", kind: "omp" }],
		piHosts: [],
		piSaved: [],
		piInstalled: false,
		folders: [{ path: "/work/relay", used: 1_796_000_012_345 }],
		starts: [],
		pushes: [],
		pushAnswer: { ok: true },
		logs: [],
		host: undefined as unknown as Host,
		phones: [],
	};
	w.host = makeHost(w.config);
	void w.host.start();
});

afterEach(() => {
	w.host.stop();
	for (const p of w.phones) p.ws.close();
	w.relay.stop();
});

async function phone(url?: string): Promise<Phone> {
	// The host makes the room; a guest before it would be refused (4004).
	await waitFor(() => w.relay.rooms.size > 0);
	const p = new Phone(w.config, url);
	w.phones.push(p);
	await p.opened;
	return p;
}

const sessions = (l: Record<string, unknown>) => l.sessions as Array<Record<string, unknown>>;

describe("the listing", () => {
	test("a phone's list gets the signed list: shared sessions with links, saved ones, folders, push", async () => {
		const p = await phone();
		p.send(listFrame());
		const l = await p.until(() => true);
		expect(l.name).toBe("Test Mac");
		expect(l.room).toBe(w.config.link.roomId);
		expect(sessions(l)).toEqual([
			{
				id: "i-1",
				sid: SID,
				title: "Fix the relay",
				cwd: "/work/relay",
				model: "anthropic/claude",
				busy: true,
				input: false,
				participants: 1,
				started: 1,
				link: `room-of-session-1.${Buffer.alloc(48, 1).toString("base64url")}`,
				agent: "omp",
			},
		]);
		// Saved sessions and folders to the minute.
		expect(l.stopped).toEqual([
			{
				sid: SAVED,
				title: "Old work",
				cwd: "/work/old",
				modified: 1_795_999_980_000,
				open: false,
				starting: false,
				error: null,
				agent: "omp",
			},
		]);
		expect(l.folders).toEqual([{ path: "/work/relay", used: 1_795_999_980_000 }]);
		expect(l.push).toEqual(["android", "ios"]);
		expect(l.agents).toEqual(["omp"]);
		expect(l.error).toBeNull();
	});

	test("a changed session is sent to the phone without asking; times only go forward", async () => {
		const p = await phone();
		p.send(listFrame());
		const first = await p.until(() => true);
		w.hosts = [{ ...w.hosts[0], sessionName: "Renamed" }];
		const second = await p.until(l => sessions(l)[0]?.title === "Renamed");
		expect(second.at as number).toBeGreaterThan(first.at as number);
	});

	test("a spool entry that can't be removed doesn't stop the host answering or polling", async () => {
		mkdirSync(join(w.dir, "notify", "stuck.json"), { recursive: true });
		const p = await phone();
		p.send(listFrame());
		await p.until(() => true);
		w.hosts = [{ ...w.hosts[0], sessionName: "Still polled" }];
		await p.until(l => sessions(l)[0]?.title === "Still polled");
	});

	test("omp failing empties the list and says why", async () => {
		const p = await phone();
		w.ompError = "omp isn't on the PATH (or set $PORTAL_OMP to it).";
		p.send(listFrame());
		const l = await p.until(() => true);
		expect(sessions(l)).toEqual([]);
		expect(l.stopped).toEqual([]);
		expect(l.error).toBe(w.ompError);
	});
});

describe("starting sessions", () => {
	test("resume starts an offered saved session; it is starting until omp shares it", async () => {
		const p = await phone();
		p.send(listFrame());
		await p.until(() => true);
		p.send(resumeFrame(SAVED));
		await p.until(l => (l.stopped as Array<Record<string, unknown>>).some(s => s.sid === SAVED && s.starting === true));
		expect(w.starts).toEqual([{ agent: "omp", sid: SAVED, cwd: "/work/old", title: "Old work", path: "/s/old.jsonl" }]);
		// A second resume while it starts starts nothing.
		p.send(resumeFrame(SAVED));
		await p.roundTrip();
		expect(w.starts).toHaveLength(1);
		w.hosts = [...w.hosts, { instanceId: "i-2", generation: 1, sessionId: SAVED, busy: false, inputRequired: false }];
		await p.until(l => sessions(l).some(s => s.sid === SAVED));
	});

	test("resume of a session the list didn't offer starts nothing", async () => {
		const p = await phone();
		p.send(listFrame());
		await p.until(() => true);
		p.send(resumeFrame("22222222-2222-4333-8444-555566667777"));
		await p.roundTrip();
		expect(w.starts).toEqual([]);
	});

	test("new starts a session in an offered folder with the first message", async () => {
		const p = await phone();
		p.send(listFrame());
		await p.until(() => true);
		p.send(newFrame(FRESH, "/work/relay", "Fix the tests", "omp"));
		const l = await p.until(x => (x.new as unknown[]).length > 0);
		expect(l.new).toEqual([{ sid: FRESH, cwd: "/work/relay", starting: true, error: null, agent: "omp" }]);
		expect(w.starts).toEqual([{ agent: "omp", sid: FRESH, cwd: "/work/relay", title: "Fix the tests", text: "Fix the tests" }]);
	});

	test("new in a folder the list didn't offer fails with the reason", async () => {
		const p = await phone();
		p.send(listFrame());
		await p.until(() => true);
		p.send(newFrame(FRESH, "/etc", "", "omp"));
		const l = await p.until(x => (x.new as unknown[]).length > 0);
		expect(l.new).toEqual([
			{ sid: FRESH, cwd: "/etc", starting: false, error: "/etc isn't one of the folders the computer offers.", agent: "omp" },
		]);
		expect(w.starts).toEqual([]);
	});

	test("new for an agent the computer doesn't have fails with the reason", async () => {
		const p = await phone();
		p.send(listFrame());
		await p.until(() => true);
		p.send(newFrame(FRESH, "/work/relay", "", "pi"));
		const l = await p.until(x => (x.new as unknown[]).length > 0);
		expect(l.new).toEqual([
			{
				sid: FRESH,
				cwd: "/work/relay",
				starting: false,
				error: "The computer can't start pi sessions: it isn't installed there.",
				agent: "pi",
			},
		]);
		expect(w.starts).toEqual([]);
	});
});

describe("pi next to omp", () => {
	const PI_SID = "01a2432a-aa63-7600-831a-f75f26055429";
	const PI_SAVED = "44444444-2222-4333-8444-555566667777";

	beforeEach(() => {
		w.piInstalled = true;
		w.piHosts = [
			{
				instanceId: "p-1",
				generation: 1,
				sessionId: PI_SID,
				sessionName: "pi work",
				cwd: "/work/pi",
				busy: true,
				inputRequired: false,
			},
		];
		w.piSaved = [
			{ sid: PI_SAVED, title: "Older pi work", cwd: "/work/pi", modified: 1_796_000_099_000, path: "/p/x.jsonl", kind: "pi" },
		];
	});

	test("both agents' sessions are listed, each with its agent; both can be started", async () => {
		const p = await phone();
		p.send(listFrame());
		const l = await p.until(x => sessions(x).length === 2);
		expect(l.agents).toEqual(["omp", "pi"]);
		expect(sessions(l).map(s => [s.sid, s.agent])).toEqual([
			[SID, "omp"],
			[PI_SID, "pi"],
		]);
		// Newest saved first, whichever agent saved it.
		expect((l.stopped as Array<Record<string, unknown>>).map(s => [s.sid, s.agent])).toEqual([
			[PI_SAVED, "pi"],
			[SAVED, "omp"],
		]);
	});

	test("resume starts a saved pi session from its file; new starts pi; pi's done is a notice too", async () => {
		const p = await phone();
		p.send(listFrame());
		await p.until(x => (x.stopped as unknown[]).length === 2);
		p.send(resumeFrame(PI_SAVED));
		p.send(newFrame(FRESH, "/work/relay", "Hi", "pi"));
		await p.until(x => (x.new as unknown[]).length > 0);
		expect(w.starts).toEqual([
			{ agent: "pi", sid: PI_SAVED, cwd: "/work/pi", title: "Older pi work", path: "/p/x.jsonl" },
			{ agent: "pi", sid: FRESH, cwd: "/work/relay", title: "Hi", text: "Hi" },
		]);
		w.piHosts = [{ ...w.piHosts[0], busy: false }];
		const l = await p.until(x => (x.notices as Array<Record<string, unknown>>).some(n => n.sid === PI_SID));
		expect((l.notices as Array<Record<string, unknown>>).find(n => n.sid === PI_SID)).toMatchObject({
			kind: "done",
			title: "pi work",
		});
	});

	test("omp failing leaves pi's sessions listed, and says why", async () => {
		w.ompError = "omp collab list failed (1):\nboom";
		const p = await phone();
		p.send(listFrame());
		const l = await p.until(x => sessions(x).length > 0);
		expect(sessions(l).map(s => s.agent)).toEqual(["pi"]);
		expect((l.stopped as Array<Record<string, unknown>>).map(s => s.agent)).toEqual(["pi"]);
		expect(l.error).toBe(w.ompError);
	});
});

describe("notifications", () => {
	test("a token is stored; a finished run is a notice, pushed with the relay's payload", async () => {
		const p = await phone();
		p.send(pushFrame("android", "fcm-token-1"));
		p.send(listFrame());
		await p.until(() => true);
		const stored = JSON.parse(readFileSync(join(w.dir, "push_tokens.json"), "utf8"));
		expect(stored.rooms[w.config.link.roomId]).toEqual([{ platform: "android", token: "fcm-token-1", seen: expect.any(Number) }]);

		w.hosts = [{ ...w.hosts[0], busy: false }];
		const l = await p.until(x => (x.notices as unknown[]).length > 0);
		const notice = (l.notices as Array<Record<string, unknown>>)[0];
		expect(notice).toMatchObject({ sid: SID, kind: "done", title: "Fix the relay", body: "finished" });
		await waitFor(() => w.pushes.length > 0);
		expect(w.pushes).toEqual([
			{
				token: "fcm-token-1",
				platform: "android",
				payload: {
					title: "Fix the relay",
					body: "finished · Test Mac",
					data: { machine: w.config.link.roomId, sid: SID, kind: "done", notice: notice.id as string },
				},
			},
		]);
		expect(w.logs.join("\n")).not.toContain("fcm-token-1");
	});

	test("with a token and no phone in the room, omp is still watched; an agent note is pushed; a gone token is dropped", async () => {
		const p = await phone();
		p.send(pushFrame("ios", "apns-token-1"));
		p.send(listFrame());
		await p.until(() => true);
		p.ws.close();
		await waitFor(() => w.host.guests.size === 0);

		w.pushAnswer = { ok: false, error: { relay: "gone" } };
		mkdirSync(join(w.dir, "notify"), { recursive: true });
		writeFileSync(
			join(w.dir, "notify", "1-a.json"),
			JSON.stringify({ v: 1, sid: SID, cwd: "/work/relay", message: "Tests pass.", at: Date.now() }),
		);
		await waitFor(() => w.pushes.length > 0);
		expect(w.pushes[0]).toMatchObject({
			token: "apns-token-1",
			platform: "ios",
			payload: { title: "Fix the relay", body: "Tests pass. · Test Mac", data: { kind: "agent" } },
		});
		await waitFor(() => w.logs.some(l => l.includes("token is gone")));
		const stored = JSON.parse(readFileSync(join(w.dir, "push_tokens.json"), "utf8"));
		expect(stored.rooms).toEqual({});
		expect(w.logs.join("\n")).toContain("token is gone, so it was dropped");
	});
});

describe("relays", () => {
	test("the host holds the room on every fallback; a phone there gets the list", async () => {
		w.host.stop();
		const fallback = startRelay();
		try {
			const config = { ...w.config, fallbacks: [fallback.url] };
			w.host = makeHost(config);
			void w.host.start();
			await waitFor(() => fallback.rooms.size > 0 && w.relay.rooms.size > 0);
			const p = new Phone(config, `${fallback.url}/r/${config.link.roomId}`);
			w.phones.push(p);
			await p.opened;
			p.send(listFrame());
			const l = await p.until(() => true);
			expect(l.room).toBe(config.link.roomId);
			expect(w.relay.rooms.has(config.link.roomId)).toBe(true);
		} finally {
			fallback.stop();
		}
	});

	test("a second host for the room is refused and keeps trying; frames that don't open are dropped", async () => {
		const p = await phone();
		// Garbage under the room's envelope: dropped, the host stays up.
		p.ws.send(Buffer.concat([Buffer.alloc(4), Buffer.alloc(40, 7)]));
		p.send(listFrame());
		await p.until(() => true);
		const events: string[] = [];
		const second = openHostSocket(w.config.link.wsUrl, w.config.link.key, e =>
			events.push(e.type === "closed" ? `${e.type}:${e.retrying}` : e.type),
		);
		await waitFor(() => events.includes("closed:true"));
		second.close();
	});
});
