/**
 * The directory host (`Mix.Portal.Host`): hosts this computer's directory room
 * on its relay and every fallback relay, and publishes its omp, pi and
 * opencode sessions to the paired phones.
 *
 * - A phone's `list` gets the signed list back; while a phone is in the room,
 *   the agents are asked again every 3 s and a changed list goes to every
 *   relay with a phone. Asks within a second of the last look get the last
 *   list again.
 * - Each agent installed here (`agents.ts`) is asked for its shared sessions;
 *   each comes with its control link (asked once per room generation) and its
 *   `agent`. The 25 newest saved sessions of all agents that aren't shared are
 *   offered too (`open` when an omp holds one), and the folders of the newest
 *   ones; `agents` names the agents a phone may start.
 * - `resume` and `new` start a session of its agent in Rex when it runs, else
 *   headless (`runner.ts`); it is `starting` until the agent shares it, or
 *   carries an `error`.
 * - Notices: `done`/`input` from the sessions' states between looks (or from
 *   the agent itself: opencode's events), `agent` from the `notify_phone`
 *   spool. Each is pushed to the phones' tokens through the push relay; while
 *   a token can be pushed to, the agents are asked every 5 s even with no
 *   phone in the room.
 *
 * Everything runs in one queue, so the state changes one step at a time.
 */
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import type { Agent } from "./agents.ts";
import { type Config, loadConfig } from "./config.ts";
import {
	type AgentName,
	type Folder,
	type NewEntry,
	type Notice,
	type NoticeKind,
	type OmpHost,
	type Platform,
	type SessionsFrame,
	type Stopped,
	isList,
	isSid,
	newRequest,
	pushRequest,
	resumeSid,
	sessionsFrame,
	type NewRequest,
} from "./directory.ts";
import { type Link, formatLink, hostOf, onRelay } from "./link.ts";
import * as Notices from "./notices.ts";
import type { Result } from "./omp.ts";
import * as Push from "./push.ts";
import type { Runner, StartRequest } from "./runner.ts";
import * as Sessions from "./sessions.ts";
import type { HostSocket, SocketEvent, SocketFactory } from "./socket.ts";

const POLL_MS = 3000;
const WATCH_MS = 5000;
const MIN_REFRESH_MS = 1000;
const MAX_GUESTS = 32;
const MAX_STOPPED = 25;
const MAX_FOLDERS = 12;
const MAX_NEW = 8;
const START_MS = 60_000;
const PUSH_MS = 5000;
const STALE_MS = 15_000;
const NOTICE_MS = 15 * 60_000;
const MAX_NOTICES = 20;

export type Level = "info" | "warn" | "error";

/** Why the host stopped; `failed` when a service manager should start it again. */
export interface Stop {
	reason: string;
	failed: boolean;
}
export type Log = (level: Level, text: string) => void;

export interface HostDeps {
	/** The agents, omp first: each one installed is listed. */
	agents: Agent[];
	runner: Runner;
	openSocket: SocketFactory;
	log: Log;
	push?: (token: string, platform: Platform, payload: Push.Payload) => Promise<Push.PushResult>;
	sessions?: {
		newest: typeof Sessions.newest;
		known: (sid: string, root: string) => boolean;
	};
	isDir?: (path: string) => boolean;
	now?: () => number;
	monotonic?: () => number;
}

export interface HostOptions {
	/** The pairing; without it the host loads and watches the config file. */
	config?: Config;
	configPath?: string;
	tokensPath: string;
	spool: string;
	pollMs?: number;
	pushMs?: number;
	watchMs?: number;
	startMs?: number;
	platforms?: Platform[];
}

interface Relay {
	host: string;
	url: string;
	socket?: HostSocket;
	down: boolean;
	refused?: string;
}

interface NewState {
	cwd: string;
	agent: string;
	at: number;
	deadline: number | null;
	error: string | null;
}

const NONE_INSTALLED =
	"None of omp, pi and opencode is on the computer's PATH (or set $PORTAL_OMP, $PORTAL_PI or $PORTAL_OPENCODE to it).";

