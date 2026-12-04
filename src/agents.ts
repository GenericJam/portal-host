/**
 * The coding agents whose sessions the host publishes: omp (its Collab
 * sessions through the omp CLI, `omp.ts`) and pi (sessions this package's pi
 * extension shares, through its registry, `pi/registry.ts`). Each also names
 * where it saves sessions, for the saved ones the host offers.
 */
import type { AgentName, OmpHost } from "./directory.ts";
import { type Link, parseLink } from "./link.ts";
import { type Result, cliOmp } from "./omp.ts";
import { hostLink, listHosts } from "./pi/registry.ts";
import { ompExecutable, piExecutable } from "./proc.ts";
import { ompSessionsDir, piSessionsDir } from "./sessions.ts";

export interface Agent {
	name: AgentName;
	/** This computer has it: its sessions are listed, and phones may start it. */
	installed(): boolean;
	/** Its shared sessions now, as `omp collab list` entries. */
	list(): Promise<Result<OmpHost[]>>;
	link(host: OmpHost): Promise<Result<Link>>;
	/** Which of the saved sessions `sids` a running agent holds without sharing. */
	lease(sids: string[]): Promise<Result<Set<string>>>;
	sessionsDir(): string;
}

export const ompAgent: Agent = {
	name: "omp",
	installed: () => ompExecutable() !== undefined,
	list: cliOmp.list,
	link: cliOmp.link,
	lease: cliOmp.lease,
	sessionsDir: ompSessionsDir,
};

export const piAgent: Agent = {
	name: "pi",
	installed: () => piExecutable() !== undefined,
	// A session is listed once its room is on the relay: before that it has no link to give.
	list: async () => ({ ok: true, value: (await listHosts()).filter(h => h.relayConnected === true) }),
	async link(host) {
		if (typeof host.instanceId !== "string") return { ok: false, error: "pi listed a session without an instanceId." };
		const url = await hostLink(host.instanceId);
		if (!url.ok) return url;
		const link = parseLink(url.value);
		return link.ok ? link : { ok: false, error: `pi's link didn't parse: ${link.error}` };
	},
	// pi keeps no lease: a pi running a session shares it (and so lists it), or doesn't run this package.
	lease: async () => ({ ok: true, value: new Set() }),
	sessionsDir: piSessionsDir,
};

export const AGENTS: Agent[] = [ompAgent, piAgent];
