/**
 * A pi or opencode session as an omp Collab host (protocol 3,
 * `@oh-my-pi/pi-wire`), so Portal's guest joins it as it joins an omp
 * session. The room is this
 * host's: a random room id, a 32-byte AES-256-GCM key and a 16-byte write
 * token, on a Collab relay (`socket.ts`); its control link carries both.
 *
 * - A guest's `hello` (protocol 3; the write token, compared in constant
 *   time, makes it writable) gets `welcome`, then the branch in
 *   `snapshot-chunk`s of at most 512 KiB, then the questions pending, all
 *   for it alone.
 * - Every guest gets the entries the session appends (`entry`), the agent's
 *   events (`event`) and the session's state (`state`, debounced).
 * - Writable guests may `prompt`, `abort` and answer questions
 *   (`ui-response`: the first answer wins, `ui-request-end` tells the rest).
 *   Read-only ones get `error` for those. A prompt that names a slash
 *   command (`/name args`) is the session's to run as one (`slashCommand`);
 *   what the session says back about it (`Tell`) goes to that guest alone,
 *   as a `notice` event.
 * - `stop` says `bye` and closes the room.
 *
 * The relay drops a guest more than 256 frames behind, so streaming is
 * throttled: the latest `message_update` (each carries the whole message so
 * far) and each tool's latest `tool_execution_update` go at most every
 * 100 ms, always before any other frame, and not at all while the socket
 * holds more than 4 MiB unsent.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { type Link, formatLink } from "../link.ts";
import { type HostSocket, type SocketEvent, type SocketFactory, openHostSocket } from "../socket.ts";
import { b64, clean, unb64 } from "../text.ts";
import type { Json, PiEntry } from "./api.ts";
import { capEvent, chunks, entries, entry as translate } from "./translate.ts";
import type { Ask, Question } from "./ui.ts";

export const PROTO = 3;
const UPDATE_MS = 100;
const STATE_MS = 250;
const SYNC_MS = 30;
const MAX_UNSENT = 4 * 1024 * 1024;
const MAX_NAME = 64;
const MAX_PROMPT = 1_000_000;

export const DEFAULT_PI_RELAY = "wss://relay.genericjam.com";

/** The relay pi rooms are on: `$PORTAL_PI_RELAY`, else genericjam.com's. */
export function piRelay(): string {
	return process.env.PORTAL_PI_RELAY || DEFAULT_PI_RELAY;
}

/** A notice to the guest that sent a prompt, for it alone. */
export type Tell = (level: "info" | "error", message: string) => void;

/** A prompt that names a slash command: `/name args`, the name without the slash; undefined for any other prompt. */
export function slashCommand(text: string): { name: string; args: string } | undefined {
	const m = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text);
	return m ? { name: m[1], args: m[2] ?? "" } : undefined;
}

/** What the host reads from, and does to, the pi session. */
export interface Session {
	header(): { id: string; timestamp: string; cwd: string };
	branch(): PiEntry[];
	/** The state guests see, but `participants`. */
	state(): Json;
	prompt(text: string, images: Json[] | undefined, followUp: boolean, tell: Tell): void;
	abort(): void;
}

interface Peer {
	name: string;
	readOnly: boolean;
	joined: boolean;
}

interface Pending {
	request: Json;
	answered: (value: string | undefined) => void;
}

export interface CollabOptions {
	relay?: string;
	openSocket?: SocketFactory;
	/** The agent the session runs in, as the guests see it: `pi` unless said. */
	agent?: string;
}

/** A new room on `relay`: its control link. */
export function newRoom(relay: string): Link {
	const roomId = b64(randomBytes(16));
	return {
		wsUrl: `${relay}/r/${roomId}`,
		roomId,
		key: new Uint8Array(randomBytes(32)),
		writeToken: new Uint8Array(randomBytes(16)),
	};
}

function sameToken(given: unknown, token: Uint8Array): boolean {
	if (typeof given !== "string") return false;
	const bytes = unb64(given);
	return bytes !== undefined && bytes.length === token.length && timingSafeEqual(bytes, token);
}

export class CollabHost {
	link: Link;
	/** Bumped each time the room is replaced: the directory host asks for the link again. */
	generation = 1;
	relayConnected = false;
	#session: Session;
	#opts: CollabOptions;
	#socket?: HostSocket;
	#peers = new Map<number, Peer>();
	#sent = new Set<string>();
	#throttled = new Map<string, Json>();
	#updateTimer?: ReturnType<typeof setTimeout>;
	#lastUpdate = 0;
	#stateTimer?: ReturnType<typeof setTimeout>;
	#syncTimer?: ReturnType<typeof setTimeout>;
	#pending = new Map<number, Pending>();
	#reqId = 0;
	#stopped = false;

	constructor(session: Session, opts: CollabOptions = {}) {
		this.#session = session;
		this.#opts = opts;
		this.link = newRoom(opts.relay ?? piRelay());
		// What the session holds now is the snapshot's, not news.
		for (const e of session.branch()) if (typeof e.id === "string") this.#sent.add(e.id);
	}