type LinkResult = Result<Link>;

function defaultIsDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

export class Host {
	#deps: Required<Omit<HostDeps, "push" | "sessions" | "isDir" | "now" | "monotonic">> & {
		push: NonNullable<HostDeps["push"]>;
		sessions: NonNullable<HostDeps["sessions"]>;
		isDir: (path: string) => boolean;
		now: () => number;
		monotonic: () => number;
	};
	#opts: HostOptions;
	#queue: Promise<unknown> = Promise.resolve();
	#stopped = false;
	#done: { promise: Promise<Stop>; resolve: (stop: Stop) => void };

	config!: Config;
	relays = new Map<number, Relay>();
	guests = new Set<string>();
	#timer?: ReturnType<typeof setTimeout>;
	#watchTimer?: ReturnType<typeof setTimeout>;
	#pending?: { timer: ReturnType<typeof setTimeout>; to: Set<number> };
	last?: SessionsFrame;
	#refreshed = 0;
	#seen?: string;
	#sent?: number;
	#at = 0;
	#links = new Map<string, LinkResult>();
	/** Why sessions are missing from the list: the agents that couldn't be asked. */
	listError: string | null = null;
	#errors = new Map<AgentName, string>();
	#catalogs = new Map<AgentName, Sessions.Catalog>();
	/** The agents installed at the last look. */
	agents: AgentName[] = [];
	stopped: Stopped[] = [];
	/** Each offered saved session's agent and file. */
	#saved = new Map<string, { agent: AgentName; path: string }>();
	starting = new Map<string, number>();
	failed = new Map<string, string>();
	folders: Folder[] = [];
	#live = new Set<string>();
	news = new Map<string, NewState>();
	platforms: Platform[];
	tokens: Push.Tokens;
	#states: Notices.States = new Map();
	#looked?: number;
	notices: Notice[] = [];
	#noticeN = 0;
	#pushErrors = new Set<string>();

	constructor(deps: HostDeps, opts: HostOptions) {
		this.#deps = {
			...deps,
			push: deps.push ?? Push.send,
			sessions: deps.sessions ?? { newest: Sessions.newest, known: Sessions.known },
			isDir: deps.isDir ?? defaultIsDir,
			now: deps.now ?? Date.now,
			monotonic: deps.monotonic ?? (() => performance.now()),
		};
		this.#opts = opts;
		this.platforms = opts.platforms ?? Push.pushPlatforms();
		this.tokens = Push.loadTokens(opts.tokensPath);
		const { promise, resolve } = Promise.withResolvers<Stop>();
		this.#done = { promise, resolve };
	}

	/**
	 * Connects; resolves with why it stopped for good (every relay refused, the
	 * pairing removed). Throws when there is no usable pairing.
	 */
	start(): Promise<Stop> {
		const config = this.#opts.config ?? this.#load();
		if (typeof config === "string") throw new Error(config);
		this.config = { ...config, fallbacks: config.fallbacks ?? [] };
		this.#connect();
		if (!this.#opts.config) this.#scheduleWatch();
		this.#resumePolling();
		return this.#done.promise;
	}

	#load(): Config | string {
		const loaded = loadConfig(this.#opts.configPath);
		if (loaded.ok) return loaded.value;
		return loaded.error === "missing" ? "there is no pairing yet: run /portal pair first" : loaded.error;
	}

	stop(reason = "stopped", failed = false): void {
		if (this.#stopped) return;
		this.#stopped = true;
		this.#closeAll();
		clearTimeout(this.#timer);
		clearTimeout(this.#watchTimer);
		if (this.#pending) clearTimeout(this.#pending.timer);
		this.#done.resolve({ reason, failed });
	}

	/** Runs `step` after every step before it; a failing step is logged, never fatal. */
	#serial(step: () => unknown | Promise<unknown>): Promise<void> {
		const next = this.#queue.then(async () => {
			if (this.#stopped) return;
			try {
				await step();
			} catch (e) {
				this.#log("error", `Portal host: ${(e as Error).stack ?? e}`);
			}
		});
		this.#queue = next;
		return next;
	}

	/** Resolves once every queued step ran (tests). */
	idle(): Promise<unknown> {
		return this.#queue;
	}

	#log(level: Level, text: string) {
		this.#deps.log(level, text);
	}

	// ── relays ──

	#label(i: number): string {
		const relay = this.relays.get(i)!;
		return i === 0 ? relay.host : `${relay.host} (fallback)`;
	}

	#connect() {
		const urls = [this.config.link.wsUrl, ...this.config.fallbacks.map(f => onRelay(this.config.link, f).wsUrl)];
		urls.forEach((url, i) => {
			this.relays.set(i, { host: hostOf(url), url, down: false });
			this.#log("info", `Portal host: connecting to ${this.#label(i)}`);
			this.#open(i);
		});
	}

	#open(i: number) {
		const relay = this.relays.get(i)!;
		// Checked again when the step runs: a room move queued before it may have replaced the relays.
		const current = () => this.relays.get(i) === relay && relay.socket === socket;
		const socket = this.#deps.openSocket(relay.url, this.config.link.key, event => {
			if (current()) void this.#serial(() => (current() ? this.#onSocket(i, event) : undefined));
		});
		relay.socket = socket;
	}

	#closeAll() {
		for (const relay of this.relays.values()) {
			relay.socket?.close();
			relay.socket = undefined;
		}
	}

	async #onSocket(i: number, event: SocketEvent) {
		const relay = this.relays.get(i)!;
		switch (event.type) {
			case "open":
				this.#log(
					"info",
					relay.down ? `Portal host: ${this.#label(i)} is back` : `Portal host: connected to ${this.#label(i)} as host`,
				);
				relay.down = false;
				this.#dropGuests(i);
				return;
			case "control":
				if (event.msg.t === "peer-left" && typeof event.msg.peer === "number") {
					const had = this.guests.size;
					this.guests.delete(`${i}:${event.msg.peer}`);
					if (had === 1 && this.guests.size === 0) this.#log("info", "Portal host: no phone connected");
				}
				return;
			case "frame":
				return this.#onFrame(i, event.frame, event.peer);
			case "closed":
				if (event.retrying) {
					if (!relay.down) this.#log("warn", `Portal host: ${this.#label(i)}: ${event.reason}, reconnecting`);
					relay.down = true;
					this.#dropGuests(i);
					return;
				}
				// The relay refused the room for good: it is left out. When every relay did, the host stops.
				relay.refused = event.reason;
				relay.socket = undefined;
				this.#dropGuests(i);
				if ([...this.relays.values()].every(r => r.refused !== undefined)) {
					this.#log("error", `Portal host: ${event.reason}`);
					this.stop(event.reason);
				} else {
					this.#log("error", `Portal host: ${this.#label(i)}: ${event.reason}`);
				}
		}
	}

	async #onFrame(i: number, frame: Record<string, unknown>, peer: number) {
		const sid = resumeSid(frame);
		const request = newRequest(frame);
		const push = pushRequest(frame);
		if (!isList(frame) && !sid && !request && !push) return;
		this.#guest(`${i}:${peer}`);
		// Whatever a step throws, polling goes on.
		try {
			if (sid) await this.#resume(sid);
			if (request) await this.#newSession(request);
			if (push) this.#putToken(push.platform, push.token);
			else if (sid || request) await this.#refresh(i);
			else await this.#asked(i);
		} finally {
			this.#schedule();
		}
	}

	// A relay's guests are gone once it dropped or reconnected. With none left, omp is asked only for pushes.
	#dropGuests(i: number) {
		for (const g of this.guests) if (g.startsWith(`${i}:`)) this.guests.delete(g);
		if (this.guests.size === 0) {
			this.#cancel();
			this.#resumePolling();
		}
	}

	// A guest counts once a frame from it opened with the room key. The first drops the slower push-only poll.
	#guest(guest: string) {
		const first = this.guests.size === 0;
		if (first) {
			this.#log("info", "Portal host: a phone connected");
			this.#cancel();
		}
		if (this.guests.size < MAX_GUESTS) this.guests.add(guest);
	}

	// ── the config file ──

	#scheduleWatch() {
		this.#watchTimer = setTimeout(() => void this.#serial(() => this.#watch()), this.#opts.watchMs ?? WATCH_MS);
	}

	#watch() {
		const loaded = loadConfig(this.#opts.configPath);
		if (!loaded.ok) {
			if (loaded.error === "missing") {
				this.#log("error", "Portal host: the pairing was removed (/portal pair makes a new one)");
				this.stop("the pairing was removed");
			} else {
				this.#log("error", `Portal host: ${loaded.error}`);
				this.stop(loaded.error, true);
			}
			return;
		}
		const config = loaded.value;
		const sameRoom = formatLink(config.link) === formatLink(this.config.link) && config.link.wsUrl === this.config.link.wsUrl;
		if (sameRoom && JSON.stringify(config.fallbacks) === JSON.stringify(this.config.fallbacks)) {
			// A new name only: the next poll sees a changed list and sends it.
			this.config = config;
		} else {
			this.#log(
				"info",
				sameRoom
					? "Portal host: the fallback relays changed, reconnecting"
					: "Portal host: the pairing changed, moving to its new room",
			);
			this.#closeAll();
			this.#cancel();
			if (this.#pending) clearTimeout(this.#pending.timer);
			this.#pending = undefined;
			this.config = config;
			this.relays = new Map();
			this.guests = new Set();
			this.last = undefined;
			this.#seen = undefined;
			this.#connect();
			this.#resumePolling();
		}
		this.#scheduleWatch();
	}

	// ── polling ──

	#schedule() {
		if (this.#timer || this.#stopped) return;
		const ms = this.guests.size > 0 ? (this.#opts.pollMs ?? POLL_MS) : (this.#opts.pushMs ?? PUSH_MS);
		this.#timer = setTimeout(() => {
			this.#timer = undefined;
			void this.#serial(() => this.#poll());
		}, ms);
	}

	async #poll() {
		if (this.guests.size === 0 && !this.#pushing()) return;
		// Whatever a look throws, the next one comes.
		try {
			if (this.guests.size > 0) {
				await this.#refresh(undefined);
			} else {
				this.#observe(await this.#listed());
			}
		} finally {
			this.#schedule();
		}
	}

	#cancel() {
		clearTimeout(this.#timer);
		this.#timer = undefined;
	}

	#resumePolling() {
		if (this.#pushing()) this.#schedule();
	}

	#pushing(): boolean {
		return (this.tokens.get(this.config.link.roomId) ?? []).some(t => this.platforms.includes(t.platform));
	}

	// ── publishing ──

	// A phone on relay `i` asked. Within a second of the last look it gets the last list again, without asking omp.
	async #asked(i: number) {
		if (this.last && this.#deps.monotonic() - this.#refreshed < MIN_REFRESH_MS) this.#sendSoon(i);
		else await this.#refresh(i);
	}

	#sendSoon(i: number) {
		if (this.#pending) {
			this.#pending.to.add(i);
			return;
		}
		const wait = this.#sent === undefined ? 0 : MIN_REFRESH_MS - (this.#deps.monotonic() - this.#sent);
		if (wait <= 0) {
			this.#sendLast(new Set([i]));
			return;
		}
		const pending = {
			to: new Set([i]),
			timer: setTimeout(
				() =>
					void this.#serial(() => {
						if (this.#pending === pending && this.last) this.#sendLast(new Set());
					}),
				wait,
			),
		};
		this.#pending = pending;
	}

	// Sends the last list on the relays `to`, and on those a resend was due on.
	#sendLast(to: Set<number>) {
		if (this.#pending) {
			for (const i of this.#pending.to) to.add(i);
			clearTimeout(this.#pending.timer);
			this.#pending = undefined;
		}
		for (const [i, relay] of this.relays) if (to.has(i) && relay.socket && this.last) relay.socket.send(this.last);
		this.#sent = this.#deps.monotonic();
	}

	/**
	 * Publishes the list to the relay `asker` when a phone there asked, and to
	 * every relay with a phone when it changed since the last one sent. The time
	 * signed never goes back while this host runs, even when the clock does.
	 */
	async #refresh(asker: number | undefined) {
		const pairs = await this.#fetch();
		const news = this.#newList();
		const content = JSON.stringify([
			this.config.name,
			pairs.map(([host, link]) => [host, formatLink(link)]),
			this.stopped,
			this.folders,
			news,
			this.listError,
			this.platforms,
			this.notices,
			this.agents,
		]);
		const seen = createHash("sha256").update(content).digest("hex");
		this.#refreshed = this.#deps.monotonic();
		const changed = this.#seen !== undefined && seen !== this.#seen;
		if (asker === undefined && !changed) return;
		const at = Math.max(this.#deps.now(), this.#at + 1);
		const mac = { name: this.config.name, room: this.config.link.roomId, seed: this.config.seed };
		this.last = sessionsFrame(mac, pairs, this.listError, at, {
			stopped: this.stopped,
			folders: this.folders,
			new: news,
			push: this.platforms,
			notices: this.notices,
			agents: this.agents,
		});
		this.#seen = seen;
		this.#at = at;
		const to = new Set<number>();
		if (changed) for (const g of this.guests) to.add(Number(g.split(":")[0]));
		if (asker !== undefined) to.add(asker);
		this.#sendLast(to);
	}

	#installed(): Agent[] {
		return this.#deps.agents.filter(a => a.installed());
	}

	// Every installed agent's shared sessions, each tagged with its agent; undefined when none could be asked.
	async #listed(): Promise<OmpHost[] | undefined> {
		let hosts: OmpHost[] | undefined;
		for (const agent of this.#installed()) {
			const listed = await agent.list();
			if (listed.ok) hosts = [...(hosts ?? []), ...listed.value.map(h => ({ ...h, agent: agent.name }))];
		}
		return hosts;
	}

	#setError(agent: AgentName, error: string | undefined) {
		const before = this.#errors.get(agent);
		if (error === undefined) {
			if (before !== undefined) this.#log("info", `Portal host: ${agent} answers again`);
			this.#errors.delete(agent);
		} else {
			if (error !== before) this.#log("warn", `Portal host: ${error}`);
			this.#errors.set(agent, error);
		}
	}

	async #fetch(): Promise<Array<[OmpHost, Link]>> {
		const agents = this.#installed();
		this.agents = agents.map(a => a.name);
		const links = new Map<string, LinkResult>();
		const pairs: Array<[OmpHost, Link]> = [];
		const answered: Agent[] = [];
		const hosts: OmpHost[] = [];
		for (const agent of agents) {
			const listed = await agent.list();
			if (!listed.ok) {
				this.#setError(agent.name, listed.error);
				continue;
			}
			this.#setError(agent.name, undefined);
			answered.push(agent);
			for (const listedHost of listed.value) {
				const host: OmpHost = { ...listedHost, agent: agent.name };
				hosts.push(host);
				const key = `${agent.name}\u0000${host.instanceId}\u0000${host.generation}`;
				const result = await this.#withLink(agent, host, this.#links.get(key));
				links.set(key, result);
				if (result.ok) pairs.push([host, result.value]);
			}
		}
		for (const name of this.#errors.keys()) if (!agents.some(a => a.name === name)) this.#errors.delete(name);
		this.#links = links;
		const live = new Set(hosts.map(h => h.sessionId).filter((s): s is string => typeof s === "string"));
		this.#live = live;
		this.#settle(live);
		this.#settleNew(live);
		await this.#offer(answered, live);
		this.listError = agents.length === 0 ? NONE_INSTALLED : this.#errors.size > 0 ? [...this.#errors.values()].join("\n") : null;
		this.#observe(answered.length > 0 ? hosts : undefined);
		return pairs;
	}

	// A link is fetched once per room generation; a failed fetch is tried again, logged when it first fails.
	async #withLink(agent: Agent, host: OmpHost, previous: LinkResult | undefined): Promise<LinkResult> {
		if (previous?.ok) return previous;
		const result = await agent.link(host);
		if (!result.ok && previous === undefined) this.#log("warn", `Portal host: left out a session: ${result.error}`);
		return result;
	}

	#agentOf(sid: string): string {
		return this.#saved.get(sid)?.agent ?? this.news.get(sid)?.agent ?? "omp";
	}

	// A start is over once omp shares the session, or failed at its deadline.
	#settle(live: Set<string>) {
		const now = this.#deps.monotonic();
		for (const [sid, deadline] of this.starting) {
			if (live.has(sid)) this.starting.delete(sid);
			else if (now >= deadline) {
				this.starting.delete(sid);
				const agent = this.#agentOf(sid);
				this.#log("warn", `Portal host: ${agent} didn't share ${sid} in time`);
				this.failed.set(
					sid,
					`${agent} didn't share it in time: look at it on the computer (its Rex tab, or ${agent}'s session list).`,
				);
			}
		}
	}

	#settleNew(live: Set<string>) {
		const now = this.#deps.monotonic();
		for (const [sid, e] of this.news) {
			if (live.has(sid)) this.news.delete(sid);
			else if (e.deadline !== null && now >= e.deadline) {
				this.#log("warn", `Portal host: ${e.agent} didn't share the new session ${sid} in time`);
				this.news.set(sid, {
					...e,
					deadline: null,
					error: `${e.agent} didn't share it in time: look at it on the computer (its Rex tab, or ${e.agent}'s session list).`,
				});
			}
		}
	}

	/**
	 * The newest saved sessions of the agents that answered that aren't shared,
	 * and the folders of the newest ones, to the minute. omp and pi saving into
	 * one directory each keep their own files; opencode's server lists its own.
	 */
	async #offer(agents: Agent[], live: Set<string>) {
		const roots = agents.map(a => a.sessionsDir?.());
		const entries: Array<Sessions.Entry & { agent: AgentName; open: boolean }> = [];
		const folders = new Map<string, number>();
		const catalogs = new Map<AgentName, Sessions.Catalog>();
		for (const [i, agent] of agents.entries()) {
			const root = roots[i];
			let found: { entries: Sessions.Entry[]; folders: Sessions.FolderUse[] };
			if (root !== undefined) {
				const shared = roots.indexOf(root) !== roots.lastIndexOf(root);
				const read = this.#deps.sessions.newest(
					MAX_STOPPED,
					MAX_FOLDERS,
					live,
					this.#catalogs.get(agent.name),
					root,
					shared ? agent.name : undefined,
				);
				catalogs.set(agent.name, read.catalog);
				found = read;
			} else if (agent.saved) {
				const saved = await agent.saved(MAX_STOPPED, MAX_FOLDERS, live);
				if (!saved.ok) {
					this.#setError(agent.name, saved.error);
					continue;
				}
				found = saved.value;
			} else {
				continue;
			}
			const held = await agent.lease(found.entries.map(e => e.sid));
			if (!held.ok) {
				this.#setError(agent.name, held.error);
				continue;
			}
			for (const e of found.entries) entries.push({ ...e, agent: agent.name, open: held.value.has(e.sid) });
			for (const f of found.folders) folders.set(f.path, Math.max(folders.get(f.path) ?? 0, f.used));
		}
		this.#catalogs = catalogs;
		const minute = (ms: number) => Math.floor(ms / 60_000) * 60_000;
		const newest = entries
			.sort((a, b) => b.modified - a.modified)
			.filter((e, i, all) => all.findIndex(x => x.sid === e.sid) === i)
			.slice(0, MAX_STOPPED);
		this.#saved = new Map(newest.map(e => [e.sid, { agent: e.agent, path: e.path }]));
		this.stopped = newest.map(e => ({
			sid: e.sid,
			title: e.title,
			cwd: e.cwd,
			modified: minute(e.modified),
			open: e.open,
			starting: this.starting.has(e.sid),
			error: this.failed.get(e.sid) ?? null,
			agent: e.agent,
		}));
		for (const sid of this.failed.keys()) if (!this.#saved.has(sid)) this.failed.delete(sid);
		this.folders = [...folders]
			.sort(([, a], [, b]) => b - a)
			.slice(0, MAX_FOLDERS)
			.map(([path, used]) => ({ path, used: minute(used) }));
	}

	#newList(): NewEntry[] {
		return [...this.news]
			.sort(([, a], [, b]) => a.at - b.at)
			.map(([sid, e]) => ({ sid, cwd: e.cwd, starting: e.deadline !== null, error: e.error, agent: e.agent }));
	}

	// ── starting sessions ──

	/** A headless session the runner started exited: a start it hadn't finished failed. */
	exited(sid: string, code: number): void {
		void this.#serial(() => {
			const sentence = `${this.#agentOf(sid)} stopped (exit ${code}) before it shared the session: look at it on the computer.`;
			if (this.starting.delete(sid)) this.failed.set(sid, sentence);
			const e = this.news.get(sid);
			if (e && e.deadline !== null) this.news.set(sid, { ...e, deadline: null, error: sentence });
		});
	}

	// Starts a session the last list offered, and not open or starting now.
	async #resume(sid: string) {
		const entry = this.stopped.find(e => e.sid === sid);
		if (!entry || entry.open || this.starting.has(sid)) return;
		if (!this.#deps.isDir(entry.cwd)) return this.#fail(sid, `Its folder ${entry.cwd} isn't on the computer any more.`);
		const saved = this.#saved.get(sid);
		const agent = saved?.agent ?? "omp";
		const started = await this.#deps.runner.start({
			agent,
			sid,
			cwd: entry.cwd,
			title: entry.title,
			path: saved?.path,
		} satisfies StartRequest);
		if (!started.ok) return this.#fail(sid, started.error);
		this.#log(
			"info",
			`Portal host: a phone resumed the ${agent} session ${sid} (${started.value === "rex" ? "in Rex" : "headless"})`,
		);
		this.starting.set(sid, this.#deps.monotonic() + (this.#opts.startMs ?? START_MS));
		this.failed.delete(sid);
	}

	#fail(sid: string, sentence: string) {
		this.#log("warn", `Portal host: couldn't resume ${sid}: ${sentence}`);
		this.failed.set(sid, sentence);
	}

	// Starts a new session of an agent this computer has, in an offered folder, under an id no agent knows yet.
	async #newSession(request: NewRequest) {
		const { sid, cwd, text } = request;
		if (this.#known(sid)) return;
		const agent = this.#installed().find(a => a.name === request.agent)?.name;
		if (!agent) return this.#newFailed(request, `The computer can't start ${request.agent} sessions: it isn't installed there.`);
		if (!this.folders.some(f => f.path === cwd))
			return this.#newFailed(request, `${cwd} isn't one of the folders the computer offers.`);
		if (!this.#deps.isDir(cwd)) return this.#newFailed(request, `Its folder ${cwd} isn't on the computer any more.`);
		const started = await this.#deps.runner.start({ agent, sid, cwd, title: text, text });
		if (!started.ok) return this.#newFailed(request, started.error);
		this.#log(
			"info",
			`Portal host: a phone started a new ${agent} session ${sid} (${started.value === "rex" ? "in Rex" : "headless"})`,
		);
		this.#putNew(request, this.#deps.monotonic() + (this.#opts.startMs ?? START_MS), null);
	}

	#known(sid: string): boolean {
		return (
			this.#live.has(sid) ||
			this.news.has(sid) ||
			this.starting.has(sid) ||
			this.stopped.some(e => e.sid === sid) ||
			this.#deps.agents.some(a => a.sessionsDir !== undefined && this.#deps.sessions.known(sid, a.sessionsDir()))
		);
	}

	#newFailed(request: NewRequest, sentence: string) {
		this.#log("warn", `Portal host: couldn't start the new session ${request.sid}: ${sentence}`);
		this.#putNew(request, null, sentence);
	}

	// Keeps the 8 newest.
	#putNew({ sid, cwd, agent }: NewRequest, deadline: number | null, error: string | null) {
		this.news.set(sid, { cwd, agent, at: this.#deps.monotonic(), deadline, error });
		const kept = [...this.news].sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_NEW);
		this.news = new Map(kept);
	}

	// ── notifications ──

	#putToken(platform: Platform, token: string) {
		const room = this.config.link.roomId;
		const known = (this.tokens.get(room) ?? []).some(t => t.token === token);
		this.tokens = Push.addToken(this.tokens, room, platform, token, this.#deps.now());
		if (!known) this.#log("info", `Push: a phone registered for ${platform} notifications`);
		this.#saveTokens();
	}

	#saveTokens() {
		try {
			Push.saveTokens(this.#opts.tokensPath, this.tokens);
		} catch (e) {
			this.#log("warn", `Push: ${(e as Error).message}`);
		}
	}

	// The notices since the last look: the sessions' changes (`hosts`, undefined when no agent could be asked) and the spool.
	#observe(hosts: OmpHost[] | undefined) {
		const now = this.#deps.monotonic();
		const since = this.#deps.now() - NOTICE_MS;
		this.notices = this.notices.filter(n => n.at > since);
		if (hosts) {
			// An agent that tells its own notices isn't compared between looks.
			const own = this.#deps.agents.filter(a => a.notices !== undefined).map(a => a.name);
			const compared = hosts.filter(h => !own.includes(h.agent as AgentName));
			const before = this.#looked !== undefined && now - this.#looked <= STALE_MS ? this.#states : undefined;
			const { events, states } = Notices.transitions(before, compared);
			this.#states = states;
			this.#looked = now;
			for (const [kind, host] of events) {
				this.#notify(kind, host.sessionId, Notices.title(host.sessionName, host.cwd), Notices.body(kind));
			}
		}
		for (const agent of this.#installed()) {
			for (const [kind, host] of agent.notices?.() ?? []) {
				this.#notify(kind, host.sessionId, Notices.title(host.sessionName, host.cwd), Notices.body(kind));
			}
		}
		for (const note of Notices.take(this.#opts.spool, since)) {
			this.#notify("agent", note.sid, this.#noteTitle(note, hosts), note.message);
		}
	}

	// The note's own title, else its session's, else its folder.
	#noteTitle(note: Notices.Spooled, hosts: OmpHost[] | undefined): string {
		if (note.title !== null) return note.title;
		const host = note.sid ? hosts?.find(h => h.sessionId === note.sid) : undefined;
		return host ? Notices.title(host.sessionName, host.cwd) : Notices.title(null, note.cwd);
	}

	#notify(kind: NoticeKind, sid: unknown, title: string, body: string) {
		const at = this.#deps.now();
		const n = ++this.#noticeN;
		const notice: Notice = { id: `${at}-${n}`, sid: isSid(sid) ? sid : null, kind, title, body, at };
		this.#pushNotice(notice);
		this.notices = [...this.notices, notice].slice(-MAX_NOTICES);
	}

	// Sent outside the queue, so a slow push relay never holds up the room.
	#pushNotice(notice: Notice) {
		const room = this.config.link.roomId;
		const targets = (this.tokens.get(room) ?? []).filter(t => this.platforms.includes(t.platform));
		if (targets.length === 0) return;
		const payload: Push.Payload = {
			title: notice.title,
			body: `${notice.body} · ${this.config.name}`,
			data: { machine: room, sid: notice.sid ?? "", kind: notice.kind, notice: notice.id },
		};
		for (const t of targets) {
			void this.#deps.push(t.token, t.platform, payload).then(result => this.#serial(() => this.#pushed(room, t, result)));
		}
	}

	#pushed(room: string, entry: Push.Token, result: Push.PushResult) {
		if (result.ok) return;
		if (Push.isDead(result.error)) {
			this.#log("info", `Push: a phone's ${entry.platform} token is gone, so it was dropped`);
			this.tokens = Push.dropToken(this.tokens, room, entry.token);
			this.#saveTokens();
			return;
		}
		const text = Push.describe(result.error, entry.token);
		if (!this.#pushErrors.has(text)) this.#log("warn", `Push: a ${entry.platform} push failed: ${text}`);
		this.#pushErrors.add(text);
	}
}
