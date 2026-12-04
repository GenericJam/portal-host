/**
 * Asks the omp on this computer about its shared (Collab) sessions
 * (`Mix.Portal.Omp`): `omp collab list --json`, `omp collab link <id> --json`
 * and which saved sessions a running omp holds (`omp session lease --json`).
 * Never throws: a missing omp, a failed command or unexpected JSON is an error sentence.
 */
import type { OmpHost } from "./directory.ts";
import { type Link, parseLink } from "./link.ts";
import { field, ompExecutable, runJson } from "./proc.ts";

export type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export interface Omp {
	list(): Promise<Result<OmpHost[]>>;
	link(host: OmpHost): Promise<Result<Link>>;
	lease(sids: string[]): Promise<Result<Set<string>>>;
}

async function omp(args: string[]): Promise<{ ok: true; json: unknown } | { ok: false; error: string }> {
	const cmd = ompExecutable();
	if (!cmd) return { ok: false, error: "omp isn't on the PATH (or set $PORTAL_OMP to it)." };
	return runJson(cmd, args, `omp ${args.slice(0, 2).join(" ")}`);
}

export const cliOmp: Omp = {
	async list() {
		const r = await omp(["collab", "list", "--json"]);
		if (!r.ok) return r;
		const hosts = field(r.json, "hosts");
		if (!Array.isArray(hosts)) return { ok: false, error: "omp collab list said something unexpected." };
		return { ok: true, value: hosts.filter(h => h && typeof h === "object" && !Array.isArray(h)) };
	},

	async link(host) {
		if (typeof host.instanceId !== "string") return { ok: false, error: "omp listed a session without an instanceId." };
		const r = await omp(["collab", "link", host.instanceId, "--json"]);
		if (!r.ok) return r;
		const url = field(r.json, "url");
		if (typeof url !== "string") return { ok: false, error: "omp collab link said something unexpected." };
		const link = parseLink(url);
		return link.ok ? link : { ok: false, error: `omp's link didn't parse: ${link.error}` };
	},

	async lease(sids) {
		if (sids.length === 0) return { ok: true, value: new Set() };
		const r = await omp(["session", "lease", "--json", "--", ...sids]);
		if (!r.ok) return r;
		const held = field(r.json, "held");
		if (!Array.isArray(held)) return { ok: false, error: "omp session lease said something unexpected." };
		return { ok: true, value: new Set(held.filter(s => typeof s === "string")) };
	},
};
