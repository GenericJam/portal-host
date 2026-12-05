/**
 * Starts a saved session again, or a new one, when a paired phone asks: in
 * Rex when a Rex server is running (`Mix.Portal.Rex`), else headless, in a
 * pseudo-terminal this host keeps alive (`pty.ts`).
 *
 * Either way the session runs its agent's interactive mode, which shares
 * itself: omp with an overlay that sets `collab.autoStart: control` (omp's
 * `--mode rpc` has no Collab), pi through this package's pi extension, which
 * shares every pi session while the computer is paired. Each word goes to
 * rex, omp, pi or opencode as its own argument, never through a shell on this
 * side.
 *
 * opencode is different: its background server runs every session, so the
 * session starts there (`Launch.open`: the bridge opens its room, and sends a
 * new one's first message), and a Rex tab, when Rex runs, only shows it
 * (`opencode <cwd> --session <id>`); without Rex nothing else runs.
 *
 * In Rex the session opens in a new tab of the Rex session `portal` (made when
 * there is none), without taking the focus, with the login shell's
 * interactive environment, as a tab opened by hand. Headless, it runs with the
 * login shell's interactive environment too (`shellEnv`), so it sees the same
 * PATH and API keys, and lives as long as this host.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { AgentName } from "./directory.ts";
import type { Result } from "./omp.ts";
import { childEnv, field, ompExecutable, opencodeExecutable, piExecutable, runJson, which } from "./proc.ts";
import { type Child, spawnTerminal } from "./pty.ts";
import { basename, clip } from "./text.ts";

const SESSION_LABEL = "portal";
const MAX_LABEL = 40;

export const OVERLAY = "collab:\n  autoStart: control\n";

export interface StartRequest {
	agent: AgentName;
	sid: string;
	cwd: string;
	/** The saved session's title, or a new session's first message. */
	title: string | null;
	/** A new session's first message (`""` for none); absent to resume. */
	text?: string;
	/** The saved session's file, when the agent resumes by path (pi). */
	path?: string;
}

export type Where = "rex" | "headless";

export interface Runner {
	start(req: StartRequest): Promise<Result<Where>>;
	/** Stops the headless sessions this host holds. */
	stopAll(): void;
}

/** How to start one agent. */
export interface Launch {
	/** The command Rex runs (its own PATH finds it). */
	command(): string;
	/** The executable a headless session runs, undefined when it isn't installed. */
	executable(): string | undefined;
	/** Why it can't start: it isn't installed. */
	missing: string;
	args(req: StartRequest): string[];
	/** Runs before each start (omp's overlay file). */
	prepare?(): Result<undefined>;
	/**
	 * Starts the session without a process of its own (opencode's server runs
	 * it): the request as the Rex tab shows it (opencode's session id).
	 */
	open?(req: StartRequest): Promise<Result<StartRequest>>;
}

/** omp's arguments: resume `sid`, or start it new with its first message after `--`. */
export function ompArgs(req: StartRequest, overlay: string): string[] {
	if (req.text === undefined) return ["--resume", req.sid, "--config", overlay];
	const message = req.text.trim() === "" ? [] : ["--", req.text];
	return ["--session-id", req.sid, "--config", overlay, ...message];
}

/**
 * pi's arguments: resume the saved file (by its path, so pi never asks which
 * session an id means), or start `sid` new with its first message after `--`.
 * pi reads a message starting with `@` as a file to attach: a space keeps it text.
 */
export function piArgs(req: StartRequest): string[] {
	if (req.text === undefined) return ["--session", req.path ?? req.sid];
	const text = req.text.startsWith("@") ? ` ${req.text}` : req.text;
	return ["--session-id", req.sid, ...(req.text.trim() === "" ? [] : ["--", text])];
}

export function ompLaunch(overlay: string): Launch {
	return {
		command: () => process.env.PORTAL_OMP || "omp",
		executable: ompExecutable,
		missing: "omp isn't on the PATH (or set $PORTAL_OMP to it).",
		args: req => ompArgs(req, overlay),
		prepare: () => writeOverlay(overlay),
	};
}

export const piLaunch: Launch = {
	command: () => process.env.PORTAL_PI || "pi",
	executable: piExecutable,
	missing: "pi isn't on the PATH (or set $PORTAL_PI to it).",
	args: piArgs,
};

/** opencode's arguments: its TUI on the session in its folder (the server runs it already). */
export function opencodeArgs(req: StartRequest): string[] {
	return [req.cwd, "--session", req.sid];
}

/**
 * opencode: `open` resumes (`text` absent) or creates the session through its
 * server, and answers opencode's id for it.
 */
export function opencodeLaunch(open: (req: StartRequest) => Promise<Result<string>>): Launch {
	return {
		command: () => process.env.PORTAL_OPENCODE || "opencode",
		executable: opencodeExecutable,
		missing: "opencode isn't on the PATH (or set $PORTAL_OPENCODE to it).",
		args: opencodeArgs,
		async open(req) {
			const sid = await open(req);
			return sid.ok ? { ok: true, value: { ...req, sid: sid.value } } : sid;
		},
	};
}

