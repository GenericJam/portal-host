/**
 * One host per user: the running host's pid is in `omp-portal-host.pid` next
 * to the config, created exclusively. A pid file whose process is gone, or
 * isn't this package's daemon (any copy of it: omp and pi each install their
 * own), is stale. An Elixir `mix portal.host` serving the same pairing counts
 * as running too.
 */
import { spawnSync } from "node:child_process";
import { closeSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { besideConfig, configPath, privateDir } from "./config.ts";

export const PID_FILE = "omp-portal-host.pid";
export const DAEMON = join(import.meta.dirname, "daemon.ts");

/** A command line running some copy of this package's daemon. */
export const isDaemonCommand = (command: string) => /\/src\/daemon\.ts(\s|$)/.test(command);

export type Running = { kind: "omp-portal" | "elixir"; pid: number } | undefined;

function command(pid: number): string | undefined {
	const out = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
	return out.status === 0 ? out.stdout.trim() : undefined;
}

export function pidFile(path = configPath()): string {
	return besideConfig(PID_FILE, path);
}

function ourHost(): Running {
	let pid: number;
	try {
		pid = Number(readFileSync(pidFile(), "utf8").trim());
	} catch {
		return undefined;
	}
	if (!Number.isInteger(pid) || pid <= 0) return undefined;
	const running = command(pid);
	return running !== undefined && isDaemonCommand(running) ? { kind: "omp-portal", pid } : undefined;
}

/**
 * `HOME` and `PORTAL_HOST_CONFIG` of a process: from `/proc/<pid>/environ` on
 * Linux, from `ps -E` (this user's processes) on macOS, whose values may hold
 * spaces: each runs to the next ` NAME=`.
 */
function environment(pid: number): Map<string, string> {
	const env = new Map<string, string>();
	try {
		for (const entry of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
			const eq = entry.indexOf("=");
			if (eq > 0) env.set(entry.slice(0, eq), entry.slice(eq + 1));
		}
		return env;
	} catch {}
	const out = spawnSync("ps", ["-wwE", "-o", "command=", "-p", String(pid)], { encoding: "utf8" }).stdout ?? "";
	for (const name of ["HOME", "PORTAL_HOST_CONFIG"]) {
		const m = new RegExp(` ${name}=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|\\n|$)`).exec(out);
		if (m) env.set(name, m[1]);
	}
	return env;
}

/** An Elixir `mix portal.host` serving this pairing: its config path, from its environment, is ours. */
function elixirHost(): Running {
	const out = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" });
	for (const line of out.stdout?.split("\n") ?? []) {
		const m = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (!m || !/beam\.smp\b.*\bmix portal\.host\b/.test(m[2])) continue;
		const pid = Number(m[1]);
		const env = environment(pid);
		const home = env.get("HOME");
		const path = env.get("PORTAL_HOST_CONFIG") || (home && join(home, ".config", "portal", "mac_host.json"));
		if (path === configPath()) return { kind: "elixir", pid };
	}
	return undefined;
}

/** The host serving this pairing now, if any. */
export function runningHost(): Running {
	return ourHost() ?? elixirHost();
}

/** Takes the pid file for this process (created exclusively); the host already running when it can't. */
export function claim(): Running {
	const elixir = elixirHost();
	if (elixir) return elixir;
	const path = pidFile();
	privateDir(dirname(path));
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const fd = openSync(path, "wx", 0o600);
			writeSync(fd, `${process.pid}\n`);
			closeSync(fd);
			return undefined;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			const stale = readFileSync(path, "utf8");
			const running = ourHost();
			if (running && running.pid !== process.pid) return running;
			// Stale: its process is gone, or is something else now. Removed only if no other host replaced it meanwhile.
			if (readFileSync(path, "utf8") === stale) rmSync(path, { force: true });
		}
	}
	throw new Error(`Can't take ${path}: another host keeps making it.`);
}

export function release(): void {
	try {
		if (Number(readFileSync(pidFile(), "utf8").trim()) === process.pid) rmSync(pidFile());
	} catch {}
}
