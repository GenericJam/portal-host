/**
 * Push notifications to the paired phones (`Mix.Portal.Push`), through the
 * push relay: `POST {"v": 1, "platform", "token", "title", "body", "data"}`.
 * The relay answers 200 when sent, 410 when the token is gone, 400, 429, 502
 * or 503 otherwise.
 *
 * Unlike the Elixir dev host, this host never pushes with local FCM/APNs
 * credentials: every platform goes through the relay.
 *
 * The phones' tokens are in `push_tokens.json` next to the config, readable by
 * this user only: `{"v": 1, "rooms": {room: [{platform, token, seen}]}}`, at
 * most 10 per room, newest first. A token is a secret: never logged.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { privateDir, writePrivate } from "./config.ts";
import { PLATFORMS, type Platform } from "./directory.ts";
import { dirname } from "node:path";

export const DEFAULT_PUSH_RELAY = "https://genericjam.com/portal/push";
const MAX_TOKENS = 10;
const MAX_TITLE = 200;
const MAX_BODY = 1000;
const MAX_VALUE = 256;
const MAX_REQUEST = 8192;
const DATA_KEYS = ["machine", "sid", "kind", "notice"];
const RELAY_TIMEOUT_MS = 15_000;

export interface Token {
	platform: Platform;
	token: string;
	seen: number;
}

/** Tokens per directory room. */
export type Tokens = Map<string, Token[]>;

export interface Payload {
	title: string;
	body: string;
	data: Record<string, string>;
}

export type PushError =
	| { relay: "off" | "gone" | "rate_limited" | "unavailable" }
	| { relay: "invalid" | "upstream"; why: string }
	| { relay: "status"; status: number }
	| { relay: "unreachable"; why: string };

export type PushResult = { ok: true } | { ok: false; error: PushError };

/** The push relay: `$PORTAL_PUSH_RELAY`, else genericjam.com's; undefined when it is `off`. */
export function pushRelayUrl(): string | undefined {
	const value = process.env.PORTAL_PUSH_RELAY;
	if (value === "off") return undefined;
	return value ? value : DEFAULT_PUSH_RELAY;
}

/** The platforms this computer can push to: both through the relay, none when it is off. */
export function pushPlatforms(): Platform[] {
	return pushRelayUrl() ? [...PLATFORMS] : [];
}

/** The relay URL without a user or password it may carry, for display. */
export function shownRelay(url: string): string {
	try {
		const u = new URL(url);
		u.username = "";
		u.password = "";
		return u.toString();
	} catch {
		return "(not a URL)";
	}
}

/** The Elixir host's credentials directory: this host only says it doesn't use it. */
export function credentialsDir(): string {
	return process.env.PORTAL_PUSH_DIR || join(homedir(), ".config", "portal", "push");
}

export function hasLocalCredentials(dir = credentialsDir()): boolean {
	return existsSync(join(dir, "fcm-service-account.json")) || existsSync(join(dir, "apns.json"));
}

// ── the request ──

/** `text` in at most `max` UTF-8 bytes, cut on a character boundary and ended with `…` when longer. */
export function truncate(text: string, max: number): string {
	const bytes = Buffer.from(text.toWellFormed(), "utf8");
	if (bytes.length <= max) return bytes.toString("utf8");
	let n = max - 3;
	while (n > 0 && (bytes[n] & 0xc0) === 0x80) n--;
	return `${bytes.subarray(0, n).toString("utf8")}…`;
}

/** The relay request, at most 8 KiB: the body is cut further when JSON's escapes make it longer. */
export function relayRequest(token: string, platform: Platform, payload: Payload): string {
	const data: Record<string, string> = {};
	for (const [key, value] of Object.entries(payload.data ?? {})) {
		if (DATA_KEYS.includes(key) && typeof value === "string") data[key] = truncate(value, MAX_VALUE);
	}
	const fields = { v: 1, platform, token, title: truncate(payload.title ?? "", MAX_TITLE), data };
	let body = truncate(payload.body ?? "", MAX_BODY);
	for (;;) {
		const json = JSON.stringify({ ...fields, body });
		const over = Buffer.byteLength(json) - MAX_REQUEST;
		if (over <= 0 || body === "") return json;
		// The body loses its share of the excess: its bytes as the JSON has them.
		const size = Buffer.byteLength(body);
		const escaped = Buffer.byteLength(JSON.stringify(body)) - 2;
		const keep = size - Math.floor((over * size + escaped - 1) / escaped);
		body = keep > 3 ? truncate(body, keep) : "";
	}
}

