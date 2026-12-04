/**
 * The shared test vectors: `test/fixtures/vectors.json` is made by the Elixir
 * code in the portal repo (`test/fixtures/omp_plugin/generate.exs`). Every
 * byte the phones read or send must come out the same here.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configText, loadConfig } from "../src/config.ts";
import {
	checkWords,
	isList,
	isSid,
	listingBody,
	newRequest,
	openListing,
	pairLink,
	publicKeyOf,
	pushRequest,
	readPairing,
	resumeSid,
	signBody,
	verifyBody,
	listFrame,
	resumeFrame,
	newFrame,
	pushFrame,
	type Extra,
	type NewRequest,
	type OmpHost,
	type Platform,
	fallbacks,
} from "../src/directory.ts";
import { type Link, formatLink, linkRelay, parseLink, relayUrl } from "../src/link.ts";
import { clean } from "../src/text.ts";
import { type SessionState, body as noticeBody, title as noticeTitle, transitions } from "../src/notices.ts";
import { type Payload, type Token, loadTokens, relayRequest, truncate } from "../src/push.ts";
import { b64, unb64 } from "../src/text.ts";
import { decode, open, seal } from "../src/wire.ts";

type Json = Record<string, unknown>;
interface LinkJson {
	ws_url: string;
	room_id: string;
	key: string;
	write_token: string | null;
	format: string;
}
type Outcome<T> = { input: string; ok: T } | { input: string; error: string };
interface Frame extends Json {
	t: string;
	body: string;
	sig: string;
}
/** The shape of vectors.json (made by the portal repo's generate.exs). */
interface Vectors {
	keys: { seed: string; public: string };
	links: Array<Outcome<LinkJson>>;
	relay_urls: Array<Outcome<string>>;
	pairings: Array<{
		link: string;
		name: string;
		public: string;
		fallbacks: string[];
		code: string;
		check_words: string[];
		decoded: { link: LinkJson; name: string; public: string; fallbacks: string[] };
	}>;
	check_words: Array<{ room: string; key: string; public: string; words: string[] }>;
	seal: { key: string; iv: string; plaintext: string; sealed: string };
	envelopes: Array<{ key: string; peer: number; frame: Json; bytes: string }>;
	listings: {
		mac: { name: string; room: string };
		hosts: OmpHost[];
		links: string[];
		extra: Extra;
		cases: Array<{ name: string; frame: Frame; parsed: Json }>;
	};
	requests: {
		frames: Record<"list" | "resume" | "new" | "new_pi" | "push_android" | "push_ios", Json>;
		checks: Array<{
			frame: Json;
			list: boolean;
			resume: string | null;
			new: NewRequest | null;
			push: { platform: Platform; token: string } | null;
		}>;
		sids: Array<{ sid: string; ok: boolean }>;
	};
	config: Array<{ text: string; link: LinkJson; name: string; public: string; fallbacks: string[] }>;
	tokens: { text: string; loaded: Record<string, Token[]> };
	truncate: Array<{ text: string; max: number; out: string }>;
	relay_requests: Array<{ platform: Platform; token: string; payload: Payload; request: Json }>;
	notices: {
		transitions: {
			before: Record<string, SessionState>;
			hosts: OmpHost[];
			events: string[][];
			states: Record<string, SessionState>;
		};
		clean: Array<{ text: string; max: number; out: string }>;
		titles: Array<{ name: string | null; cwd: string | null; out: string }>;
		bodies: { done: string; input: string };
	};
}

// A fixture this project checks in: its shape is the interface above.
const V = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "vectors.json"), "utf8")) as Vectors;
const bytes = (s: string) => unb64(s)!;

function linkJson(l: Link) {
	return {
		ws_url: l.wsUrl,
		room_id: l.roomId,
		key: b64(l.key),
		write_token: l.writeToken ? b64(l.writeToken) : null,
		format: formatLink(l),
	};
}

describe("links", () => {
	test.each(V.links.map(c => [c.input, c] as const))("%s", (_input, c) => {
		const parsed = parseLink(c.input);
		if ("ok" in c) {
			expect(parsed.ok).toBe(true);
			if (parsed.ok) expect(linkJson(parsed.value)).toEqual(c.ok);
		} else {
			expect(parsed).toEqual({ ok: false, error: c.error });
		}
	});

	test.each(V.relay_urls.map(c => [c.input, c] as const))("relay %s", (_input, c) => {
		expect(relayUrl(c.input)).toEqual("ok" in c ? { ok: true, value: c.ok } : { ok: false, error: c.error });
	});
});

