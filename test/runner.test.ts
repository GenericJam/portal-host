/** Where a phone's session runs: in Rex when a Rex server answers, else headless. */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnScript } from "../src/pty.ts";
import { bootstrapAgent, launcher } from "../src/service.ts";
import { OVERLAY, type StartRequest, createRunner, label, ompArgs, ompLaunch, piArgs, piLaunch } from "../src/runner.ts";

const dir = mkdtempSync(join(tmpdir(), "omp-portal-runner-"));
const calls = join(dir, "rex-calls.txt");
const rex = join(dir, "rex");
const overlay = join(dir, "overlay.yml");
const req: StartRequest = { agent: "omp", sid: "11111111-2222-4333-8444-555566667777", cwd: dir, title: "Old work" };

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
	const spawned: Array<{ argv: string[]; cwd: string; env: Record<string, string> }> = [];
	const exits: Array<[string, number]> = [];
	const ended = Promise.withResolvers<number>();
	const r = createRunner({
		launches: { omp: ompLaunch(overlay), pi: piLaunch },
		log() {},
		rexCommand: () => rex,
		loginEnv: async () => ({ PATH: "/login/bin", API_KEY: "from-zshrc", BUN_BE_BUN: "1" }),
		onExit: (sid, code) => exits.push([sid, code]),
		spawnHeadless(argv, cwd, env) {
			spawned.push({ argv, cwd, env });
			// A stand-in process: it "exits" when the test resolves `ended`.
			return { exited: ended.promise, kill() {} };
		},
	});
	return { r, spawned, exits, ended };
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

	test("no Rex server: headless omp in the folder, with the login shell's environment; its exit is reported", async () => {
		delete process.env.REX_UP;
		const { r, spawned, exits, ended } = runner();
		process.env.PORTAL_OMP = process.execPath;
		try {
			expect(await r.start({ ...req, text: "Fix -it" })).toEqual({ ok: true, value: "headless" });
		} finally {
			process.env.PORTAL_OMP = "/nonexistent/omp";
		}
		expect(spawned).toHaveLength(1);
		expect(spawned[0].cwd).toBe(dir);
		expect(spawned[0].argv).toEqual([process.execPath, "--session-id", req.sid, "--config", overlay, "--", "Fix -it"]);
		expect(spawned[0].env).toEqual({ PATH: "/login/bin", API_KEY: "from-zshrc", TERM: "xterm-256color" });
		ended.resolve(1);
		await ended.promise;
		await Promise.resolve();
		expect(exits).toEqual([[req.sid, 1]]);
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

	test("pi's words: resume by the saved file; a new one's first message after --, never read as a file", () => {
		const pi: StartRequest = { ...req, agent: "pi", path: "/s/2026_x.jsonl" };
		expect(piArgs(pi)).toEqual(["--session", "/s/2026_x.jsonl"]);
		expect(piArgs({ ...pi, text: "" })).toEqual(["--session-id", req.sid]);
		expect(piArgs({ ...pi, text: "-v please" })).toEqual(["--session-id", req.sid, "--", "-v please"]);
		expect(piArgs({ ...pi, text: "@/etc/passwd" })).toEqual(["--session-id", req.sid, "--", " @/etc/passwd"]);
	});

	test("Rex running: a pi session opens in Rex as pi", async () => {
		process.env.REX_UP = "1";
		writeFileSync(calls, "");
		const { r } = runner();
		const pi: StartRequest = { ...req, agent: "pi", path: join(dir, "s.jsonl") };
		expect(await r.start(pi)).toEqual({ ok: true, value: "rex" });
		const lines = readFileSync(calls, "utf8").trim().split("\n");
		expect(lines.at(-1)).toBe(
			`--autostart=false window new -s s-9 Old work --focus=false --cwd ${dir} --interactive --json -- /nonexistent/pi --session ${pi.path}`,
		);
	});

	test("an agent the runner can't start: an error the phone shows", async () => {
		const r = createRunner({ launches: {}, log() {} });
		expect(await r.start({ ...req, agent: "pi" })).toEqual({ ok: false, error: "This computer can't start pi sessions." });
	});

	test("tab labels never start with a dash and stay short", () => {
		expect(label("--config=/tmp/x\nmore", "/a/b")).toBe("config=/tmp/x");
		expect(label(null, "/a/project")).toBe("project");
		expect(label("x".repeat(60), "/a")).toBe(`${"x".repeat(39)}…`);
		expect(label("\u202e", "/")).toBe("omp");
	});
});

