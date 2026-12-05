/**
 * pi's session entries and events as omp's Collab protocol 3 has them
 * (`@oh-my-pi/pi-wire`), so Portal's guest renders a pi session as an omp
 * one. pi saves the same JSONL tree omp does; the differences:
 *
 * - `model_change` carries `provider` and `modelId`; omp's carries one
 *   `model`, `provider/modelId`.
 * - a `!` command the user ran is a `bashExecution` message; omp's guest
 *   shows it as an aside (`custom_message`).
 * - `system` messages, `session_info`, labels, usage and other bookkeeping
 *   aren't sent: the guest shows none of them.
 * - pi's compaction events (`session_before_compact`, `session_compact`,
 *   `session_compact_failed`) are omp's `auto_compaction_start/end`.
 *
 * A frame the relay carries is at most 2 MiB: an entry or event bigger than
 * `MAX_ITEM` is replaced by a shorter one that says it was too big.
 */
import type { Json, PiEntry } from "./api.ts";

/** The most one entry or event may take in a frame, as JSON. */
export const MAX_ITEM = 1_500_000;
/** A snapshot chunk's size, as omp's host makes them. */
export const CHUNK_BYTES = 512 * 1024;
const MAX_BASH_OUTPUT = 4000;
const MAX_NOTICE = 10_000;

const ROLES: Record<string, true> = { user: true, assistant: true, toolResult: true };
const PASSED: Record<string, true> = {
	custom_message: true,
	compaction: true,
	branch_summary: true,
	thinking_level_change: true,
};

function base(e: PiEntry): Json {
	return { id: e.id, parentId: e.parentId ?? null, timestamp: e.timestamp };
}

const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

/** Text content that took too much room. */
function tooBig(what: string): Array<{ type: "text"; text: string }> {
	return [{ type: "text", text: `(${what} is too big to show here)` }];
}

/** A message for the wire: user, assistant and tool results only; a tool result without its `details` (the guest reads none). */
export function wireMessage(message: unknown): Json | undefined {
	if (!message || typeof message !== "object") return undefined;
	const m = message as Json;
	if (typeof m.role !== "string" || !Object.hasOwn(ROLES, m.role)) return undefined;
	if (m.role !== "toolResult" || !("details" in m)) return m;
	const { details: _details, ...rest } = m;
	return rest;
}

/** The entry omp's guest renders for a pi entry, or undefined for one it wouldn't show. */
export function entry(e: PiEntry): Json | undefined {
	switch (e.type) {
		case "message": {
			const m = e.message as Json | undefined;
			if (m?.role === "bashExecution") return bashAside(e, m);
			const message = wireMessage(m);
			if (!message) return undefined;
			return {
				...base(e),
				type: "message",
				message: size(message) > MAX_ITEM ? { ...message, content: tooBig("this message") } : message,
			};
		}
		case "model_change": {
			const { provider, modelId } = e;
			if (typeof provider !== "string" || typeof modelId !== "string") return undefined;
			return { ...base(e), type: "model_change", model: `${provider}/${modelId}` };
		}
		default:
			if (!Object.hasOwn(PASSED, e.type)) return undefined;
			return size(e) > MAX_ITEM
				? { ...base(e), type: "custom_message", customType: "portal", content: "(too big to show here)", display: true }
				: e;
	}
}

function bashAside(e: PiEntry, m: Json): Json | undefined {
	if (m.excludeFromContext === true || typeof m.command !== "string") return undefined;
	const output = typeof m.output === "string" ? m.output : "";
	const cut = output.length > MAX_BASH_OUTPUT ? `${output.slice(0, MAX_BASH_OUTPUT)}…` : output;
	return {
		...base(e),
		type: "custom_message",
		customType: "bash",
		content: `$ ${m.command}${cut === "" ? "" : `\n${cut}`}`,
		display: true,
	};
}

/** The entries of a branch as the guest gets them. */
export function entries(branch: PiEntry[]): Json[] {
	const out: Json[] = [];
	for (const e of branch) {
		const t = entry(e);
		if (t) out.push(t);
	}
	return out;
}

/** `items` in chunks of at most CHUNK_BYTES of JSON each (one item over it goes alone); one empty chunk for none. */
export function chunks(items: Json[]): Json[][] {
	const out: Json[][] = [];
	let chunk: Json[] = [];
	let bytes = 0;
	for (const item of items) {
		const n = size(item);
		if (chunk.length > 0 && bytes + n > CHUNK_BYTES) {
			out.push(chunk);
			chunk = [];
			bytes = 0;
		}
		chunk.push(item);
		bytes += n + 1;
	}
	if (chunk.length > 0 || out.length === 0) out.push(chunk);
	return out;
}

/**
 * An event as it goes out (checked then, not for every streamed token): one
 * too big for a frame keeps its shape, not its content.
 */
export function capEvent(event: Json): Json {
	if (size(event) <= MAX_ITEM) return event;
	if (typeof event.message === "string") return { ...event, message: `${event.message.slice(0, MAX_NOTICE)}…` };
	if (event.message && typeof event.message === "object") {
		return { ...event, message: { ...(event.message as Json), content: tooBig("this message") } };
	}
	if ("partialResult" in event) return { ...event, partialResult: { content: tooBig("this output") }, args: {} };
	if ("result" in event) return { ...event, result: { content: tooBig("this result") }, args: {} };
	return { ...event, args: {} };
}

/** pi's compaction events, as omp's. */
export function compactionEvent(type: string, event: Json): Json | undefined {
	switch (type) {
		case "session_before_compact":
			return { type: "auto_compaction_start", reason: "threshold", action: "compact" };
		case "session_compact":
			return { type: "auto_compaction_end", aborted: false, willRetry: event.willRetry === true };
		case "session_compact_failed": {
			const error =
				typeof event.error === "string" ? event.error : typeof event.errorMessage === "string" ? event.errorMessage : undefined;
			return {
				type: "auto_compaction_end",
				aborted: error === undefined,
				willRetry: false,
				...(error ? { errorMessage: error } : {}),
			};
		}
	}
	return undefined;
}