describe("keys and pairing", () => {
	test("the public key of the signing seed", () => {
		expect(b64(publicKeyOf(bytes(V.keys.seed)))).toBe(V.keys.public);
	});

	test.each(V.pairings.map(c => [c.name, c] as const))("pairing code for %s", (_name, c) => {
		const link = parseLink(c.link);
		if (!link.ok) throw new Error(link.error);
		const f = fallbacks(c.fallbacks, linkRelay(link.value));
		if (!f.ok) throw new Error(f.error);
		expect(pairLink(link.value, c.name, bytes(c.public), f.value)).toBe(c.code);
		expect(checkWords(link.value, bytes(c.public))).toEqual(c.check_words);

		const read = readPairing(c.code);
		if (!read.ok) throw new Error(read.error);
		expect(linkJson(read.value.link)).toEqual(c.decoded.link);
		expect(read.value.name).toBe(c.decoded.name);
		expect(b64(read.value.publicKey)).toBe(c.decoded.public);
		expect(read.value.fallbacks).toEqual(c.decoded.fallbacks);
	});

	test.each(V.check_words.map(c => [c.room, c] as const))("check words for %s", (_room, c) => {
		const link = { wsUrl: `wss://my.omp.sh/r/${c.room}`, roomId: c.room, key: bytes(c.key) };
		expect(checkWords(link, bytes(c.public))).toEqual(c.words);
	});
});

describe("sealing", () => {
	test("AES-256-GCM with a given IV is the Elixir host's", () => {
		const s = V.seal;
		expect(b64(seal(bytes(s.key), s.plaintext, bytes(s.iv)))).toBe(s.sealed);
		expect(open(bytes(s.key), bytes(s.sealed))?.toString()).toBe(s.plaintext);
		const wrong = new Uint8Array(32);
		expect(open(wrong, bytes(s.sealed))).toBeUndefined();
	});

	test.each(V.envelopes.map(e => [e.peer, e] as const))("an envelope to peer %d opens", (_peer, e) => {
		expect(decode(bytes(e.bytes), bytes(e.key))).toEqual({ peer: e.peer, frame: e.frame });
	});
});

describe("listings", () => {
	const L = V.listings;
	const seed = bytes(V.keys.seed);
	const publicKey = bytes(V.keys.public);
	const links = L.links.map((t: string) => {
		const l = parseLink(t);
		if (!l.ok) throw new Error(l.error);
		return l.value;
	});
	const mac = { name: L.mac.name, room: L.mac.room, seed };
	const inputs: Record<string, [Array<[OmpHost, Link]>, string | null, Extra]> = {
		full: [L.hosts.map((h, i): [OmpHost, Link] => [h, links[i]]), null, L.extra],
		empty: [[], null, {}],
		error: [[], "omp isn't on the PATH.", {}],
	};

	test.each(L.cases.map(c => [c.name, c] as const))("%s: the same body, the same signature", (name, c) => {
		const [sessions, error, extra] = inputs[name];
		const at = JSON.parse(c.frame.body).at;
		const body = listingBody(mac, sessions, error, at, extra);
		expect(JSON.parse(body)).toEqual(JSON.parse(c.frame.body));
		// Ed25519 is deterministic: the Elixir host's signature over its body.
		expect(signBody(seed, c.frame.body)).toBe(c.frame.sig);
		expect(verifyBody(publicKey, body, signBody(seed, body))).toBe(true);
		expect(openListing(c.frame, publicKey, L.mac.room)).toEqual(JSON.parse(c.frame.body));
		expect(openListing(c.frame, publicKey, "another-room-123")).toBeUndefined();
		expect(openListing({ ...c.frame, body: c.frame.body.replace("Studio", "Evil") }, publicKey, L.mac.room)).toBeUndefined();
	});
});

describe("requests", () => {
	const R = V.requests;
	test("the phone's frames", () => {
		const f = R.frames;
		const sid = String(f.resume.sid);
		expect<Json>(listFrame()).toEqual(f.list);
		expect<Json>(resumeFrame(sid)).toEqual(f.resume);
		expect<Json>(newFrame(sid, String(f.new.cwd), String(f.new.text), String(f.new.agent))).toEqual(f.new);
		expect<Json>(newFrame(sid, String(f.new_pi.cwd), String(f.new_pi.text), "pi")).toEqual(f.new_pi);
		expect<Json>(pushFrame("android", String(f.push_android.token))).toEqual(f.push_android);
		expect<Json>(pushFrame("ios", String(f.push_ios.token))).toEqual(f.push_ios);
	});

	test.each(R.checks.map((c, i) => [i, c] as const))("check %d", (_i, c) => {
		expect(isList(c.frame)).toBe(c.list);
		expect(resumeSid(c.frame) ?? null).toEqual(c.resume);
		expect(newRequest(c.frame) ?? null).toEqual(c.new);
		expect(pushRequest(c.frame) ?? null).toEqual(c.push);
	});

	test("session ids", () => {
		for (const c of R.sids) expect([c.sid, isSid(c.sid)]).toEqual([c.sid, c.ok]);
	});
});

