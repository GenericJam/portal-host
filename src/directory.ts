/**
 * The computer's directory room (`Portal.Collab.Directory`): a sealed room on
 * a Collab relay where this computer publishes its omp sessions to the phones
 * paired with it.
 *
 * Phone → host frames: `list`, `resume` (sid), `new` (sid, cwd, text,
 * agent) and `push` (platform, token). Host → phones: `sessions`, a JSON
 * `body` signed with the computer's Ed25519 key, whose public half is in the
 * pairing code.
 *
 * Each listed session, stopped and new one names its `agent` (`omp` or
 * `pi`), and the listing names the `agents` this computer can start. A phone
 * from before agents ignores both; a `new` without `agent` starts omp.
 */
import { createHash, createPrivateKey, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DEFAULT_RELAY, type Link, type Parsed, formatLink, linkRelay, parseLink, relayUrl } from "./link.ts";
import { b64, decodeQuery, encodeQuery, unb64 } from "./text.ts";

const V = 1;
const MAX_PATH = 1024;
const MAX_TEXT = 16_384;
const MAX_TOKEN = 4096;
export const MAX_FALLBACKS = 3;

export type Platform = "android" | "ios";
export type NoticeKind = "done" | "input" | "agent";
export const PLATFORMS: readonly Platform[] = ["android", "ios"];

/** The coding agents this host serves. */
export type AgentName = "omp" | "pi" | "opencode";

/** A string shaped like an agent's name (`Directory.agent?/1`): what the phone may send. */
export function isAgentName(agent: unknown): agent is string {
	return typeof agent === "string" && /^[a-z][a-z0-9-]{0,15}$/.test(agent);
}

/**
 * A session id: omp's and pi's (UUIDs) and opencode's (`ses_…`): letters,
 * digits, `_` and `-`, never a leading `-` or `_` (it can't read as an
 * option), no `/`, `.` or glob characters (it can't name another file).
 */
export function isSid(sid: unknown): sid is string {
	return typeof sid === "string" && /^[0-9A-Za-z][0-9A-Za-z_-]{7,63}$/.test(sid);
}

// An absolute path, bounded, without control characters: the Mac starts a session in it.
function isPath(path: unknown): path is string {
	return (
		typeof path === "string" &&
		Buffer.byteLength(path) <= MAX_PATH &&
		path.startsWith("/") &&
		path.isWellFormed() &&
		!/\p{Cc}/u.test(path)
	);
}

type Frame = Record<string, unknown>;

export function isList(frame: Frame): boolean {
	return frame.t === "list" && frame.v === V;
}

export function resumeSid(frame: Frame): string | undefined {
	return frame.t === "resume" && frame.v === V && isSid(frame.sid) ? frame.sid : undefined;
}

export interface NewRequest {
	sid: string;
	cwd: string;
	text: string;
	/** The agent to start (absent in the frame: omp); the host still checks it can start it. */
	agent: string;
}

export function newRequest(frame: Frame): NewRequest | undefined {
	const { t, v, sid, cwd, text } = frame;
	const agent = "agent" in frame ? frame.agent : "omp";
	if (t !== "new" || v !== V || !isSid(sid) || !isPath(cwd) || typeof text !== "string") return undefined;
	if (Buffer.byteLength(text) > MAX_TEXT || !text.isWellFormed() || text.includes("\0")) return undefined;
	if (!isAgentName(agent)) return undefined;
	return { sid, cwd, text, agent };
}

export function pushRequest(frame: Frame): { platform: Platform; token: string } | undefined {
	const { t, v, platform, token } = frame;
	if (t !== "push" || v !== V || (platform !== "android" && platform !== "ios") || typeof token !== "string") {
		return undefined;
	}
	const size = Buffer.byteLength(token);
	if (size < 1 || size > MAX_TOKEN || !/^[\x21-\x7e]+$/.test(token)) return undefined;
	return { platform, token };
}

export const listFrame = () => ({ t: "list", v: V });
export const resumeFrame = (sid: string) => ({ t: "resume", v: V, sid });
export const newFrame = (sid: string, cwd: string, text: string, agent: string) => ({ t: "new", v: V, sid, cwd, text, agent });
export const pushFrame = (platform: Platform, token: string) => ({ t: "push", v: V, platform, token });

// ── keys ──

