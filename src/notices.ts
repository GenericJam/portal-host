/**
 * What the host tells the paired phones about (`Mix.Portal.Notices`): a
 * session's run finished (`done`), a session waits for the user (`input`),
 * or the agent asked to notify (`agent`).
 *
 * `done` and `input` come from `omp collab list`: `busy` going from true to
 * false, `inputRequired` from false to true, between two looks. `agent` comes
 * from the spool directory (`~/.config/portal/notify/`, `$PORTAL_NOTIFY_DIR`
 * overrides it), where `notify_phone` writes one JSON file per call:
 * `{"v": 1, "sid", "cwd", "title", "message", "at"}`.
 */
import { lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { OmpHost } from "./directory.ts";
import { basename, clean } from "./text.ts";

const MAX_FILE = 16_384;
const MAX_TITLE = 200;
const MAX_MESSAGE = 2000;

export interface SessionState {
	busy: boolean;
	input: boolean;
}

export type States = Map<string, SessionState>;

export interface Spooled {
	sid: string | null;
	cwd: string | null;
	title: string | null;
	message: string;
	at: number;
}

export function spoolDir(): string {
	return process.env.PORTAL_NOTIFY_DIR || join(homedir(), ".config", "portal", "notify");
}

function event(before: SessionState, now: SessionState): "done" | "input" | undefined {
	if (!before.input && now.input) return "input";
	if (before.busy && !now.busy && !now.input) return "done";
	return undefined;
}

/**
 * The events between the last look (`before`, undefined for none) and the
 * hosts of `omp collab list` now. A session seen for the first time, or gone,
 * has none. A run that ended while the session waits for the user isn't done.
 */
export function transitions(
	before: States | undefined,
	hosts: OmpHost[],
): { events: Array<["done" | "input", OmpHost]>; states: States } {
	const states: States = new Map();
	for (const host of hosts) {
		if (typeof host.sessionId === "string") {
			states.set(host.sessionId, { busy: host.busy === true, input: host.inputRequired === true });
		}
	}
	const events: Array<["done" | "input", OmpHost]> = [];
	for (const host of hosts) {
		const sid = host.sessionId;
		if (typeof sid !== "string") continue;
		const was = before?.get(sid);
		const kind = was && event(was, states.get(sid)!);
		if (kind) events.push([kind, host]);
	}
	return { events, states };
}

function string(text: unknown, max: number): string | null {
	if (typeof text !== "string") return null;
	const cleaned = clean(text, max);
	return cleaned === "" ? null : cleaned;
}

function takeFile(path: string): Spooled[] {
	let note: Spooled[] = [];
	try {
		const stat = lstatSync(path);
		if (stat.isFile() && stat.size <= MAX_FILE) {
			const n = JSON.parse(readFileSync(path, "utf8"));
			if (typeof n?.message === "string" && Number.isInteger(n.at)) {
				const message = clean(n.message, MAX_MESSAGE);
				if (message !== "") {
					note = [{ sid: string(n.sid, 128), cwd: string(n.cwd, 1024), title: string(n.title, MAX_TITLE), message, at: n.at }];
				}
			}
		}
	} catch {}
	// What can't be removed (a directory named *.json) is left; it is read again next time, harmlessly.
	try {
		rmSync(path, { force: true });
	} catch {}
	return note;
}

/**
 * Reads and deletes every `*.json` file in the spool `dir`: the notes written
 * since `since` (ms), oldest first. A malformed file, one over 16 KiB, or an
 * older one, is deleted unread.
 */
export function take(dir: string, since: number): Spooled[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	return names
		.filter(name => name.endsWith(".json") && !name.startsWith("."))
		.flatMap(name => takeFile(join(dir, name)))
		.filter(note => note.at >= since)
		.sort((a, b) => a.at - b.at);
}

export function body(kind: "done" | "input"): string {
	return kind === "done" ? "finished" : "needs you";
}

/** A session's title for a notification: its name, else its folder, else `omp`. */
export function title(name: unknown, cwd: unknown): string {
	if (typeof name === "string" && name.trim() !== "") return clean(name, MAX_TITLE);
	if (typeof cwd === "string" && basename(cwd) !== "") return clean(basename(cwd), MAX_TITLE);
	return "omp";
}
