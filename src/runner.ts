/**
 * Starts a saved omp session again, or a new one, when a paired phone asks:
 * in Rex when a Rex server is running (`Mix.Portal.Rex`), else in a headless
 * omp this host keeps alive.
 *
 * Either way the session runs omp's interactive mode with an overlay that
 * sets `collab.autoStart: control` for that omp, so it shares itself and
 * `omp collab list` lists it (omp's `--mode rpc` has no Collab, so "headless"
 * is the interactive omp in a pseudo-terminal this host holds). Each word goes
 * to rex or omp as its own argument, never through a shell on this side.
 *
 * In Rex the session opens in a new tab of the Rex session `portal` (made when
 * there is none), without taking the focus, with the login shell's
 * interactive environment, as a tab opened by hand. Headless, it runs with the
 * login shell's interactive environment too (`shellEnv`), so it sees the same
 * PATH and API keys, and lives as long as this host.
 */
import type { Subprocess } from "bun";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { Result } from "./omp.ts";
import { childEnv, field, ompExecutable, runJson } from "./proc.ts";
import { basename, clip } from "./text.ts";

const SESSION_LABEL = "portal";
const MAX_LABEL = 40;

export const OVERLAY = "collab:\n  autoStart: control\n";

export interface StartRequest {
	sid: string;
	cwd: string;
	/** The saved session's title, or a new session's first message. */
	title: string | null;
	/** A new session's first message (`""` for none); absent to resume. */
	text?: string;
}

export type Where = "rex" | "headless";

export interface Runner {
	start(req: StartRequest): Promise<Result<Where>>;
	/** Stops the headless sessions this host holds. */
	stopAll(): void;
}

/** omp's arguments: resume `sid`, or start it new with its first message after `--`. */
export function ompArgs(req: StartRequest, overlay: string): string[] {
	if (req.text === undefined) return ["--resume", req.sid, "--config", overlay];
	const message = req.text.trim() === "" ? [] : ["--", req.text];
	return ["--session-id", req.sid, "--config", overlay, ...message];
}

/** The tab's name: the title's first line, else the folder; never starting with a dash, short. */
export function label(title: string | null, cwd: string): string {
	const first = title ? (title.trim().split("\n")[0] ?? "") : "";
	const text = (first !== "" ? first : basename(cwd))
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/^-+/, "")
		.trim();
	return text === "" ? "omp" : clip(text, MAX_LABEL);
}

function writeOverlay(path: string): Result<undefined> {
	try {
		if (readFileSync(path, "utf8") === OVERLAY) return { ok: true, value: undefined };
	} catch {}
	try {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, OVERLAY);
		return { ok: true, value: undefined };
	} catch (e) {
		return { ok: false, error: `Can't write ${path}: ${(e as Error).message}.` };
	}
}

export interface RunnerDeps {
	overlay: string;
	log: (level: "info" | "warn", text: string) => void;
	/** A headless omp ended: the host marks its start failed if omp hadn't shared it yet. */
	onExit?: (sid: string, code: number) => void;
	/** Starts a headless omp; the default runs it in a pseudo-terminal. */
	spawnHeadless?: (argv: string[], cwd: string, env: Record<string, string>) => Subprocess;
	/** The login shell's environment; the default asks the shell. */
	loginEnv?: () => Promise<Record<string, string>>;
	rexCommand?: () => string | undefined;
}

function rexCommand(): string | undefined {
	return Bun.which(process.env.PORTAL_REX || "rex") ?? undefined;
}

async function rex(cmd: string, args: string[]) {
	const dash = args.findIndex(a => a.startsWith("-"));
	const name = ["rex", ...args.slice(0, dash < 0 ? args.length : dash)].join(" ");
	return runJson(cmd, ["--autostart=false", ...args], name, true);
}

/**
 * The environment of the user's interactive login shell (PATH, API keys from
 * `~/.zshrc` and the like), as a terminal tab gets it: the shell runs
 * `/usr/bin/env -0`, so any shell works (zsh, bash, fish, nu). This host's own
 * environment when the shell doesn't answer.
 */
