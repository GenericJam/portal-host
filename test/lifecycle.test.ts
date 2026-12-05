/**
 * The host over time: relay refusals, the config file changing under it, a
 * spool it can't clean, a headless start that dies; and the saved-session
 * catalog it offers.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensureConfig } from "../src/config.ts";
import { Host } from "../src/host.ts";
import { type SocketEvent, openHostSocket } from "../src/socket.ts";
import { known, newest, ompSessionsDir, piSessionsDir } from "../src/sessions.ts";
import { startRelay } from "./support/relay.ts";

/** Polls `check` until it holds: these tests run over real sockets and files, with no event to await. */
async function waitFor(check: () => boolean, ms = 4000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out");
		await Bun.sleep(20);
	}
}

const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const c of cleanups.splice(0)) c();
});

function tmp() {
	const dir = mkdtempSync(join(tmpdir(), "omp-portal-life-"));
	cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

describe("the relay socket", () => {
	test("a relay that refuses the room for good (4029) stops the socket; others are retried", async () => {
		const server = Bun.serve({
			port: 0,
			fetch: (req, srv) => (srv.upgrade(req) ? undefined : new Response("no", { status: 400 })),
			websocket: { open: ws => ws.close(4029, "full"), message() {} },
		});
		cleanups.push(() => server.stop(true));
		const events: SocketEvent[] = [];
		const socket = openHostSocket(`ws://localhost:${server.port}/r/Some_room_123`, new Uint8Array(32), e => events.push(e));
		cleanups.push(() => socket.close());
		await waitFor(() => events.some(e => e.type === "closed"));
		expect(events.filter(e => e.type === "closed")).toEqual([{ type: "closed", reason: "the room is full", retrying: false }]);
	});
});

function makeHost(dir: string, configPath: string, extra: { spool?: string; hosts?: () => Array<Record<string, unknown>> } = {}) {
	const logs: string[] = [];
	const host = new Host(
		{
			agents: [
				{
					name: "omp",
					installed: () => true,
					list: async () => ({ ok: true, value: extra.hosts?.() ?? [] }),
					link: async () => ({ ok: false, error: "none" }),
					lease: async () => ({ ok: true, value: new Set() }),
					sessionsDir: () => dir,
				},
			],
			runner: { start: async () => ({ ok: true, value: "headless" }), stopAll() {} },
			openSocket: openHostSocket,
			log: (level, text) => logs.push(`[${level}] ${text}`),
			push: async () => ({ ok: true }),
			sessions: {
				newest: () => ({
					entries: [
						{ sid: "11111111-2222-4333-8444-555566667777", title: "Saved", cwd: dir, modified: 0, path: "/s.jsonl", kind: "omp" },
					],
					folders: [{ path: dir, used: 0 }],
					catalog: new Map(),
				}),
				known: () => false,
			},
		},
		{
			configPath,
			tokensPath: join(dir, "push_tokens.json"),
			spool: extra.spool ?? join(dir, "notify"),
			watchMs: 50,
			pollMs: 50,
			pushMs: 50,
			startMs: 60_000,
		},
	);
	cleanups.push(() => host.stop());
	return { host, logs };
}

describe("the config file", () => {
	test("a new pairing moves the host to its room; a removed pairing stops it", async () => {
		const relay = startRelay();
		cleanups.push(relay.stop);
		const dir = tmp();
		const path = join(dir, "mac_host.json");
		const first = ensureConfig({ relay: relay.url, name: "One" }, path);
		if (!first.ok) throw new Error(String(first.error));
		const { host, logs } = makeHost(dir, path);
		const done = host.start();
		await waitFor(() => relay.rooms.has(first.value.link.roomId));

		const second = ensureConfig({ new: true }, path);
		if (!second.ok) throw new Error(String(second.error));
		await waitFor(() => relay.rooms.has(second.value.link.roomId) && !relay.rooms.has(first.value.link.roomId));
		expect(logs.join("\n")).toContain("the pairing changed, moving to its new room");

		rmSync(path);
		expect(await done).toEqual({ reason: "the pairing was removed", failed: false });
		await waitFor(() => relay.rooms.size === 0);
	});

	test("no pairing: the host doesn't start, and says why", () => {
		const dir = tmp();
		const { host } = makeHost(dir, join(dir, "missing.json"));
		expect(() => host.start()).toThrow("there is no pairing yet: run /portal pair first");
	});
});

describe("failures inside a step", () => {
	test("a headless omp that exits before sharing turns its start into an error", async () => {
		const relay = startRelay();
		cleanups.push(relay.stop);
		const dir = tmp();
		const path = join(dir, "mac_host.json");
		const made = ensureConfig({ relay: relay.url }, path);
		if (!made.ok) throw new Error(String(made.error));
		const { host } = makeHost(dir, path);
		void host.start();
		host.starting.set("11111111-2222-4333-8444-555566667777", performance.now() + 60_000);
		host.exited("11111111-2222-4333-8444-555566667777", 127);
		await host.idle();
		expect(host.starting.size).toBe(0);
		expect(host.failed.get("11111111-2222-4333-8444-555566667777")).toBe(
			"omp stopped (exit 127) before it shared the session: look at it on the computer.",
		);
	});
});

describe("saved sessions", () => {
	const SIDS = [
		"aaaaaaaa-0000-4000-8000-000000000001",
		"aaaaaaaa-0000-4000-8000-000000000002",
		"aaaaaaaa-0000-4000-8000-000000000003",
	];

	function session(root: string, sid: string, cwd: string, mtime: number, lines: object[]) {
		const dir = join(root, "project");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, `2026-12-04_${sid}.jsonl`);
		writeFileSync(file, `${lines.map(l => JSON.stringify(l)).join("\n")}\n`);
		utimesSync(file, mtime, mtime);
	}

	test("newest first, titled by the title slot or the first user message, shared ones left out, folders that exist", () => {
		const root = tmp();
		const work = tmp();
		session(root, SIDS[0], work, 1000, [
			{ type: "title", title: "Named\nsecond line" },
			{ type: "session", id: SIDS[0], cwd: work },
		]);
		session(root, SIDS[1], "/gone/folder", 2000, [
			{ type: "session", id: SIDS[1], cwd: "/gone/folder" },
			{ type: "message", message: { role: "user", content: [{ type: "text", text: "\n  First ask  \n" }] } },
		]);
		session(root, SIDS[2], work, 3000, [{ type: "session", id: SIDS[2], cwd: work }]);
		mkdirSync(join(root, "project", SIDS[0]), { recursive: true });

		const { entries, folders, catalog } = newest(25, 12, new Set([SIDS[2]]), new Map(), root);
		expect(entries.map(({ path: _path, ...e }) => e)).toEqual([
			{ sid: SIDS[1], title: "First ask", cwd: "/gone/folder", modified: 2_000_000, kind: "pi" },
			{ sid: SIDS[0], title: "Named", cwd: work, modified: 1_000_000, kind: "omp" },
		]);
		expect(folders).toEqual([{ path: work, used: 3_000_000 }]);
		expect(catalog.size).toBe(3);
		expect(known(SIDS[0], root)).toBe(true);
		expect(known("bbbbbbbb-0000-4000-8000-000000000001", root)).toBe(false);
	});

	test("PI_CODING_AGENT_DIR is omp's and pi's: one directory for both, each keeping its own files", () => {
		const saved = { omp: process.env.PORTAL_OMP_SESSIONS, pi: process.env.PORTAL_PI_SESSIONS };
		delete process.env.PORTAL_OMP_SESSIONS;
		delete process.env.PORTAL_PI_SESSIONS;
		process.env.PI_CODING_AGENT_DIR = "/agents/dir";
		try {
			expect(ompSessionsDir()).toBe("/agents/dir/sessions");
			expect(piSessionsDir()).toBe("/agents/dir/sessions");
		} finally {
			delete process.env.PI_CODING_AGENT_DIR;
			process.env.PORTAL_OMP_SESSIONS = saved.omp;
			process.env.PORTAL_PI_SESSIONS = saved.pi;
		}
	});

	test("pi's: the last session_info names it, past the first 64 KiB too; omp and pi in one directory each keep their own", () => {
		const root = tmp();
		const work = tmp();
		session(root, SIDS[0], work, 1000, [
			{ type: "session", version: 3, id: SIDS[0], cwd: work },
			{ type: "session_info", name: "Early name" },
			{ type: "message", message: { role: "user", content: "x".repeat(70_000) } },
			{ type: "session_info", name: "Final name" },
		]);
		session(root, SIDS[1], work, 2000, [
			{ type: "title", title: "omp work" },
			{ type: "session", id: SIDS[1], cwd: work },
		]);
		const pi = newest(25, 12, new Set(), new Map(), root, "pi").entries;
		expect(pi.map(e => [e.sid, e.title, e.kind])).toEqual([[SIDS[0], "Final name", "pi"]]);
		expect(pi[0].path).toEndWith(`_${SIDS[0]}.jsonl`);
		expect(newest(25, 12, new Set(), new Map(), root, "omp").entries.map(e => e.title)).toEqual(["omp work"]);
	});
});
