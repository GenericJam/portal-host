/**
 * omp Collab links, as Portal reads and writes them (a port of
 * `Portal.Collab.Link`, itself a port of omp's `parseCollabLink`).
 *
 * The key is the base64url room secret: 32 bytes (the AES-256-GCM room key),
 * or 48 (the key and a 16-byte write token) for a link that can prompt.
 * A link is a secret: never log it.
 */
import { b64, unb64 } from "./text.ts";

export const DEFAULT_RELAY = "wss://my.omp.sh";

export interface Link {
	wsUrl: string;
	roomId: string;
	key: Uint8Array;
	writeToken?: Uint8Array;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const ROOM_PATH = /^\/r\/([A-Za-z0-9_-]{10,64})(?:\.([A-Za-z0-9_-]+))?$/;
const BARE = /^([A-Za-z0-9_-]{10,64})[#.]([A-Za-z0-9_-]+)$/;
const LOCAL_HOSTS = ["localhost", "127.0.0.1", "::1", "[::1]"];
const WS_ONLY_LOCAL = "A collab link must be wss:// (plain ws:// only for localhost).";

interface Uri {
	scheme: string;
	userinfo?: string;
	host: string;
	port?: number;
	path: string;
	query?: string;
	fragment?: string;
}

/** A strict-enough RFC 3986 reading of `scheme://[user@]host[:port][path][?query]`, like Elixir's `URI.new/1`. */
function parseUri(text: string): Uri | undefined {
	const m =
		/^([A-Za-z][A-Za-z0-9+.-]*):\/\/(?:([^@/?#]*)@)?(\[[0-9A-Fa-f:.]+\]|[^:/?#[\]@]*)(?::(\d*))?([^?#]*)(?:\?([^#]*))?$/.exec(
			text,
		);
	if (!m) return undefined;
	if (/[\s<>"{}|\\^`]/.test(text)) return undefined;
	const host = m[3].startsWith("[") ? m[3].slice(1, -1) : m[3];
	return {
		scheme: m[1].toLowerCase(),
		userinfo: m[2],
		host,
		port: m[4] ? Number(m[4]) : undefined,
		path: m[5],
		query: m[6],
	};
}

function wsScheme(scheme: string): string | undefined {
	if (scheme === "wss" || scheme === "https") return "wss";
	if (scheme === "ws" || scheme === "http") return "ws";
	return undefined;
}

function origin(uri: Uri): Parsed<string> {
	if (uri.host === "") return { ok: false, error: "That isn't an omp collab link." };
	const ws = wsScheme(uri.scheme);
	if (!ws) return { ok: false, error: "A collab link must be wss:// or https://." };
	if (ws === "ws" && !LOCAL_HOSTS.includes(uri.host)) return { ok: false, error: WS_ONLY_LOCAL };
	const host = uri.host.includes(":") ? `[${uri.host}]` : uri.host;
	const secure = ws === "wss";
	const defaultPort = uri.port === undefined || uri.port === (secure ? 443 : 80);
	return { ok: true, value: `${ws}://${host}${defaultPort ? "" : `:${uri.port}`}` };
}

function secret(origin: string, room: string, key: string | undefined): Parsed<Link> {
	if (!key) return { ok: false, error: "That collab link is missing its key." };
	const bytes = unb64(key);
	if (bytes?.length === 32) return { ok: true, value: { wsUrl: `${origin}/r/${room}`, roomId: room, key: bytes } };
	if (bytes?.length === 48) {
		return {
			ok: true,
			value: { wsUrl: `${origin}/r/${room}`, roomId: room, key: bytes.slice(0, 32), writeToken: bytes.slice(32) },
		};
	}
	return { ok: false, error: "That collab link's key is damaged: copy or scan it again." };
}

function direct(uri: Uri): Parsed<Link> {
	const o = origin(uri);
	if (!o.ok) return o;
	const m = ROOM_PATH.exec(uri.path);
	if (m) return secret(o.value, m[1], m[2] ?? uri.fragment);
	// Non-http(s) deep links may carry a whole collab link in the fragment.
	if (uri.scheme !== "http" && uri.scheme !== "https" && uri.fragment) return parseLink(uri.fragment);
	return { ok: false, error: "That collab link has no /r/<room> part." };
}

/** Parses any omp Collab link. An error explains the refusal in words a person can act on. */
export function parseLink(input: string): Parsed<Link> {
	let text = input.trim().replace(/%23/gi, "#");
	const bare = BARE.exec(text);
	if (bare) text = `${DEFAULT_RELAY}/r/${bare[1]}.${bare[2]}`;
	else if (!text.includes("://")) text = `wss://${text}`;

	// The fragment is split off first: a legacy link keeps a raw `#` in it.
	const hash = text.indexOf("#");
	const base = hash < 0 ? text : text.slice(0, hash);
	const fragment = hash < 0 ? undefined : text.slice(hash + 1);
	const uri = parseUri(base);
	if (!uri) return { ok: false, error: "That isn't an omp collab link." };
	uri.fragment = fragment;

	if ((uri.scheme === "http" || uri.scheme === "https") && fragment) {
		const inner = parseLink(fragment);
		if (inner.ok) return inner;
	}
	return direct(uri);
}

/**
 * Checks a relay URL (`--relay`, `--fallback`, a pairing code's fallback) and
 * returns its origin: `wss://host[:port]`, or `ws://` for localhost only.
 */
export function relayUrl(text: string): Parsed<string> {
	const trimmed = text.trim();
	const shown = JSON.stringify(trimmed.slice(0, 80));
	const uri = parseUri(trimmed);
	if (uri && ["", "/"].includes(uri.path) && uri.query === undefined && uri.userinfo === undefined) {
		const o = origin(uri);
		if (o.ok) return o;
		if (o.error === WS_ONLY_LOCAL) {
			return { ok: false, error: `A relay must be wss:// (plain ws:// only for localhost): ${shown}.` };
		}
	}
	return { ok: false, error: `A relay is wss://host or wss://host:port, not ${shown}.` };
}

/** The origin of the relay a link uses: `wss://host[:port]`, without the room. */
export function linkRelay(link: Link): string {
	const suffix = `/r/${link.roomId}`;
	return link.wsUrl.endsWith(suffix) ? link.wsUrl.slice(0, -suffix.length) : link.wsUrl;
}

/** The same room and key on another relay (an origin from `relayUrl`). */
export function onRelay(link: Link, relayOrigin: string): Link {
	return { ...link, wsUrl: `${relayOrigin}/r/${link.roomId}` };
}

/** A relay origin's or URL's host, for display (`my.omp.sh`). */
export function hostOf(url: string): string {
	return parseUri(url)?.host ?? url;
}

/**
 * The link in omp's compact form: `<room>.<key>` on the default relay,
 * `host[:port]/r/<room>.<key>` on another wss relay, the full URL otherwise.
 */
export function formatLink(link: Link): string {
	const key = link.writeToken ? Buffer.concat([link.key, link.writeToken]) : link.key;
	const s = b64(key);
	const relay = linkRelay(link);
	if (relay === DEFAULT_RELAY) return `${link.roomId}.${s}`;
	if (relay.startsWith("wss://")) return `${relay.slice("wss://".length)}/r/${link.roomId}.${s}`;
	return `${relay}/r/${link.roomId}.${s}`;
}

export function sameLink(a: Link, b: Link): boolean {
	return formatLink(a) === formatLink(b) && a.wsUrl === b.wsUrl;
}