/** The tab's name: the title's first line, else the folder; never starting with a dash, short. */
export function label(title: string | null, cwd: string, agent: AgentName = "omp"): string {
	const first = title ? (title.trim().split("\n")[0] ?? "") : "";
	const text = (first !== "" ? first : basename(cwd))
		.replace(/[\p{Cc}\p{Cf}]/gu, " ")
		.replace(/^-+/, "")
		.trim();
	return text === "" ? agent : clip(text, MAX_LABEL);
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
	launches: Partial<Record<AgentName, Launch>>;
	log: (level: "info" | "warn", text: string) => void;
	/** A headless session ended: the host marks its start failed if it hadn't been shared yet. */
	onExit?: (sid: string, code: number) => void;
	/** Starts a headless session; the default runs it in a pseudo-terminal. */
	spawnHeadless?: (argv: string[], cwd: string, env: Record<string, string>) => Child;
	/** The login shell's environment; the default asks the shell. */
	loginEnv?: () => Promise<Record<string, string>>;
	rexCommand?: () => string | undefined;
}

function rexCommand(): string | undefined {
	return which(process.env.PORTAL_REX || "rex");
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
	const { promise, resolve } = Promise.withResolvers<{ out: string; code: number }>();
	try {
		const child = spawn(shell, ["-l", "-i", "-c", "/usr/bin/env -0"], {
			stdio: ["ignore", "pipe", "ignore"],
			env: childEnv(),
			timeout: 15_000,
		});
		const chunks: Buffer[] = [];
		child.stdout.on("data", (b: Buffer) => chunks.push(b));
		child.on("error", () => resolve({ out: "", code: 1 }));
		child.on("close", code => resolve({ out: Buffer.concat(chunks).toString("utf8"), code: code ?? 1 }));
	} catch {
		resolve({ out: "", code: 1 });
	}
	const { out, code } = await promise;
	const entries = out.split("\0");
	// Whatever the shell's startup files printed sticks to the first entry: keep its last line only.
	entries[0] = entries[0].slice(entries[0].lastIndexOf("\n") + 1);
	const env: Record<string, string> = {};
	for (const entry of entries) {
		const eq = entry.indexOf("=");
		if (eq > 0) env[entry.slice(0, eq)] = entry.slice(eq + 1);
	}
	return code === 0 && env.PATH ? env : childEnv();
}

const SHELL_ENV_MS = 5 * 60_000;
let cachedEnv: { at: number; env: Promise<Record<string, string>> } | undefined;

/** `shellEnv`, asked at most every 5 minutes: a slow shell startup doesn't hold up every start. */
function cachedShellEnv(): Promise<Record<string, string>> {
	if (!cachedEnv || performance.now() - cachedEnv.at > SHELL_ENV_MS) cachedEnv = { at: performance.now(), env: shellEnv() };
	return cachedEnv.env;
}

export function createRunner(deps: RunnerDeps): Runner {
	const headless = new Map<string, Child>();
	const findRex = deps.rexCommand ?? rexCommand;
	const spawnHeadless = deps.spawnHeadless ?? spawnTerminal;
	const loginEnv = deps.loginEnv ?? cachedShellEnv;

	async function inRex(cmd: string, sessions: unknown, req: StartRequest, launch: Launch): Promise<Result<Where>> {
		if (!Array.isArray(sessions)) return { ok: false, error: "rex ls said something unexpected." };
		const id = sessions.find(s => s?.label === SESSION_LABEL && typeof s.session_id === "string")?.session_id;
		const name = label(req.title, req.cwd, req.agent);
		const where = id ? ["window", "new", "-s", id, name, "--focus=false"] : ["new", SESSION_LABEL, `--window=${name}`];
		const created = await rex(cmd, [
			...where,
			"--cwd",
			req.cwd,
			"--interactive",
			"--json",
			"--",
			launch.command(),
			...launch.args(req),
		]);
		return created.ok ? { ok: true, value: "rex" } : created;
	}

	async function inHeadless(req: StartRequest, launch: Launch): Promise<Result<Where>> {
		const program = launch.executable();
		if (!program) return { ok: false, error: launch.missing };
		const env: Record<string, string> = { ...(await loginEnv()), TERM: "xterm-256color" };
		delete env.BUN_BE_BUN;
		let child: Child;
		try {
			child = spawnHeadless([program, ...launch.args(req)], req.cwd, env);
		} catch (e) {
			return { ok: false, error: `Couldn't start ${req.agent}: ${(e as Error).message}` };
		}
		headless.set(req.sid, child);
		child.exited.then(code => {
			if (headless.get(req.sid) !== child) return;
			headless.delete(req.sid);
			deps.log("info", `Portal host: the headless ${req.agent} of ${req.sid} exited (${code})`);
			deps.onExit?.(req.sid, code);
		});
		return { ok: true, value: "headless" };
	}

	return {
		async start(req) {
			const launch = deps.launches[req.agent];
			if (!launch) return { ok: false, error: `This computer can't start ${req.agent} sessions.` };
			const prepared = launch.prepare?.();
			if (prepared && !prepared.ok) return prepared;
			const opened = launch.open ? await launch.open(req) : undefined;
			if (opened && !opened.ok) return opened;
			const cmd = findRex();
			// Rex only when a server answers: rex never starts one from here.
			const ls = cmd ? await rex(cmd, ["ls", "--json"]) : undefined;
			if (!opened) {
				if (cmd && ls?.ok) return inRex(cmd, field(ls.json, "sessions"), req, launch);
				return inHeadless(req, launch);
			}
			// Started already: a Rex tab that can't open leaves it running.
			if (cmd && ls?.ok && launch.executable()) {
				const tab = await inRex(cmd, field(ls.json, "sessions"), opened.value, launch);
				if (tab.ok) return tab;
				deps.log("warn", `Portal host: no Rex tab for the ${req.agent} session ${opened.value.sid}: ${tab.error}`);
			}
			return { ok: true, value: "headless" };
		},
		stopAll() {
			for (const [sid, child] of headless) {
				headless.delete(sid);
				child.kill("SIGTERM");
			}
		},
	};
}