	/** Opens the room on the relay. */
	start(): void {
		this.#open();
	}

	/** The control link: full access to this session. A secret. */
	controlLink(): string {
		return formatLink(this.link);
	}

	get participants(): number {
		return [...this.#peers.values()].filter(p => p.joined).length;
	}

	get asking(): boolean {
		return this.#pending.size > 0;
	}

	#open() {
		const socket = (this.#opts.openSocket ?? openHostSocket)(this.link.wsUrl, this.link.key, event => {
			if (this.#socket === socket && !this.#stopped) this.#onSocket(event);
		});
		this.#socket = socket;
	}

	#onSocket(event: SocketEvent) {
		switch (event.type) {
			case "open":
				this.relayConnected = true;
				this.#peers.clear();
				return;
			case "control": {
				const peer = event.msg.peer;
				if (typeof peer !== "number") return;
				if (event.msg.t === "peer-joined") this.#peers.set(peer, { name: "guest", readOnly: true, joined: false });
				else if (event.msg.t === "peer-left" && this.#peers.delete(peer)) this.stateSoon();
				return;
			}
			case "frame":
				return this.#onFrame(event.frame, event.peer);
			case "closed":
				this.relayConnected = false;
				this.#peers.clear();
				if (!event.retrying) {
					// The relay refused the room for good: a new one, whose link the directory host fetches again.
					this.link = newRoom(this.#relay());
					this.generation++;
					this.#open();
				}
		}
	}

	#relay(): string {
		return this.link.wsUrl.slice(0, -`/r/${this.link.roomId}`.length);
	}

