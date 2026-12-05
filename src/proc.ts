/**
 * Running omp, pi, opencode and rex: never through a shell, each word its own argument.
 * Plain `node:child_process`, so it runs the same under Node and under omp's Bun.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { basename, delimiter, isAbsolute, join } from "node:path";

const MAX_OUTPUT = 300;
const TIMEOUT_MS = 30_000;

/** The environment for a child omp: without `BUN_BE_BUN`, which would make it Bun instead. */
export function childEnv(extra: Record<string, string | undefined> = {}): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [k, v] of Object.entries({ ...process.env, ...extra })) {
		if (v !== undefined && k !== "BUN_BE_BUN") env[k] = v;
	}
	return env;
}

function executable(path: string): boolean {
	try {
		accessSync(path, constants.X_OK);
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

/** `command`'s path: itself when it is a path to an executable, else the first executable of that name on the PATH. */
export function which(command: string, path = process.env.PATH ?? ""): string | undefined {
	if (command === "") return undefined;
	if (command.includes("/")) return isAbsolute(command) && executable(command) ? command : undefined;
	for (const dir of path.split(delimiter)) {
		if (dir === "") continue;
		const candidate = join(dir, command);
		if (executable(candidate)) return candidate;
	}
	return undefined;
}

/** The omp executable: `$PORTAL_OMP`, else `omp` on the PATH, else this process when it is omp. */
export function ompExecutable(): string | undefined {
	if (process.env.PORTAL_OMP) return which(process.env.PORTAL_OMP);
	return which("omp") ?? (basename(process.execPath).startsWith("omp") ? process.execPath : undefined);
}

/** The pi executable: `$PORTAL_PI`, else `pi` on the PATH. */
export function piExecutable(): string | undefined {
	return which(process.env.PORTAL_PI || "pi");
}

/** The opencode executable: `$PORTAL_OPENCODE`, else `opencode` on the PATH, else this process when it is opencode. */
export function opencodeExecutable(): string | undefined {
	if (process.env.PORTAL_OPENCODE) return which(process.env.PORTAL_OPENCODE);
	return which("opencode") ?? (basename(process.execPath).startsWith("opencode") ? process.execPath : undefined);
}

export interface Ran {
	code: number;
	out: string;
}

/** Runs `cmd` with `args`; `merge` puts stderr into `out`. Throws only when it can't start. */
export function run(cmd: string, args: string[], opts: { merge?: boolean; timeoutMs?: number } = {}): Promise<Ran> {
	const { promise, resolve, reject } = Promise.withResolvers<Ran>();
	const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], env: childEnv() });
	const out: Buffer[] = [];
	const err: Buffer[] = [];
	child.stdout.on("data", (b: Buffer) => out.push(b));
	child.stderr.on("data", (b: Buffer) => err.push(b));
	const timer = setTimeout(() => child.kill("SIGTERM"), opts.timeoutMs ?? TIMEOUT_MS);
	child.on("error", e => {
		clearTimeout(timer);
		reject(e);
	});
	child.on("close", code => {
		clearTimeout(timer);
		const text = Buffer.concat(out).toString("utf8");
		resolve({
			code: code ?? 1,
			out: opts.merge ? text + Buffer.concat(err).toString("utf8") : text,
		});
	});
	return promise;
}

/** At most 300 characters of a command's output, for an error sentence. */
export function excerpt(out: string): string {
	const text = out.trim();
	return text.length > MAX_OUTPUT ? `${text.slice(0, MAX_OUTPUT)}…` : text;
}

/** Runs a command that answers JSON: the JSON, or a sentence saying why not. */
export async function runJson(
	cmd: string,
	args: string[],
	name: string,
	merge = false,
): Promise<{ ok: true; json: unknown } | { ok: false; error: string }> {
	let ran: Ran;
	try {
		ran = await run(cmd, args, { merge });
	} catch (e) {
		return { ok: false, error: `Couldn't run ${name.split(" ")[0]}: ${(e as Error).message}` };
	}
	if (ran.code !== 0) return { ok: false, error: `${name} failed (${ran.code}):\n${excerpt(ran.out)}` };
	try {
		return { ok: true, json: JSON.parse(ran.out) };
	} catch {
		return { ok: false, error: `${name} didn't answer JSON.` };
	}
}

/** A field of parsed JSON, when it is an object that has it. */
export function field(json: unknown, key: string): unknown {
	return json && typeof json === "object" && key in json ? (json as Record<string, unknown>)[key] : undefined;
}

export function sleep(ms: number): Promise<void> {
	const { promise, resolve } = Promise.withResolvers<void>();
	setTimeout(resolve, ms);
	return promise;
}
