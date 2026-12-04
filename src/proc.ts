/** Running omp and rex: never through a shell, each word its own argument. */
import { basename } from "node:path";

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

/** The omp executable: `$PORTAL_OMP`, else `omp` on the PATH, else this process when it is omp. */
export function ompExecutable(): string | undefined {
	if (process.env.PORTAL_OMP) return Bun.which(process.env.PORTAL_OMP) ?? undefined;
	const found = Bun.which("omp");
	if (found) return found;
	return basename(process.execPath).startsWith("omp") ? process.execPath : undefined;
}

export interface Ran {
	code: number;
	out: string;
}

/** Runs `cmd` with `args`; `merge` puts stderr into `out`. Throws only when it can't start. */
export async function run(cmd: string, args: string[], opts: { merge?: boolean; timeoutMs?: number } = {}): Promise<Ran> {
	const proc = Bun.spawn([cmd, ...args], {
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		env: childEnv(),
		timeout: opts.timeoutMs ?? TIMEOUT_MS,
	});
	const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
	return { code, out: opts.merge ? out + err : out };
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
