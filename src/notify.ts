/**
 * `notify_phone`: the agent notifies the user's phone. Each call writes one
 * JSON note into the spool directory; the host reads and deletes it, then
 * pushes it to the paired phones (`notices.ts`). Without a running host a
 * note would never go out, so the call says so instead of spooling it.
 */
import { randomUUID } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runningHost } from "./instance.ts";
import { spoolDir } from "./notices.ts";
import { clip } from "./text.ts";

const MAX_TITLE = 200;
const MAX_MESSAGE = 2000;

export const DESCRIPTION = [
	"Send a short notification to the user's phone (Portal), through the Portal host on this computer.",
	"Use it when the user asked to be pinged or notified, when a long task finished and the user may be away,",
	"or when you need the user's answer or approval and they may not be at the computer.",
	"Don't use it for routine progress. Write one or two plain sentences: what finished, or what you need.",
].join(" ");

export const NOT_RUNNING =
	"Not sent: Portal's host isn't running on this computer, so nothing would reach the phone. " +
	"Tell the user; they can start it with /portal host start (or /portal host install to run it at every login).";

export interface NotifyInput {
	message: string;
	title?: string;
}

export interface NotifyContext {
	sid: string;
	cwd: string;
}

/** The spool note for a call, as `Mix.Portal.Notices.take/2` reads it; undefined for an empty message. */
export function spoolNote(input: NotifyInput, ctx: NotifyContext, at = Date.now()) {
	const message = clip((input.message ?? "").trim(), MAX_MESSAGE);
	if (message === "") return undefined;
	const title = input.title?.trim() ? clip(input.title.trim(), MAX_TITLE) : undefined;
	return { v: 1, sid: ctx.sid, cwd: ctx.cwd, title, message, at };
}

/** Spools the note when a host will push it: the text for the agent. */
export async function notifyPhone(
	input: NotifyInput,
	ctx: NotifyContext,
	dir = spoolDir(),
): Promise<{ text: string; sent: boolean }> {
	const note = spoolNote(input, ctx);
	if (!note) return { text: "Nothing sent: the message is empty.", sent: false };
	if (!runningHost()) return { text: NOT_RUNNING, sent: false };
	const name = `${note.at}-${randomUUID()}.json`;
	await mkdir(dir, { recursive: true, mode: 0o700 });
	// Written under another name first, so the host never reads half a note.
	const tmp = join(dir, `.${name}.tmp`);
	await writeFile(tmp, JSON.stringify(note), { mode: 0o600 });
	await rename(tmp, join(dir, name));
	return { text: "Sent to the phone: Portal's host on this computer pushes it within seconds.", sent: true };
}