/** Sends `payload` to the phone with `token` through the relay. Never throws. */
export async function send(token: string, platform: Platform, payload: Payload): Promise<PushResult> {
	const url = pushRelayUrl();
	if (!url) return { ok: false, error: { relay: "off" } };
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: relayRequest(token, platform, payload),
			redirect: "manual",
			signal: AbortSignal.timeout(RELAY_TIMEOUT_MS),
		});
	} catch (e) {
		// A fetch error may quote the URL: without the user and password it may carry.
		const why = ((e as Error).message ?? String(e)).replaceAll(url, shownRelay(url));
		return { ok: false, error: { relay: "unreachable", why } };
	}
	const text = await response.text().catch(() => "");
	let reason: unknown;
	try {
		reason = JSON.parse(text)?.reason;
	} catch {}
	switch (response.status) {
		case 200:
			return { ok: true };
		case 410:
			return { ok: false, error: { relay: "gone" } };
		case 429:
			return { ok: false, error: { relay: "rate_limited" } };
		case 503:
			return { ok: false, error: { relay: "unavailable" } };
	}
	if (response.status === 400 && typeof reason === "string") return { ok: false, error: { relay: "invalid", why: reason } };
	if (response.status === 502 && typeof reason === "string") return { ok: false, error: { relay: "upstream", why: reason } };
	return { ok: false, error: { relay: "status", status: response.status } };
}

/** True when the token is gone for good: the relay's 410. */
export function isDead(error: PushError): boolean {
	return error.relay === "gone";
}

/** A failure for the log, without the token in it. */
export function describe(error: PushError, token: string): string {
	let text: string;
	switch (error.relay) {
		case "off":
			text = "the push relay is off";
			break;
		case "gone":
			text = "the push relay says the token is gone";
			break;
		case "rate_limited":
			text = "the push relay says too many pushes, try later";
			break;
		case "unavailable":
			text = "the push relay can't push to this platform";
			break;
		case "invalid":
			text = `the push relay refused the push: ${error.why}`;
			break;
		case "upstream":
			text = `the push relay's push service failed: ${error.why}`;
			break;
		case "unreachable":
			text = `can't reach the push relay: ${error.why}`;
			break;
		case "status":
			text = `the push relay answered HTTP ${error.status}`;
			break;
	}
	return token === "" ? text : text.replaceAll(token, "<token>");
}

// ── tokens ──

export function tokensPath(configPath: string): string {
	return join(dirname(configPath), "push_tokens.json");
}

/** The stored tokens per room: none when there is no file, or a damaged one. */
export function loadTokens(path: string): Tokens {
	const tokens: Tokens = new Map();
	let json: { v?: unknown; rooms?: unknown };
	try {
		json = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		return tokens;
	}
	if (json?.v !== 1 || !json.rooms || typeof json.rooms !== "object" || Array.isArray(json.rooms)) return tokens;
	for (const [room, entries] of Object.entries(json.rooms as Record<string, unknown>)) {
		if (!Array.isArray(entries)) continue;
		const valid: Token[] = [];
		for (const e of entries) {
			if (e && (e.platform === "android" || e.platform === "ios") && typeof e.token === "string") {
				valid.push({ platform: e.platform, token: e.token, seen: Number.isInteger(e.seen) ? e.seen : 0 });
			}
		}
		tokens.set(room, valid.slice(0, MAX_TOKENS));
	}
	return tokens;
}

/** `token` first in `room`'s tokens, seen at `now`: once, and at most 10 per room. */
export function addToken(tokens: Tokens, room: string, platform: Platform, token: string, now: number): Tokens {
	const rest = (tokens.get(room) ?? []).filter(t => t.token !== token);
	return new Map(tokens).set(room, [{ platform, token, seen: now }, ...rest].slice(0, MAX_TOKENS));
}

export function dropToken(tokens: Tokens, room: string, token: string): Tokens {
	const entries = tokens.get(room);
	if (!entries) return tokens;
	return new Map(tokens).set(
		room,
		entries.filter(t => t.token !== token),
	);
}

/** Writes the tokens readable by this user only. Throws a sentence on failure. */
export function saveTokens(path: string, tokens: Tokens): void {
	const rooms: Record<string, Token[]> = {};
	for (const [room, entries] of tokens) if (entries.length > 0) rooms[room] = entries;
	try {
		privateDir(dirname(path));
		writePrivate(path, `${JSON.stringify({ v: 1, rooms })}\n`);
	} catch (e) {
		throw new Error(`Can't write ${path}: ${(e as Error).message}.`);
	}
}
