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
 * interactive environment, as a tab opened by hand. Headless, it runs under
 * the login shell's interactive environment too (`$SHELL -l -i`), so it sees
 * the same PATH and API keys, and lives as long as this host.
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
	/** Starts a headless omp; the default runs it in a pseudo-terminal. */
	spawnHeadless?: (argv: string[], cwd: string) => Subprocess;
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

function loginShell(): string {
	return process.env.SHELL || (process.platform === "darwin" ? "/bin/zsh" : "/bin/sh");
}

function defaultSpawn(argv: string[], cwd: string): Subprocess {
	return Bun.spawn(argv, {
		cwd,
		env: childEnv({ TERM: "xterm-256color" }),
		// The data is read and dropped: omp's TUI needs a terminal, nobody watches it here.
		terminal: { cols: 120, rows: 40, data() {} },
	} as Parameters<typeof Bun.spawn>[1]);
}

export function createRunner(deps: RunnerDeps): Runner {
	const headless = new Map<string, Subprocess>();
	const findRex = deps.rexCommand ?? rexCommand;
	const spawn = deps.spawnHeadless ?? defaultSpawn;

	async function inRex(cmd: string, req: StartRequest, args: string[]): Promise<Result<Where>> {
		const ls = await rex(cmd, ["ls", "--json"]);
		if (!ls.ok) return ls;
		const sessions = field(ls.json, "sessions");
		if (!Array.isArray(sessions)) return { ok: false, error: "rex ls said something unexpected." };
		const id = sessions.find(s => s?.label === SESSION_LABEL && typeof s.session_id === "string")?.session_id;
		const name = label(req.title, req.cwd);
		const where = id ? ["window", "new", "-s", id, name, "--focus=false"] : ["new", SESSION_LABEL, `--window=${name}`];
		const omp = process.env.PORTAL_OMP || "omp";
		const created = await rex(cmd, [...where, "--cwd", req.cwd, "--interactive", "--json", "--", omp, ...args]);
		return created.ok ? { ok: true, value: "rex" } : created;
	}

	function inHeadless(req: StartRequest, args: string[]): Result<Where> {
		const omp = ompExecutable();
		if (!omp) return { ok: false, error: "omp isn't on the PATH (or set $PORTAL_OMP to it)." };
		const argv = [loginShell(), "-l", "-i", "-c", 'exec "$@"', "omp-portal", omp, ...args];
		let proc: Subprocess;
		try {
			proc = spawn(argv, req.cwd);
		} catch (e) {
			return { ok: false, error: `Couldn't start omp: ${(e as Error).message}` };
		}
		headless.set(req.sid, proc);
		proc.exited.then(code => {
			if (headless.get(req.sid) === proc) headless.delete(req.sid);
			deps.log("info", `Portal host: the headless omp of ${req.sid} exited (${code})`);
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
			if (cmd && (await rex(cmd, ["ls", "--json"])).ok) return inRex(cmd, req, args);
			return inHeadless(req, args);
		},
		stopAll() {
			for (const proc of headless.values()) proc.kill("SIGTERM");
			headless.clear();
		},
	};
}
