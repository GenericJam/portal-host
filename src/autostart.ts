/**
 * omp's `collab.autoStart`: at `control`, every interactive omp session shares
 * itself through Collab as it starts, so a paired phone can open it without
 * anyone running `/collab`. Portal needs it; setup turns it on and remembers
 * the value it replaced, so `/portal host uninstall` can put that back.
 *
 * The memory lives in `omp-portal.json` next to the pairing:
 * `{"v": 1, "autoStart": {"previous": {"set": bool, "value": string | null}, "optOut": bool}}`.
 * `optOut` is set once the user restored the old value: the extension then
 * leaves the setting alone until the next `/portal pair` or `/portal host install`.
 */
import { readFileSync } from "node:fs";
import { besideConfig, privateDir, writePrivate } from "./config.ts";
import { dirname } from "node:path";
import { ompExecutable, run } from "./proc.ts";

export const KEY = "collab.autoStart";
export const WANTED = "control";

export interface AutoStartStore {
	/** The effective value. */
	get(): Promise<string>;
	/** The value the user's global config sets, undefined when it sets none. */
	globalValue(): Promise<string | undefined>;
	set(value: string): Promise<void>;
	unset(): Promise<void>;
}

interface Memory {
	previous?: { set: boolean; value: string | null };
	optOut?: boolean;
}

export function statePath(): string {
	return besideConfig("omp-portal.json");
}

function readMemory(path: string): Memory {
	try {
		const json = JSON.parse(readFileSync(path, "utf8"));
		return json?.v === 1 && json.autoStart && typeof json.autoStart === "object" ? json.autoStart : {};
	} catch {
		return {};
	}
}

function writeMemory(path: string, memory: Memory): void {
	privateDir(dirname(path));
	writePrivate(path, `${JSON.stringify({ v: 1, autoStart: memory })}\n`);
}

export interface Ensured {
	/** It was off (or `view`) and is `control` now. */
	changed: boolean;
	/** The value now in effect: not `control` when a project config or the environment overrides it. */
	effective: string;
	/** The user restored the old value; nothing was changed. */
	optedOut: boolean;
}

/**
 * Turns `collab.autoStart` on. `setup` (from `/portal pair` or `/portal host
 * install`) also ends an earlier opt-out; the extension's check at load doesn't.
 */
export async function ensureAutoStart(store: AutoStartStore, setup: boolean, path = statePath()): Promise<Ensured> {
	const memory = readMemory(path);
	if (memory.optOut && !setup) return { changed: false, effective: await store.get(), optedOut: true };
	const before = await store.get();
	if (before === WANTED) {
		if (memory.optOut) writeMemory(path, { ...memory, optOut: false });
		return { changed: false, effective: before, optedOut: false };
	}
	const global = await store.globalValue();
	// The user's config already says control, and a project config or the environment overrides it: nothing to change.
	if (global === WANTED) return { changed: false, effective: before, optedOut: false };
	memory.previous ??= { set: global !== undefined, value: global ?? null };
	await store.set(WANTED);
	writeMemory(path, { ...memory, optOut: false });
	return { changed: true, effective: await store.get(), optedOut: false };
}

/** The value `/portal host uninstall` would restore: undefined when Portal never changed it. */
export function rememberedValue(path = statePath()): { set: boolean; value: string | null } | undefined {
	return readMemory(path).previous;
}

/** Puts back the value Portal replaced, and stops the extension from turning it on again. */
export async function restoreAutoStart(store: AutoStartStore, path = statePath()): Promise<string | undefined> {
	const memory = readMemory(path);
	if (!memory.previous) return undefined;
	if (memory.previous.set && memory.previous.value !== null) await store.set(memory.previous.value);
	else await store.unset();
	writeMemory(path, { optOut: true });
	return store.get();
}

/** `omp config` on the command line: the user's global config of the default profile. */
export function cliStore(omp = ompExecutable()): AutoStartStore {
	async function config(args: string[]): Promise<string> {
		if (!omp) throw new Error("omp isn't on the PATH (or set $PORTAL_OMP to it).");
		const ran = await run(omp, ["config", ...args], { merge: true });
		if (ran.code !== 0) throw new Error(`omp config ${args[0]} failed (${ran.code}): ${ran.out.trim()}`);
		return ran.out;
	}
	return {
		async get() {
			return String(JSON.parse(await config(["get", KEY, "--json"])).value);
		},
		async globalValue() {
			const entry = JSON.parse(await config(["list", "--scope", "global", "--json"]))[KEY];
			return entry ? String(entry.value) : undefined;
		},
		async set(value) {
			await config(["set", KEY, value]);
		},
		async unset() {
			await config(["reset", KEY]);
		},
	};
}

/** A settings handle of omp's registry (`lookup("collab.autoStart")`), bound to a session's settings. */
export interface SettingHandle {
	get(scope: unknown): unknown;
	set(scope: unknown, value: unknown): void;
	unset(scope: unknown): void;
	provenance(scope: unknown): string;
}

/** The running omp's own settings: the change applies at once in this omp, and is saved. */
export function registryStore(handle: SettingHandle, scope: unknown): AutoStartStore {
	return {
		async get() {
			return String(handle.get(scope));
		},
		async globalValue() {
			return handle.provenance(scope) === "global" ? String(handle.get(scope)) : undefined;
		},
		async set(value) {
			handle.set(scope, value);
		},
		async unset() {
			handle.unset(scope);
		},
	};
}