const PKCS8_ED25519 = Buffer.from("302e020100300506032b657004220420", "hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

/** The Ed25519 public key of a 32-byte seed (Erlang's `:eddsa` secret). */
export function publicKeyOf(seed: Uint8Array): Uint8Array {
	const der = createPublicKey(privateKey(seed)).export({ format: "der", type: "spki" });
	return new Uint8Array(der.subarray(der.length - 32));
}

function privateKey(seed: Uint8Array) {
	return createPrivateKey({ key: Buffer.concat([PKCS8_ED25519, seed]), format: "der", type: "pkcs8" });
}

export function signBody(seed: Uint8Array, body: string): string {
	return b64(sign(null, Buffer.from(body), privateKey(seed)));
}

export function verifyBody(publicKey: Uint8Array, body: string, sig: string): boolean {
	const bytes = unb64(sig);
	if (!bytes) return false;
	const key = createPublicKey({ key: Buffer.concat([SPKI_ED25519, publicKey]), format: "der", type: "spki" });
	return verify(null, Buffer.from(body), key, bytes);
}

export function newSeed(): Uint8Array {
	return new Uint8Array(randomBytes(32));
}

/** A new directory room on `relay`: a random room id and key. */
export function newRoom(relay = DEFAULT_RELAY): Link {
	const room = b64(randomBytes(16));
	return { wsUrl: `${relay}/r/${room}`, roomId: room, key: new Uint8Array(randomBytes(32)) };
}

// ── the listing ──

/** An entry of `omp collab list --json` (or pi's registry), with its `agent` when the host knows it. */
export type OmpHost = Record<string, unknown>;

export interface Stopped {
	sid: string;
	title: string | null;
	cwd: string;
	modified: number;
	open: boolean;
	starting: boolean;
	error: string | null;
	agent?: AgentName;
}

export interface Folder {
	path: string;
	used: number;
}

export interface NewEntry {
	sid: string;
	cwd: string;
	starting: boolean;
	error: string | null;
	agent?: string;
}

export interface Notice {
	id: string;
	sid: string | null;
	kind: NoticeKind;
	title: string;
	body: string;
	at: number;
}

export interface Extra {
	stopped?: Stopped[];
	folders?: Folder[];
	new?: NewEntry[];
	push?: Platform[];
	notices?: Notice[];
	/** The agents this computer can start; left out of the body when absent. */
	agents?: AgentName[];
}

export interface Mac {
	name: string;
	room: string;
	seed: Uint8Array;
}

function model(m: unknown): string | null {
	if (m && typeof m === "object") {
		const { provider, id } = m as Record<string, unknown>;
		if (typeof provider === "string" && typeof id === "string") return `${provider}/${id}`;
	}
	return null;
}

// The `agent` key only when there is one, as the Elixir side (`Map.take`).
const withAgent = (agent: unknown) => (agent === undefined ? {} : { agent });

function sessionJson(host: OmpHost, link: Link) {
	return {
		...withAgent(host.agent),
		id: host.instanceId ?? null,
		sid: host.sessionId ?? null,
		title: host.sessionName ?? null,
		cwd: host.cwd ?? null,
		model: model(host.model),
		busy: host.busy === true,
		input: host.inputRequired === true,
		participants: host.participants ?? null,
		started: host.startedAt ?? null,
		link: formatLink(link),
	};
}

/** The signed body of a listing, as `Directory.sessions_frame/5` builds it. */
export function listingBody(
	mac: Mac,
	sessions: Array<[OmpHost, Link]>,
	error: string | null,
	at: number,
	extra: Extra = {},
): string {
	return JSON.stringify({
		name: mac.name,
		room: mac.room,
		at,
		sessions: sessions.map(([host, link]) => sessionJson(host, link)),
		stopped: (extra.stopped ?? []).map(({ sid, title, cwd, modified, open, starting, error, agent }) => ({
			sid,
			title,
			cwd,
			modified,
			open,
			starting,
			error,
			...withAgent(agent),
		})),
		folders: (extra.folders ?? []).map(({ path, used }) => ({ path, used })),
		new: (extra.new ?? []).map(({ sid, cwd, starting, error, agent }) => ({ sid, cwd, starting, error, ...withAgent(agent) })),
		push: extra.push ?? [],
		notices: (extra.notices ?? []).map(({ id, sid, kind, title, body, at }) => ({ id, sid, kind, title, body, at })),
		...(extra.agents === undefined ? {} : { agents: extra.agents }),
		error,
	});
}

export interface SessionsFrame {
	t: "sessions";
	v: 1;
	body: string;
	sig: string;
}

export function sessionsFrame(
	mac: Mac,
	sessions: Array<[OmpHost, Link]>,
	error: string | null,
	at: number,
	extra: Extra = {},
): SessionsFrame {
	const body = listingBody(mac, sessions, error, at, extra);
	return { t: "sessions", v: V, body, sig: signBody(mac.seed, body) };
}

/** The body of a `sessions` frame when `publicKey` signed it for `room`, else undefined. */
export function openListing(frame: Frame, publicKey: Uint8Array, room: string): Record<string, unknown> | undefined {
	if (frame.t !== "sessions" || frame.v !== V || typeof frame.body !== "string" || typeof frame.sig !== "string") {
		return undefined;
	}
	if (!verifyBody(publicKey, frame.body, frame.sig)) return undefined;
	const body = JSON.parse(frame.body);
	return body.room === room && Array.isArray(body.sessions) && Number.isInteger(body.at) ? body : undefined;
}

// ── pairing ──

export interface Pairing {
	link: Link;
	name: string;
	publicKey: Uint8Array;
	fallbacks: string[];
}

/** `portal://mac?l=<room link>&n=<name>&p=<public key>[&f=<relay>]…`: a secret, never logged. */
export function pairLink(link: Link, name: string, publicKey: Uint8Array, fallbacks: string[] = []): string {
	if (link.writeToken || fallbacks.length > MAX_FALLBACKS) throw new Error("not a directory room");
	const pairs: Array<[string, string]> = [
		["l", formatLink(link)],
		["n", name],
		["p", b64(publicKey)],
		...fallbacks.map((f): [string, string] => ["f", f]),
	];
	return `portal://mac?${encodeQuery(pairs)}`;
}

/** Each fallback relay checked, once each, without `main`, at most three. */
export function fallbacks(urls: unknown[], main: string): Parsed<string[]> {
	const origins: string[] = [];
	for (const url of urls) {
		if (typeof url !== "string") return { ok: false, error: "A relay is a wss:// URL." };
		const checked = relayUrl(url);
		if (!checked.ok) return checked;
		if (checked.value !== main && !origins.includes(checked.value)) origins.push(checked.value);
	}
	return origins.length <= MAX_FALLBACKS
		? { ok: true, value: origins }
		: { ok: false, error: `At most ${MAX_FALLBACKS} fallback relays.` };
}

/** Reads a pairing code (the phone's side; here for tests and `/portal pair --check`). */
export function readPairing(text: string): Parsed<Pairing> {
	const m = /^portal:\/\/mac\?(.*)$/s.exec(text.trim());
	if (!m) return { ok: false, error: "That isn't a Portal pairing code." };
	const params = decodeQuery(m[1]);
	const get = (k: string) => params.findLast(([key]) => key === k)?.[1];
	const l = get("l");
	const p = get("p");
	if (l === undefined || p === undefined) return { ok: false, error: "That pairing code is incomplete." };
	const link = parseLink(l);
	const publicKey = unb64(p);
	if (!link.ok || link.value.writeToken || publicKey?.length !== 32) {
		return { ok: false, error: "That pairing code is damaged." };
	}
	const f = fallbacks(
		params.filter(([k]) => k === "f").map(([, v]) => v),
		linkRelay(link.value),
	);
	if (!f.ok) return { ok: false, error: "That pairing code is damaged." };
	return { ok: true, value: { link: link.value, name: get("n") ?? "", publicKey, fallbacks: f.value } };
}

// ── check words ──

let words: string[] | undefined;

function wordList(): string[] {
	words ??= readFileSync(join(import.meta.dirname, "..", "words", "bip39_english.txt"), "utf8")
		.split("\n")
		.filter(w => w !== "");
	if (words.length !== 2048) throw new Error("the word list must hold 2048 words");
	return words;
}

/** Four words (44 bits of sha256(room, 0, key, public key)) both sides show before pairing. */
export function checkWords(link: Link, publicKey: Uint8Array): string[] {
	const hash = createHash("sha256").update(link.roomId).update(Buffer.of(0)).update(link.key).update(publicKey).digest();
	const bits = hash.readBigUInt64BE(0) >> 20n; // the first 44 bits
	const list = wordList();
	return [33n, 22n, 11n, 0n].map(shift => list[Number((bits >> shift) & 0x7ffn)]);
}
