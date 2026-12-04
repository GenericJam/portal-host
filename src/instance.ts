/**
 * One host per user: the running host's pid is in `omp-portal-host.pid` next
 * to the config. A pid file whose process is gone, or isn't this host, is stale.
 * An Elixir `mix portal.host` serving the same pairing counts as running too.
 */
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { besideConfig, configPath } from "./config.ts";
import { join } from "node:path";

export const PID_FILE = "omp-portal-host.pid";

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
	const cmd = command(pid);
	return cmd?.includes("daemon.ts") ? { kind: "omp-portal", pid } : undefined;
}

/** A process's environment: `/proc/<pid>/environ` on Linux, `ps -E` on macOS (this user's processes only). */
function environment(pid: number): Map<string, string> {
	const env = new Map<string, string>();
	let entries: string[];
	try {
		entries = readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
	} catch {
		const out = spawnSync("ps", ["-wwE", "-o", "command=", "-p", String(pid)], { encoding: "utf8" });
		entries = out.stdout?.split(" ") ?? [];
	}
	for (const entry of entries) {
		const m = /^([A-Z_][A-Z0-9_]*)=(.*)$/s.exec(entry.trim());
		if (m && !env.has(m[1])) env.set(m[1], m[2]);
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

/** Takes the pid file for this process; the host already running when it can't. */
export function claim(): Running {
	const running = runningHost();
	if (running && running.pid !== process.pid) return running;
	writeFileSync(pidFile(), `${process.pid}\n`, { mode: 0o600 });
	return undefined;
}

export function release(): void {
	try {
		if (Number(readFileSync(pidFile(), "utf8").trim()) === process.pid) rmSync(pidFile());
	} catch {}
}
