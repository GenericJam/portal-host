/** Where a phone's session runs: in Rex when a Rex server answers, else headless. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OVERLAY, createRunner, label, ompArgs } from "../src/runner.ts";

const dir = mkdtempSync(join(tmpdir(), "omp-portal-runner-"));
const calls = join(dir, "rex-calls.txt");
const rex = join(dir, "rex");
const overlay = join(dir, "overlay.yml");
const req = { sid: "11111111-2222-4333-8444-555566667777", cwd: dir, title: "Old work" };

// A stand-in rex: `ls` answers when REX_UP is set, and every call is recorded.
beforeAll(() => {
	writeFileSync(
		rex,
		`#!/bin/sh
echo "$@" >> "${calls}"
case "$2" in
  ls) if [ -n "$REX_UP" ]; then echo '{"sessions":[{"label":"portal","session_id":"s-9"}]}'; else echo "no server" >&2; exit 1; fi ;;
  *) echo '{"ok":true}' ;;
esac
`,
	);
	chmodSync(rex, 0o755);
});

afterAll(() => {
	delete process.env.REX_UP;
});

function runner() {
	const spawned: Array<{ argv: string[]; cwd: string }> = [];
	const r = createRunner({
		overlay,
		log() {},
		rexCommand: () => rex,
		spawnHeadless(argv, cwd) {
			spawned.push({ argv, cwd });
			return { exited: new Promise<number>(() => {}), kill() {} } as unknown as Subprocess;
		},
	});
	return { r, spawned };
}

describe("runner", () => {
	test("Rex running: a new tab in its portal session, omp with the overlay", async () => {
		process.env.REX_UP = "1";
		writeFileSync(calls, "");
		const { r, spawned } = runner();
		expect(await r.start(req)).toEqual({ ok: true, value: "rex" });
		expect(spawned).toEqual([]);
		const lines = readFileSync(calls, "utf8").trim().split("\n");
		expect(lines.at(-1)).toBe(
			`--autostart=false window new -s s-9 Old work --focus=false --cwd ${dir} --interactive --json -- /nonexistent/omp --resume ${req.sid} --config ${overlay}`,
		);
		expect(readFileSync(overlay, "utf8")).toBe(OVERLAY);
	});

	test("no Rex server: headless omp in the folder, through the login shell", async () => {
		delete process.env.REX_UP;
		const { r, spawned } = runner();
		process.env.PORTAL_OMP = process.execPath;
		try {
			expect(await r.start({ ...req, text: "Fix -it" })).toEqual({ ok: true, value: "headless" });
		} finally {
			process.env.PORTAL_OMP = "/nonexistent/omp";
		}
		expect(spawned).toHaveLength(1);
		expect(spawned[0].cwd).toBe(dir);
		expect(spawned[0].argv.slice(1, 6)).toEqual(["-l", "-i", "-c", 'exec "$@"', "omp-portal"]);
		expect(spawned[0].argv.slice(6)).toEqual([process.execPath, "--session-id", req.sid, "--config", overlay, "--", "Fix -it"]);
	});

	test("no Rex and no omp: an error the phone shows", async () => {
		delete process.env.REX_UP;
		const { r } = runner();
		expect(await r.start(req)).toEqual({ ok: false, error: "omp isn't on the PATH (or set $PORTAL_OMP to it)." });
	});

	test("omp's words: the first message after --, none when blank", () => {
		expect(ompArgs({ ...req, text: "  " }, "/o.yml")).toEqual(["--session-id", req.sid, "--config", "/o.yml"]);
		expect(ompArgs(req, "/o.yml")).toEqual(["--resume", req.sid, "--config", "/o.yml"]);
	});

	test("tab labels never start with a dash and stay short", () => {
		expect(label("--config=/tmp/x\nmore", "/a/b")).toBe("config=/tmp/x");
		expect(label(null, "/a/project")).toBe("project");
		expect(label("x".repeat(60), "/a")).toBe(`${"x".repeat(39)}…`);
		expect(label("\u202e", "/")).toBe("omp");
	});
});
