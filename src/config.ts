/**
 * The pairing, in the Elixir host's file: `~/.config/portal/mac_host.json`
 * (`$PORTAL_HOST_CONFIG` overrides it), readable by this user only:
 * `{"v": 2, "link", "name", "secret", "fallbacks"}`. A file from before
 * fallbacks (`"v": 1`) has none. It holds the room key: whoever reads it can
 * open every shared session on this computer.
 */
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeSync,
	closeSync,
} from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fallbacks as checkFallbacks, newRoom, newSeed, publicKeyOf } from "./directory.ts";
import { DEFAULT_RELAY, type Link, formatLink, linkRelay, parseLink, relayUrl } from "./link.ts";
import { b64, unb64 } from "./text.ts";

const V = 2;

export interface Config {
	link: Link;
	name: string;
	publicKey: Uint8Array;
	seed: Uint8Array;
	fallbacks: string[];
}

export type Loaded = { ok: true; value: Config } | { ok: false; error: "missing" | string };

export const defaultDir = () => join(homedir(), ".config", "portal");

/** The config file: `$PORTAL_HOST_CONFIG`, or `~/.config/portal/mac_host.json`. */
export function configPath(): string {
	return process.env.PORTAL_HOST_CONFIG || join(defaultDir(), "mac_host.json");
}

/** A file next to the config (`push_tokens.json`, the overlay, the host's pid file). */
export function besideConfig(name: string, path = configPath()): string {
	return join(dirname(path), name);
}

export function loadConfig(path = configPath()): Loaded {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ok: false, error: "missing" };
		return { ok: false, error: `Can't read ${path}: ${(e as Error).message}.` };
	}
	const damaged = { ok: false, error: `${path} is damaged. Run /portal pair --new to make a new one.` } as const;
	let json: Record<string, unknown>;
	try {
		json = JSON.parse(text);
	} catch {
		return damaged;
	}
	const { v, link: l, name, secret } = json ?? {};
	if ((v !== 1 && v !== V) || typeof l !== "string" || typeof name !== "string" || typeof secret !== "string") {
		return damaged;
	}
	const link = parseLink(l);
	const seed = unb64(secret);
	if (!link.ok || link.value.writeToken || seed?.length !== 32) return damaged;
	let fb: string[] = [];
	if (v === V) {
		if (!Array.isArray(json.fallbacks)) return damaged;
		const checked = checkFallbacks(json.fallbacks, linkRelay(link.value));
		if (!checked.ok) return damaged;
		fb = checked.value;
	}
	return { ok: true, value: { link: link.value, name, seed, publicKey: publicKeyOf(seed), fallbacks: fb } };
}

export interface EnsureOptions {
	/** A new room and signing key: phones paired before must pair again. */
	new?: boolean;
	name?: string;
	/** The relay URL; another one than the config's means a new room. */
	relay?: string;
	/** The fallback relays (`[]` for none); they hold the same room. */
	fallbacks?: string[];
}

function env(name: string): string | undefined {
	const value = process.env[name]?.trim();
	return value ? value : undefined;
}

function same(a: Config, b: Config): boolean {
	return (
		formatLink(a.link) === formatLink(b.link) &&
		a.link.wsUrl === b.link.wsUrl &&
		a.name === b.name &&
		b64(a.seed) === b64(b.seed) &&
		JSON.stringify(a.fallbacks) === JSON.stringify(b.fallbacks)
	);
}

/**
 * Makes sure there is a pairing, and returns it, as `mix portal.pair` does:
 * the relay is `relay`, else `$PORTAL_RELAY`, else the config's, else omp's;
 * the fallbacks `fallbacks`, else `$PORTAL_RELAY_FALLBACK`, else the config's.
 */
export function ensureConfig(opts: EnsureOptions = {}, path = configPath()): Loaded {
	const relayText = opts.relay ?? env("PORTAL_RELAY");
	let relay: string | undefined;
	if (relayText !== undefined) {
		const checked = relayUrl(relayText);
		if (!checked.ok) return checked;
		relay = checked.value;
	}
	const wanted =
		opts.fallbacks ??
		env("PORTAL_RELAY_FALLBACK")
			?.split(",")
			.map(s => s.trim())
			.filter(s => s !== "");

	const loaded = loadConfig(path);
	if (!loaded.ok && loaded.error !== "missing" && !opts.new) return loaded;

	let config: Config;
	if (loaded.ok) {
		config = { ...loaded.value };
		const current = linkRelay(config.link);
		if (opts.new) {
			const seed = newSeed();
			config = { ...config, link: newRoom(relay ?? current), seed, publicKey: publicKeyOf(seed) };
		} else if (relay !== undefined && relay !== current) {
			config = { ...config, link: newRoom(relay) };
		}
	} else {
		const seed = newSeed();
		config = { link: newRoom(relay ?? DEFAULT_RELAY), name: defaultName(), seed, publicKey: publicKeyOf(seed), fallbacks: [] };
	}

	const fb = checkFallbacks(wanted ?? config.fallbacks, linkRelay(config.link));
	if (!fb.ok) return fb;
	config.fallbacks = fb.value;
	const name = opts.name?.trim();
	if (name) config.name = name;

	if (loaded.ok && same(loaded.value, config)) return loaded;
	return writeConfig(config, path);
}

/** Writes a private file atomically: made 0600 before the secret is in it, then moved over the old one. */
export function writePrivate(path: string, text: string): void {
	const tmp = `${path}.tmp`;
	rmSync(tmp, { force: true });
	const fd = openSync(tmp, "wx", 0o600);
	try {
		chmodSync(tmp, 0o600);
		writeSync(fd, text);
	} finally {
		closeSync(fd);
	}
	renameSync(tmp, path);
}

/** The file's text, as `Mix.Portal.Host` writes it. */
export function configText(config: Config): string {
	const json = JSON.stringify({
		v: V,
		link: formatLink(config.link),
		name: config.name,
		secret: b64(config.seed),
		fallbacks: config.fallbacks,
	});
	return `${json}\n`;
}

function writeConfig(config: Config, path: string): Loaded {
	try {
		privateDir(dirname(path));
		writePrivate(path, configText(config));
		return { ok: true, value: config };
	} catch (e) {
		rmSync(`${path}.tmp`, { force: true });
		return { ok: false, error: `Can't write ${path}: ${(e as Error).message}.` };
	}
}

// Only a directory it makes, or the default one, is made private: a config
// in a shared directory (a test's /tmp) leaves it alone.
export function privateDir(dir: string): void {
	if (!existsSync(dir)) {
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		chmodSync(dir, 0o700);
	} else if (dir === defaultDir() && statSync(dir).isDirectory()) {
		chmodSync(dir, 0o700);
	}
}

/** This computer's name: its macOS computer name, else its host name. */
export function defaultName(): string {
	if (process.platform === "darwin") {
		const out = spawnSync("scutil", ["--get", "ComputerName"], { encoding: "utf8" });
		if (out.status === 0 && out.stdout.trim() !== "") return out.stdout.trim();
	}
	return hostname();
}
