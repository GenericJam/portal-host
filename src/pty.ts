/**
 * A program in a pseudo-terminal nobody watches: omp's and pi's interactive
 * modes need a terminal, and a session a phone starts headless runs in one.
 *
 * Under omp's Bun it is Bun's own terminal; under Node it is `script(1)`,
 * which every macOS and Linux has: `script` holds the terminal, `sh` sets its
 * size (a pipe gives `script` none to copy) and execs the program, whose
 * words are positional parameters, never parsed by the shell. Linux's
 * `script` takes one command line (`-c`), so there each word is quoted.
 *
 * `script` copies its stdin into the terminal and, at its end, may end the
 * session with ^D, so its stdin is a pipe nobody writes to: a `sleep`'s,
 * which first says its pid, so that once `script` ends the `sh` around it
 * ends the `sleep` and exits with `script`'s status. (Node's own pipes are
 * sockets, and FIFOs act like them on macOS: `script` fails on them, at
 * `tcgetattr`.) That `sh` leads a process group, so stopping the session
 * stops them all.
 */
import { spawn } from "node:child_process";

export const COLS = 120;
export const ROWS = 40;

export interface Child {
	exited: Promise<number>;
	kill(signal?: NodeJS.Signals): void;
}

// Linux's `script` runs its command line with `$SHELL`, which is `sh` here: the program gets the user's back.
const SIZED = `stty cols ${COLS} rows ${ROWS} 2>/dev/null; SHELL=$PORTAL_PTY_SHELL; export SHELL; unset PORTAL_PTY_SHELL; exec "$0" "$@"`;

// Runs its arguments (`script …`) with a pipe for stdin that stays open and silent until they end.
const HOLD_STDIN = `sh -c 'echo $$; exec sleep 2147483647' | { read p; "$@"; c=$?; kill "$p" 2>/dev/null; exit $c; }`;

/** `text` as one single-quoted shell word. */
export function shellQuote(text: string): string {
	return `'${text.replaceAll("'", `'\\''`)}'`;
}

/** The `script` command line that runs `argv` in a terminal of COLS × ROWS. */
export function scriptArgv(argv: string[], platform = process.platform): string[] {
	const sized = ["sh", "-c", SIZED, ...argv];
	if (platform === "linux") return ["script", "-q", "-f", "-e", "-c", sized.map(shellQuote).join(" "), "/dev/null"];
	return ["script", "-q", "/dev/null", ...sized];
}

interface BunSpawn {
	spawn(argv: string[], opts: Record<string, unknown>): { exited: Promise<number>; kill(signal?: string): void };
}

/** Runs `argv` in a pseudo-terminal; throws when it can't start. */
export function spawnTerminal(argv: string[], cwd: string, env: Record<string, string>): Child {
	const bun = (globalThis as { Bun?: BunSpawn }).Bun;
	if (bun) {
		const proc = bun.spawn(argv, {
			cwd,
			env,
			// The data is read and dropped: nobody watches this terminal.
			terminal: { cols: COLS, rows: ROWS, data() {} },
		});
		return { exited: proc.exited, kill: signal => proc.kill(signal) };
	}
	return spawnScript(argv, cwd, env);
}

/** `spawnTerminal` with `script(1)`, as under Node. */
export function spawnScript(argv: string[], cwd: string, env: Record<string, string>): Child {
	const child = spawn("sh", ["-c", HOLD_STDIN, "sh", ...scriptArgv(argv)], {
		cwd,
		env: { ...env, SHELL: "/bin/sh", PORTAL_PTY_SHELL: env.SHELL ?? "/bin/sh" },
		stdio: "ignore",
		detached: true,
	});
	const { promise, resolve } = Promise.withResolvers<number>();
	child.on("error", () => resolve(127));
	child.on("close", code => resolve(code ?? 1));
	return {
		exited: promise,
		kill(signal = "SIGTERM") {
			try {
				if (child.pid !== undefined) process.kill(-child.pid, signal);
			} catch {}
		},
	};
}