describe("files", () => {
	test.each(V.config.map(c => [c.name, c] as const))("mac_host.json of %s", (_name, c) => {
		const dir = mkdtempSync(join(tmpdir(), "omp-portal-"));
		try {
			const path = join(dir, "mac_host.json");
			writeFileSync(path, c.text);
			const loaded = loadConfig(path);
			if (!loaded.ok) throw new Error(String(loaded.error));
			expect(linkJson(loaded.value.link)).toEqual(c.link);
			expect(loaded.value.name).toBe(c.name);
			expect(b64(loaded.value.publicKey)).toBe(c.public);
			expect(loaded.value.fallbacks).toEqual(c.fallbacks);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});

	test("push_tokens.json", () => {
		const dir = mkdtempSync(join(tmpdir(), "omp-portal-"));
		try {
			const path = join(dir, "push_tokens.json");
			writeFileSync(path, V.tokens.text);
			const loaded = loadTokens(path);
			expect(Object.fromEntries(loaded)).toEqual(V.tokens.loaded);
		} finally {
			rmSync(dir, { recursive: true });
		}
	});
});

describe("push", () => {
	test.each(V.truncate.map(c => [c.text, c.max, c] as const))("truncate %s to %d bytes", (_t, _m, c) => {
		expect(truncate(c.text, c.max)).toBe(c.out);
	});

	test.each(V.relay_requests.map((c, i) => [i, c] as const))("relay request %d", (_i, c) => {
		const text = relayRequest(c.token, c.platform, c.payload);
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
		expect(JSON.parse(text)).toEqual(c.request);
	});
});

describe("notices", () => {
	const N = V.notices;
	test("transitions", () => {
		const T = N.transitions;
		const before = new Map(Object.entries(T.before));
		const { events, states } = transitions(before, T.hosts);
		expect(events.map(([kind, host]) => [kind, host.sessionId])).toEqual(T.events);
		expect(Object.fromEntries(states)).toEqual(T.states);
	});

	test("clean, titles and bodies", () => {
		for (const c of N.clean) expect(clean(c.text, c.max)).toBe(c.out);
		for (const c of N.titles) expect(noticeTitle(c.name, c.cwd)).toBe(c.out);
		expect(noticeBody("done")).toBe(N.bodies.done);
		expect(noticeBody("input")).toBe(N.bodies.input);
	});
});

describe("ts_vectors.json (what the Elixir side checks) is still what this code makes", () => {
	const T = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "ts_vectors.json"), "utf8")) as {
		pairing: { code: string; link: string; name: string; public: string; fallbacks: string[]; check_words: string[] };
		envelopes: Array<{ key: string; peer: number; frame: Json; bytes: string }>;
		listing: { frame: Frame; parsed: Json };
		config: { text: string };
	};

	test("the pairing code and its check words", () => {
		const link = parseLink(T.pairing.link);
		if (!link.ok) throw new Error(link.error);
		expect(pairLink(link.value, T.pairing.name, bytes(T.pairing.public), T.pairing.fallbacks)).toBe(T.pairing.code);
		expect(checkWords(link.value, bytes(T.pairing.public))).toEqual(T.pairing.check_words);
	});

	test("the envelopes and the signed listing open", () => {
		for (const e of T.envelopes) expect(decode(bytes(e.bytes), bytes(e.key))).toEqual({ peer: e.peer, frame: e.frame });
		expect(openListing(T.listing.frame, bytes(V.keys.public), V.listings.mac.room)).toEqual(JSON.parse(T.listing.frame.body));
	});

	test("the config file", () => {
		const loaded = loadConfig(join(import.meta.dir, "fixtures", "missing.json"));
		expect(loaded).toEqual({ ok: false, error: "missing" });
		const c = V.config[0];
		const link = parseLink(c.link.format);
		if (!link.ok) throw new Error(link.error);
		const seed = bytes(V.keys.seed);
		const text = configText({ link: link.value, name: c.name, seed, publicKey: publicKeyOf(seed), fallbacks: c.fallbacks });
		expect(text).toBe(T.config.text);
	});
});
