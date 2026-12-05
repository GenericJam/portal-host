/**
 * Running the host at login: a macOS LaunchAgent or a systemd user unit that
 * runs `daemon.ts` with the omp executable (`BUN_BE_BUN=1`, so omp's embedded
 * Bun runs it) when omp is installed, else with the Bun that runs this (Bun,
 * or opencode's binary, Bun inside too), else with Node (22.19 or later, which
 * runs TypeScript as it is: what pi runs on). Both restart a host that failed
 * and leave one that stopped on purpose. The label and file names are the
 * ones the omp-only package used, so installing again replaces its service.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { configPath } from "./config.ts";
import { DAEMON, runningHost } from "./instance.ts";
import { ompExecutable, opencodeExecutable, sleep, which } from "./proc.ts";

export const LABEL = "com.genericjam.omp-portal";
export const UNIT = "omp-portal-host.service";
export const ELIXIR_PLIST = join(homedir(), "Library", "LaunchAgents", "com.genericjam.portal.host.plist");

const PASSED = [
	"PORTAL_REX",
	"PORTAL_PUSH_DIR",
	"PORTAL_NOTIFY_DIR",
	"PORTAL_PUSH_RELAY",
	"PORTAL_RELAY",
	"PORTAL_RELAY_FALLBACK",
	"PORTAL_OMP_SESSIONS",
	"PORTAL_PI",
	"PORTAL_PI_SESSIONS",
	"PORTAL_PI_RUN",
	"PORTAL_PI_RELAY",
	"PORTAL_OPENCODE",
	"PORTAL_OPENCODE_URL",
	"PI_CODING_AGENT_DIR",
	"PI_CODING_AGENT_SESSION_DIR",
	"XDG_STATE_HOME",
	"SHELL",
];

/** The oldest Node that runs the host: it strips TypeScript types by default and has a global WebSocket. */
export const MIN_NODE = [22, 19] as const;

export type Platform = "launchd" | "systemd" | "none";

export function servicePlatform(): Platform {
	if (process.platform === "darwin") return "launchd";
	if (process.platform === "linux" && which("systemctl")) return "systemd";
	return "none";
}

export function servicePath(platform = servicePlatform()): string | undefined {
	if (platform === "launchd") return join(homedir(), "Library", "LaunchAgents", `${LABEL}.plist`);
	if (platform === "systemd") return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user", UNIT);
	return undefined;
}

export function logPath(): string {
	if (process.platform === "darwin") return join(homedir(), "Library", "Logs", "omp-portal-host.log");
	return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "omp-portal", "host.log");
}

export function nodeVersionOk(version: string): boolean {
	const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
	return major > MIN_NODE[0] || (major === MIN_NODE[0] && minor >= MIN_NODE[1]);
}

export interface Launcher {
	argv: string[];
	/** omp's (or Bun's) runtime, which needs `BUN_BE_BUN=1`; else Node. */
	bun: boolean;
}

/**
 * An omp that runs `daemon.ts` with `BUN_BE_BUN=1`: omp's compiled binary
 * (the same file as the omp running this, or no `#!` script: omp's npm
 * package puts `dist/cli.js`, a Bun script, on the PATH, which would run
 * omp's own CLI instead).
 */
export function nativeOmp(path: string): boolean {
	try {
		const real = realpathSync(path);
		if (real === realpathSync(process.execPath)) return true;
		const fd = openSync(real, "r");
		try {
			const head = Buffer.alloc(2);
			return readSync(fd, head, 0, 2, 0) === 2 && head.toString("latin1") !== "#!";
		} finally {
			closeSync(fd);
		}
	} catch {
		return false;
	}
}

/**
 * The program that runs `daemon.ts`: omp's binary when it is installed, by
 * the `omp` on the PATH (so an upgrade that moves the binary, a Homebrew
 * Cellar path, doesn't break the service); else the Bun running this
 * (opencode's binary, by the `opencode` on the PATH when that is it); else
 * Node: this one, or the `node` on the PATH. Throws when there is none new
 * enough.
 */
export function launcher(): Launcher {
	const omp = ompExecutable();
	if (omp && nativeOmp(omp)) return { argv: [omp, DAEMON], bun: true };
	if (process.versions.bun) {
		const opencode = basename(process.execPath).startsWith("opencode") ? opencodeExecutable() : undefined;
		const same = opencode !== undefined && realpathSync(opencode) === realpathSync(process.execPath);
		return { argv: [same ? opencode : process.execPath, DAEMON], bun: true };
	}
	const node = basename(process.execPath).startsWith("node") ? process.execPath : which("node");
	if (!node) throw new Error("The host needs omp, or Node 22.19 or later, on the PATH.");
	const version = node === process.execPath ? process.version : nodeVersion(node);
	if (!version || !nodeVersionOk(version)) {
		throw new Error(`The host needs Node ${MIN_NODE.join(".")} or later; ${node} is ${version ?? "unknown"}.`);
	}
	return { argv: [node, DAEMON], bun: false };
}