describe("a terminal under Node (script)", () => {
	test("the program gets a 120×40 terminal and stdin that doesn't end; its status comes back; kill stops it", async () => {
		const out = join(dir, "pty.txt");
		const done = spawnScript(
			["/bin/sh", "-c", `stty size > ${out}; exec 3<&0; (cat <&3 > /dev/null; echo ended >> ${out}) & sleep 1; exit 3`],
			dir,
			{
				PATH: process.env.PATH ?? "/usr/bin:/bin",
			},
		);
		expect(await done.exited).toBe(3);
		expect(readFileSync(out, "utf8")).toBe("40 120\n");
		const held = spawnScript(["/bin/sh", "-c", "sleep 30"], dir, { PATH: process.env.PATH ?? "/usr/bin:/bin" });
		held.kill();
		expect(await held.exited).not.toBe(0);
	});
});

describe("the login service's program", () => {
	test("omp's binary runs the daemon; an omp that is a Bun script (omp's npm package) doesn't: the Bun running this does", () => {
		const script = join(dir, "omp-script");
		writeFileSync(script, "#!/usr/bin/env bun\nconsole.log('omp cli')\n");
		chmodSync(script, 0o755);
		const binary = join(dir, "omp-binary");
		writeFileSync(binary, Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0, 0]));
		chmodSync(binary, 0o755);
		try {
			process.env.PORTAL_OMP = script;
			expect(launcher().argv[0]).toBe(process.execPath);
			process.env.PORTAL_OMP = binary;
			expect(launcher()).toMatchObject({ argv: [binary, expect.stringMatching(/src\/daemon\.ts$/)], bun: true });
		} finally {
			process.env.PORTAL_OMP = "/nonexistent/omp";
		}
	});
});

describe("loading the LaunchAgent", () => {
	/** A launchctl that knows the old job for `printsLeft` more looks and answers bootstrap with `bootstraps`, in order. */
	function launchctl(printsLeft: number, bootstraps: number[]) {
		const calls: string[] = [];
		let slept = 0;
		const run = (_command: string, args: string[]) => {
			calls.push(args[0]);
			if (args[0] === "print") return { code: printsLeft-- > 0 ? 0 : 113, out: "" };
			if (args[0] === "bootstrap") return { code: bootstraps.shift() ?? 0, out: "Input/output error" };
			return { code: 0, out: "" };
		};
		const wait = async (ms: number) => {
			slept += ms;
		};
		return { calls, run, wait, slept: () => slept };
	}

	test("waits until the old job is gone, and tries a bootstrap refused with error 5 once more", async () => {
		const l = launchctl(2, [5, 0]);
		await bootstrapAgent("/a.plist", "501", l.run, l.wait);
		expect(l.calls).toEqual(["bootout", "print", "print", "print", "bootstrap", "print", "bootstrap"]);
	});

	test("the waits are bounded; a second refusal is an error that says what to do", async () => {
		const l = launchctl(Number.POSITIVE_INFINITY, [5, 5]);
		const failed = bootstrapAgent("/a.plist", "501", l.run, l.wait);
		await expect(failed).rejects.toThrow("launchctl bootstrap failed (5): Input/output error.");
		await expect(failed).rejects.toThrow("launchctl bootout gui/501/");
		expect(l.calls.filter(c => c === "bootstrap")).toHaveLength(2);
		expect(l.slept()).toBeLessThanOrEqual(10_000 + 3000 + 1000);
	});
});