	#send(frame: Json, peer = 0) {
		this.#socket?.send(frame, peer);
	}

	#error(peer: number, message: string, resync = false) {
		this.#send({ t: "error", message, ...(resync ? { resync: true } : {}) }, peer);
	}

	#onFrame(frame: Json, peer: number) {
		if (frame.t === "hello") return this.#hello(frame, peer);
		const p = this.#peers.get(peer);
		if (!p?.joined) return this.#error(peer, "Say hello first.", true);
		switch (frame.t) {
			case "prompt":
			case "abort":
			case "ui-response":
				if (p.readOnly) return this.#error(peer, "This link is view-only: it can't prompt or answer.");
				return this.#write(frame, peer);
			default:
				return this.#error(
					peer,
					`A ${this.#agent} session doesn't take ${typeof frame.t === "string" ? `"${frame.t.slice(0, 32)}"` : "that"}.`,
				);
		}
	}

	#hello(frame: Json, peer: number) {
		if (frame.proto !== PROTO) {
			return this.#error(
				peer,
				`This ${this.#agent} session speaks Collab protocol ${PROTO}, not ${String(frame.proto).slice(0, 16)}: update Portal.`,
			);
		}
		const name = typeof frame.name === "string" ? clean(frame.name, MAX_NAME) : "";
		const readOnly = !this.link.writeToken || !sameToken(frame.writeToken, this.link.writeToken);
		this.#peers.set(peer, { name: name === "" ? "guest" : name, readOnly, joined: true });
		// Entries appended before the snapshot go now, to the guests already in.
		this.#sync();
		this.#flushThrottled();
		this.#snapshot(peer, readOnly, entries(this.#session.branch()));
		if (!readOnly) for (const { request } of this.#pending.values()) this.#send({ t: "ui-request", request }, peer);
		this.stateSoon();
	}

	#snapshot(peer: number, readOnly: boolean, all: Json[]) {
		this.#send(
			{
				t: "welcome",
				proto: PROTO,
				header: { type: "session", ...this.#session.header() },
				state: this.#state(),
				agents: [],
				entryCount: all.length,
				readOnly,
			},
			peer,
		);
		const parts = chunks(all);
		parts.forEach((part, i) => this.#send({ t: "snapshot-chunk", entries: part, final: i === parts.length - 1 }, peer));
	}

	/**
	 * The session's history changed under the guests (a revert, events missed):
	 * each guest gets a new `welcome` and snapshot, which replace its transcript.
	 */
	resnapshot(): void {
		if (this.#stopped) return;
		clearTimeout(this.#syncTimer);
		this.#syncTimer = undefined;
		this.#flushThrottled();
		const branch = this.#session.branch();
		this.#sent = new Set(branch.map(e => e.id).filter((id): id is string => typeof id === "string"));
		const all = entries(branch);
		for (const [peer, p] of this.#peers) if (p.joined) this.#snapshot(peer, p.readOnly, all);
	}

	get #agent(): string {
		return this.#opts.agent ?? "pi";
	}

	#write(frame: Json, peer: number) {
		switch (frame.t) {
			case "prompt": {
				const text = typeof frame.text === "string" ? frame.text : "";
				if (text.trim() === "" || text.length > MAX_PROMPT) return;
				const images = Array.isArray(frame.images)
					? frame.images.filter(
							(i): i is Json => i?.type === "image" && typeof i.data === "string" && typeof i.mimeType === "string",
						)
					: undefined;
				this.#session.prompt(text, images?.length ? images : undefined, frame.followUp === true, (level, message) => {
					this.#flushThrottled();
					this.#send({ t: "event", event: capEvent({ type: "notice", level, message }) }, peer);
				});
				return;
			}
			case "abort":
				this.#session.abort();
				return;
			case "ui-response": {
				const reqId = frame.reqId;
				if (typeof reqId !== "number") return;
				const pending = this.#pending.get(reqId);
				if (!pending) return;
				this.#pending.delete(reqId);
				this.#send({ t: "ui-request-end", reqId });
				pending.answered(typeof frame.value === "string" ? frame.value : undefined);
			}
		}
	}

	#state(): Json {
		const participants = [
			{ name: this.#agent, role: "host" },
			...[...this.#peers.values()].filter(p => p.joined).map(p => ({ name: p.name, role: "guest", readOnly: p.readOnly })),
		];
		return { ...this.#session.state(), participants };
	}

	/** The session's state changed: every guest gets it within 250 ms. */
	stateSoon(): void {
		if (this.#stateTimer || this.#stopped) return;
		this.#stateTimer = setTimeout(() => {
			this.#stateTimer = undefined;
			this.#flushThrottled();
			this.#send({ t: "state", state: this.#state() });
		}, STATE_MS);
	}

	/** The session may have appended entries: they go to every guest soon. */
	entriesSoon(): void {
		if (this.#syncTimer || this.#stopped) return;
		this.#syncTimer = setTimeout(() => {
			this.#syncTimer = undefined;
			this.#sync();
		}, SYNC_MS);
	}

	// The entries of the branch not sent yet, in order.
	#sync() {
		clearTimeout(this.#syncTimer);
		this.#syncTimer = undefined;
		const fresh: PiEntry[] = [];
		for (const e of this.#session.branch()) {
			if (typeof e.id !== "string" || this.#sent.has(e.id)) continue;
			this.#sent.add(e.id);
			fresh.push(e);
		}
		if (fresh.length === 0) return;
		this.#flushThrottled();
		for (const e of fresh) {
			const t = translate(e);
			if (t) this.#send({ t: "entry", entry: t });
		}
	}

	/**
	 * An agent event, translated (`translate.ts`). Updates are throttled; any
	 * other event first sends the updates held back and the entries appended.
	 */
	event(event: Json): void {
		if (this.#stopped) return;
		const key =
			event.type === "message_update"
				? "message"
				: event.type === "tool_execution_update"
					? `tool:${String(event.toolCallId)}`
					: undefined;
		if (key) {
			this.#throttled.set(key, event);
			this.#scheduleUpdates();
			return;
		}
		if (event.type === "message_start" || event.type === "agent_start" || event.type === "agent_end") this.#sync();
		// A tool's last update is moot once it ended.
		if (event.type === "tool_execution_end") this.#throttled.delete(`tool:${String(event.toolCallId)}`);
		if (event.type === "message_end") this.#throttled.delete("message");
		this.#flushThrottled();
		this.#send({ t: "event", event: capEvent(event) });
	}

	#scheduleUpdates() {
		if (this.#updateTimer) return;
		const wait = Math.max(0, this.#lastUpdate + UPDATE_MS - performance.now());
		this.#updateTimer = setTimeout(() => {
			this.#updateTimer = undefined;
			this.#flushThrottled();
		}, wait);
	}

	#flushThrottled() {
		clearTimeout(this.#updateTimer);
		this.#updateTimer = undefined;
		if (this.#throttled.size === 0) return;
		const held = [...this.#throttled.values()];
		this.#throttled.clear();
		this.#lastUpdate = performance.now();
		// A relay that can't keep up gets the next update, which carries everything so far.
		if ((this.#socket?.buffered() ?? 0) > MAX_UNSENT) return;
		for (const event of held) this.#send({ t: "event", event: capEvent(event) });
	}

	/** Asks the writable guests a question (`ui.ts`). */
	ask: Ask = (question: Question, answered) => {
		const reqId = ++this.#reqId;
		const request = { ...question, reqId };
		this.#pending.set(reqId, { request, answered });
		for (const [peer, p] of this.#peers) if (p.joined && !p.readOnly) this.#send({ t: "ui-request", request }, peer);
		return () => {
			if (!this.#pending.delete(reqId)) return;
			this.#send({ t: "ui-request-end", reqId });
		};
	};

	/** Says `bye` to the guests and closes the room. */
	stop(reason: string): void {
		if (this.#stopped) return;
		this.#sync();
		this.#flushThrottled();
		this.#send({ t: "bye", reason });
		this.#stopped = true;
		clearTimeout(this.#stateTimer);
		clearTimeout(this.#syncTimer);
		clearTimeout(this.#updateTimer);
		this.#pending.clear();
		this.#socket?.close();
		this.#socket = undefined;
	}
}