function nodeVersion(node: string): string | undefined {
	const r = spawnSync(node, ["--version"], { encoding: "utf8" });
	return r.status === 0 ? r.stdout.trim() : undefined;
}

/** The host's environment: this PATH, the pairing, the omp and opencode it uses, and the PORTAL_* settings now set. */
export function hostEnv(bun: boolean): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		...(bun ? { BUN_BE_BUN: "1" } : {}),
		NODE_USE_SYSTEM_CA: "1",
		PORTAL_HOST_CONFIG: configPath(),
	};
	const omp = ompExecutable();
	if (omp) env.PORTAL_OMP = omp;
	const opencode = opencodeExecutable();
	if (opencode) env.PORTAL_OPENCODE = opencode;
	for (const name of PASSED) {
		const value = process.env[name];
		if (value) env[name] = value;
	}
	return env;
}

function xml(text: string): string {
	return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

export function plist(argv: string[], env: Record<string, string>, log: string): string {
	const args = argv.map(a => `    <string>${xml(a)}</string>`).join("\n");
	const vars = Object.keys(env)
		.sort()
		.map(k => `    <key>${xml(k)}</key>\n    <string>${xml(env[k])}</string>`)
		.join("\n");
	return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${args}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${vars}
  </dict>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key>
    <false/>
  </dict>
  <key>ThrottleInterval</key>
  <integer>30</integer>
  <key>StandardOutPath</key>
  <string>${xml(log)}</string>
  <key>StandardErrorPath</key>
  <string>${xml(log)}</string>
</dict>
</plist>
`;
}

// systemd: a word in ExecStart or Environment, quoted, with `%` (a specifier) doubled.
function quoted(text: string): string {
	return `"${text.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replaceAll("%", "%%")}"`;
}

export function unit(argv: string[], env: Record<string, string>, log: string): string {
	const vars = Object.keys(env)
		.sort()
		.map(k => `Environment=${quoted(`${k}=${env[k]}`)}`)
		.join("\n");
	return `[Unit]
Description=Portal host (serves this computer's omp and pi sessions to the paired phones)

[Service]
ExecStart=${argv.map(quoted).join(" ")}
${vars}
Restart=on-failure
RestartSec=30
StandardOutput=append:${log}
StandardError=append:${log}

[Install]
WantedBy=default.target
`;
}

function cmd(command: string, args: string[]): { code: number; out: string } {
	const r = spawnSync(command, args, { encoding: "utf8" });
	return { code: r.status ?? 1, out: `${r.stdout ?? ""}${r.stderr ?? ""}`.trim() };
}

const uid = () => String(process.getuid?.() ?? cmd("id", ["-u"]).out);

export type Run = (command: string, args: string[]) => { code: number; out: string };

const BOOTOUT_WAIT_MS = 10_000;
const RETRY_WAIT_MS = 3000;
const POLL_MS = 100;
/**
 * launchctl's "Input/output error": among other causes, a job of that label
 * still being torn down, one still loaded, a disabled one, or a bad plist.
 */
const EIO = 5;

/**
 * Loads the LaunchAgent at `path` as `gui/<uid>`, replacing a loaded one:
 * boots it out, waits (at most 10 s, without blocking: the agent's UI and
 * sockets go on) until launchd no longer knows the label, then bootstraps; a
 * bootstrap refused with error 5 waits again (at most 3 s) and is tried once
 * more. Throws a sentence that says what to do when it can't.
 */
export async function bootstrapAgent(
	path: string,
	user: string,
	run: Run = cmd,
	wait: (ms: number) => Promise<void> = sleep,
): Promise<void> {
	const job = `gui/${user}/${LABEL}`;
	const gone = async (most: number) => {
		for (let waited = 0; run("launchctl", ["print", job]).code === 0 && waited < most; waited += POLL_MS) await wait(POLL_MS);
	};
	run("launchctl", ["bootout", job]);
	await gone(BOOTOUT_WAIT_MS);
	let r = run("launchctl", ["bootstrap", `gui/${user}`, path]);
	if (r.code === EIO) {
		await gone(RETRY_WAIT_MS);
		await wait(1000);
		r = run("launchctl", ["bootstrap", `gui/${user}`, path]);
	}
	if (r.code === 0) return;
	const how =
		r.code === EIO
			? ` The old host (${job}) may still be loaded, or the service disabled: run launchctl bootout ${job} (or launchctl enable ${job}), then install again.`
			: "";
	throw new Error(`launchctl bootstrap failed (${r.code}): ${r.out.trim()}.${how}`);
}

export function installed(): boolean {
	const path = servicePath();
	return path !== undefined && existsSync(path);
}

/**
 * The `daemon.ts` the installed service runs, when it is gone: an update that
 * installs each version in a directory of its own (opencode's plugins) leaves
 * the service on the old one. Undefined when it is there, or no service is.
 */
export function goneDaemon(): string | undefined {
	const path = servicePath();
	if (!path || !existsSync(path)) return undefined;
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch {
		return undefined;
	}
	const daemon = /(\/[^<>"\n]*\/src\/daemon\.ts)/.exec(text)?.[1];
	return daemon && !existsSync(daemon) ? daemon : undefined;
}

/** Writes and loads the service. Throws a sentence when it can't. */
export async function install(): Promise<string> {
	const platform = servicePlatform();
	const path = servicePath(platform);
	const log = logPath();
	if (!path)
		throw new Error("Running the host at login needs macOS (launchd) or Linux with systemd. Use /portal host start instead.");
	mkdirSync(dirname(path), { recursive: true });
	mkdirSync(dirname(log), { recursive: true });
	const { argv, bun } = launcher();
	if (platform === "launchd") {
		writeFileSync(path, plist(argv, hostEnv(bun), log));
		// A loaded agent is replaced.
		await bootstrapAgent(path, uid());
	} else {
		writeFileSync(path, unit(argv, hostEnv(bun), log));
		cmd("systemctl", ["--user", "daemon-reload"]);
		const r = cmd("systemctl", ["--user", "enable", "--now", UNIT]);
		if (r.code !== 0) throw new Error(`systemctl --user enable failed (${r.code}): ${r.out}`);
		// A running host restarts on the new unit.
		cmd("systemctl", ["--user", "restart", UNIT]);
	}
	return log;
}

/** Stops and removes the service: whether it was loaded. */
export function uninstall(): boolean {
	const platform = servicePlatform();
	const path = servicePath(platform);
	if (!path) return false;
	let loaded = false;
	if (platform === "launchd") loaded = cmd("launchctl", ["bootout", `gui/${uid()}/${LABEL}`]).code === 0;
	else loaded = cmd("systemctl", ["--user", "disable", "--now", UNIT]).code === 0;
	rmSync(path, { force: true });
	if (platform === "systemd") cmd("systemctl", ["--user", "daemon-reload"]);
	return loaded;
}

/** Starts the host: through the service when installed, else as a background process logging to `logPath()`. */
export async function start(): Promise<string> {
	if (installed()) {
		const r =
			servicePlatform() === "launchd"
				? cmd("launchctl", ["kickstart", `gui/${uid()}/${LABEL}`])
				: cmd("systemctl", ["--user", "start", UNIT]);
		if (r.code !== 0 && servicePlatform() === "launchd") {
			// Not loaded (a bootout by hand): load it, which runs it.
			await bootstrapAgent(servicePath()!, uid());
		} else if (r.code !== 0) {
			throw new Error(`systemctl --user start failed (${r.code}): ${r.out}`);
		}
		return "the service";
	}
	const log = logPath();
	mkdirSync(dirname(log), { recursive: true });
	const fd = openSync(log, "a", 0o600);
	const { argv, bun } = launcher();
	const [program, ...args] = argv;
	const env = { ...process.env, ...hostEnv(bun) };
	if (!bun) delete env.BUN_BE_BUN;
	const child = spawn(program, args, { detached: true, stdio: ["ignore", fd, fd], env });
	child.unref();
	closeSync(fd);
	return `a background process (log: ${log})`;
}

/** Stops the running host: what stopped, or why nothing did. */
export function stop(): string {
	const running = runningHost();
	if (running?.kind === "elixir")
		return `An Elixir mix portal.host (pid ${running.pid}) serves this pairing: stop it where it runs.`;
	if (installed()) {
		// SIGTERM ends the host cleanly (exit 0), so the service manager leaves it stopped until the next login.
		if (servicePlatform() === "launchd") cmd("launchctl", ["kill", "SIGTERM", `gui/${uid()}/${LABEL}`]);
		else cmd("systemctl", ["--user", "stop", UNIT]);
	}
	if (running) {
		try {
			process.kill(running.pid, "SIGTERM");
		} catch {}
		return `Stopped the host (pid ${running.pid}).`;
	}
	return "The host isn't running.";
}
