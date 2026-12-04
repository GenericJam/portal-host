/**
 * Running the host at login: a macOS LaunchAgent or a systemd user unit that
 * runs `daemon.ts` with the omp executable (`BUN_BE_BUN=1`, so omp's embedded
 * Bun runs it: nothing else to install). Both restart a host that failed and
 * leave one that stopped on purpose.
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configPath } from "./config.ts";
import { DAEMON, runningHost } from "./instance.ts";
import { ompExecutable } from "./proc.ts";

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
	"PI_CODING_AGENT_DIR",
	"SHELL",
];

export type Platform = "launchd" | "systemd" | "none";

export function servicePlatform(): Platform {
	if (process.platform === "darwin") return "launchd";
	if (process.platform === "linux" && Bun.which("systemctl")) return "systemd";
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

/**
 * The program that runs `daemon.ts`: this omp (or the Bun running it), by the
 * `omp` on the PATH when that is the same binary, so an upgrade that moves
 * the binary (a Homebrew Cellar path) doesn't break the service.
 */
export function launcher(): string[] {
	const omp = Bun.which("omp");
	try {
		if (omp && realpathSync(omp) === realpathSync(process.execPath)) return [omp, DAEMON];
	} catch {}
	return [process.execPath, DAEMON];
}

/** The host's environment: this PATH, the pairing and the omp it uses, and the PORTAL_* settings now set. */
export function hostEnv(): Record<string, string> {
	const env: Record<string, string> = {
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		BUN_BE_BUN: "1",
		NODE_USE_SYSTEM_CA: "1",
		PORTAL_HOST_CONFIG: configPath(),
	};
	const omp = ompExecutable();
	if (omp) env.PORTAL_OMP = omp;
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
Description=Portal host for omp (serves this computer's omp sessions to the paired phones)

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

export function installed(): boolean {
	const path = servicePath();
	return path !== undefined && existsSync(path);
}

/** Writes and loads the service. Throws a sentence when it can't. */
export function install(): string {
	const platform = servicePlatform();
	const path = servicePath(platform);
	const log = logPath();
	if (!path)
		throw new Error("Running the host at login needs macOS (launchd) or Linux with systemd. Use /portal host start instead.");
	mkdirSync(dirname(path), { recursive: true });
	mkdirSync(dirname(log), { recursive: true });
	if (platform === "launchd") {
		writeFileSync(path, plist(launcher(), hostEnv(), log));
		// A loaded agent is replaced.
		cmd("launchctl", ["bootout", `gui/${uid()}/${LABEL}`]);
		const r = cmd("launchctl", ["bootstrap", `gui/${uid()}`, path]);
		if (r.code !== 0) throw new Error(`launchctl bootstrap failed (${r.code}): ${r.out}`);
	} else {
		writeFileSync(path, unit(launcher(), hostEnv(), log));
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
export function start(): string {
	if (installed()) {
		const r =
			servicePlatform() === "launchd"
				? cmd("launchctl", ["kickstart", `gui/${uid()}/${LABEL}`])
				: cmd("systemctl", ["--user", "start", UNIT]);
		if (r.code !== 0 && servicePlatform() === "launchd") {
			// Not loaded (a bootout by hand): load it, which runs it.
			const b = cmd("launchctl", ["bootstrap", `gui/${uid()}`, servicePath()!]);
			if (b.code !== 0) throw new Error(`launchctl bootstrap failed (${b.code}): ${b.out}`);
		} else if (r.code !== 0) {
			throw new Error(`systemctl --user start failed (${r.code}): ${r.out}`);
		}
		return "the service";
	}
	const log = logPath();
	mkdirSync(dirname(log), { recursive: true });
	const fd = openSync(log, "a", 0o600);
	const [program, ...args] = launcher();
	const child = spawn(program, args, { detached: true, stdio: ["ignore", fd, fd], env: { ...process.env, ...hostEnv() } });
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
