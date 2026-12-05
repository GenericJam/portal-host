/**
 * The coding agents whose sessions the host publishes: omp (its Collab
 * sessions through the omp CLI, `omp.ts`), pi (sessions this package's pi
 * extension shares, through its registry, `pi/registry.ts`) and opencode
 * (every session of its server, hosted here: `opencode/bridge.ts`). Each also
 * names its saved sessions, which the host offers: omp's and pi's files, or
 * opencode's server's list.
 */
import type { AgentName, OmpHost } from "./directory.ts";
import { type Link, parseLink } from "./link.ts";
import { type Result, cliOmp } from "./omp.ts";
import { opencodeInstalled } from "./opencode/api.ts";
import type { OpencodeBridge, SavedSession } from "./opencode/bridge.ts";
import { hostLink, listHosts } from "./pi/registry.ts";
import { ompExecutable, piExecutable } from "./proc.ts";
import { type FolderUse, ompSessionsDir, piSessionsDir } from "./sessions.ts";

export interface Agent {
	name: AgentName;
	/** This computer has it: its sessions are listed, and phones may start it. */
	installed(): boolean;
	/** Its shared sessions now, as `omp collab list` entries. */
	list(): Promise<Result<OmpHost[]>>;
	link(host: OmpHost): Promise<Result<Link>>;
	/** Which of the saved sessions `sids` a running agent holds without sharing. */
	lease(sids: string[]): Promise<Result<Set<string>>>;
	/** The directory it saves sessions in, as files (omp, pi). */
	sessionsDir?(): string;
	/**
	 * Its `n` newest saved sessions not in `exclude`, and the `m` folders they
	 * ran in, when it keeps no session files (opencode).
	 */
	saved?(n: number, m: number, exclude: Set<string>): Promise<Result<{ entries: SavedSession[]; folders: FolderUse[] }>>;
	/**
	 * The `done` and `input` notices it saw since the last call (opencode's
	 * events): its sessions' states between looks aren't compared then.
	 */
	notices?(): Array<["done" | "input", OmpHost]>;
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

/** opencode, through `bridge`, which hosts its sessions' rooms. */
export function opencodeAgent(bridge: OpencodeBridge): Agent {
	return {
		name: "opencode",
		installed: opencodeInstalled,
		list: () => bridge.list(),
		link: async host => bridge.link(host),
		// Its server runs every session: none is held elsewhere.
		lease: async () => ({ ok: true, value: new Set() }),
		saved: (n, m, exclude) => bridge.saved(n, m, exclude),
		notices: () => bridge.notices(),
	};
}
