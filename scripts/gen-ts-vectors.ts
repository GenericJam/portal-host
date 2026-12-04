/**
 * Writes test/fixtures/ts_vectors.json: what this plugin makes, for the Elixir
 * side to read (`Portal.OmpPluginVectorsTest` in the portal repo, which keeps a
 * copy at test/fixtures/omp_plugin/ts_vectors.json). Built from the inputs of
 * the Elixir vectors (test/fixtures/vectors.json), so the Elixir side can
 * expect its own parse of them.
 *
 *     BUN_BE_BUN=1 omp scripts/gen-ts-vectors.ts
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { configText } from "../src/config.ts";
import { checkWords, fallbacks, newRoom, newSeed, pairLink, publicKeyOf, sessionsFrame } from "../src/directory.ts";
import { type Link, formatLink, linkRelay, parseLink } from "../src/link.ts";
import { spoolNote } from "../src/notify.ts";
import { addToken, type Tokens } from "../src/push.ts";
import { b64, unb64 } from "../src/text.ts";
import { encode } from "../src/wire.ts";

const fixtures = join(import.meta.dir, "..", "test", "fixtures");
const V = JSON.parse(readFileSync(join(fixtures, "vectors.json"), "utf8"));

function link(text: string): Link {
	const parsed = parseLink(text);
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.value;
}

const seed = unb64(V.keys.seed)!;
const roomKey = unb64(V.seal.key)!;

// A pairing code for a fresh room and key, with every fallback the code may hold.
const room = newRoom("wss://relay.example.com:8443");
const roomSeed = newSeed();
const roomPublic = publicKeyOf(roomSeed);
const fb = fallbacks(["wss://a.example", "ws://localhost:4000", "wss://c.example:444"], linkRelay(room));
if (!fb.ok) throw new Error(fb.error);
const name = "Kevin's Mac ✓ & = + /";
const pairing = {
	code: pairLink(room, name, roomPublic, fb.value),
	link: formatLink(room),
	name,
	public: b64(roomPublic),
	fallbacks: fb.value,
	check_words: checkWords(room, roomPublic),
};

// Envelopes sealed here (random IVs), to the phone and as a phone would send.
const envelopes = [
	{ peer: 0, frame: { t: "list", v: 1 } },
	{ peer: 3, frame: { t: "resume", v: 1, sid: "0b6f5d1e-1111-4222-8333-444455556666" } },
].map(e => ({ ...e, key: V.seal.key, bytes: b64(encode(e.frame, roomKey, e.peer)) }));

// The Elixir vectors' full listing, signed here: the phone must read it as it reads the Elixir host's.
const L = V.listings;
const full = L.cases.find((c: { name: string }) => c.name === "full");
const listing = {
	frame: sessionsFrame(
		{ name: L.mac.name, room: L.mac.room, seed },
		L.hosts.map((h: Record<string, unknown>, i: number) => [h, link(L.links[i])]),
		null,
		JSON.parse(full.frame.body).at,
		L.extra,
	),
	parsed: full.parsed,
};

// mac_host.json and push_tokens.json as this host writes them.
const config = {
	text: configText({
		link: link(V.config[0].link.format),
		name: "Studio",
		seed,
		publicKey: publicKeyOf(seed),
		fallbacks: ["wss://fallback.example.com"],
	}),
	expected: V.config[0],
};
let tokens: Tokens = new Map();
tokens = addToken(tokens, L.mac.room, "android", "fcm-fake-1", 1000);
tokens = addToken(tokens, L.mac.room, "ios", "apns-fake-2", 2000);
tokens = addToken(tokens, "Other_Room-0123", "ios", "apns-fake-3", 3000);
const rooms: Record<string, unknown> = {};
for (const [r, entries] of tokens) rooms[r] = entries;
const tokenFile = { text: `${JSON.stringify({ v: 1, rooms })}\n`, expected: V.tokens.loaded };

// A notify_phone spool note.
const note = spoolNote(
	{ message: "  Tests pass.\nReady to ship.  ", title: "CI \u202e run" },
	{ sid: "01a18de2-53c8-72f6-ab5a-bc6ec2b558cb", cwd: "/Users/me/code/relay" },
	1_796_000_000_000,
);
const spool = {
	text: JSON.stringify(note),
	expected: {
		sid: "01a18de2-53c8-72f6-ab5a-bc6ec2b558cb",
		cwd: "/Users/me/code/relay",
		title: "CI  run",
		message: "Tests pass.\nReady to ship.",
		at: 1_796_000_000_000,
	},
};

const out = { pairing, envelopes, listing, config, tokens: tokenFile, spool };
writeFileSync(join(fixtures, "ts_vectors.json"), `${JSON.stringify(out, null, 2)}\n`);
console.log("Wrote test/fixtures/ts_vectors.json");