async function shellEnv(): Promise<Record<string, string>> {
	const shell = process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
	try {
		const proc = Bun.spawn([shell, "-l", "-i", "-c", "/usr/bin/env -0"], {
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			env: childEnv(),
			timeout: 15_000,
		});
		const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
		const entries = out.split("\0");
		// Whatever the shell's startup files printed sticks to the first entry: keep its last line only.
		entries[0] = entries[0].slice(entries[0].lastIndexOf("\n") + 1);
		const env: Record<string, string> = {};
		for (const entry of entries) {
			const eq = entry.indexOf("=");
			if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
		}
		if (code === 0 && env.PATH) return env;
	} catch {}
	return childEnv();
}

const SHELL_ENV_MS = 5 * 60_000;
let cachedEnv: { at: number; env: Promise<Record<string, string>> } | undefined;

/** `shellEnv`, asked at most every 5 minutes: a slow shell startup doesn't hold up every start. */
function cachedShellEnv(): Promise<Record<string, string>> {
	if (!cachedEnv || performance.now() - cachedEnv.at > SHELL_ENV_MS) cachedEnv = { at: performance.now(), env: shellEnv() };
	return cachedEnv.env;
}

function defaultSpawn(argv: string[], cwd: string, env: Record<string, string>): Subprocess {
	return Bun.spawn(argv, {
		cwd,
		env,
		// The data is read and dropped: omp's TUI needs a terminal, nobody watches it here.
		terminal: { cols: 120, rows: 40, data() {} },
	} as Parameters<typeof Bun.spawn>[1]);
}

export function createRunner(deps: RunnerDeps): Runner {
	const headless = new Map<string, Subprocess>();
	const findRex = deps.rexCommand ?? rexCommand;
	const spawn = deps.spawnHeadless ?? defaultSpawn;
	const loginEnv = deps.loginEnv ?? cachedShellEnv;

	async function inRex(cmd: string, sessions: unknown, req: StartRequest, args: string[]): Promise<Result<Where>> {
		if (!Array.isArray(sessions)) return { ok: false, error: "rex ls said something unexpected." };
		const id = sessions.find(s => s?.label === SESSION_LABEL && typeof s.session_id === "string")?.session_id;
		const name = label(req.title, req.cwd);
		const where = id ? ["window", "new", "-s", id, name, "--focus=false"] : ["new", SESSION_LABEL, `--window=${name}`];
		const omp = process.env.PORTAL_OMP || "omp";
		const created = await rex(cmd, [...where, "--cwd", req.cwd, "--interactive", "--json", "--", omp, ...args]);
		return created.ok ? { ok: true, value: "rex" } : created;
	}

	async function inHeadless(req: StartRequest, args: string[]): Promise<Result<Where>> {
		const omp = ompExecutable();
		if (!omp) return { ok: false, error: "omp isn't on the PATH (or set $PORTAL_OMP to it)." };
		const env: Record<string, string> = { ...(await loginEnv()), TERM: "xterm-256color" };
		delete env.BUN_BE_BUN;
		let proc: Subprocess;
		try {
			proc = spawn([omp, ...args], req.cwd, env);
		} catch (e) {
			return { ok: false, error: `Couldn't start omp: ${(e as Error).message}` };
		}
		headless.set(req.sid, proc);
		proc.exited.then(code => {
			if (headless.get(req.sid) !== proc) return;
			headless.delete(req.sid);
			deps.log("info", `Portal host: the headless omp of ${req.sid} exited (${code})`);
			deps.onExit?.(req.sid, code);
		});
		return { ok: true, value: "headless" };
	}

	return {
		async start(req) {
			const written = writeOverlay(deps.overlay);
			if (!written.ok) return written;
			const args = ompArgs(req, deps.overlay);
			const cmd = findRex();
			// Rex only when a server answers: rex never starts one from here.
			const ls = cmd ? await rex(cmd, ["ls", "--json"]) : undefined;
			if (cmd && ls?.ok) return inRex(cmd, field(ls.json, "sessions"), req, args);
			return inHeadless(req, args);
		},
		stopAll() {
			for (const [sid, proc] of headless) {
				headless.delete(sid);
				proc.kill("SIGTERM");
			}
		},
	};
}
