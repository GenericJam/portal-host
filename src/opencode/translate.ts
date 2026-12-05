/**
 * opencode's sessions as omp's Collab protocol 3 has them, so Portal's guest
 * renders an opencode session as an omp one. OpenCode 2 keeps a session as a
 * flat list of messages (`GET /api/session/{id}/message`):
 *
 * - `user` and `assistant` messages become omp messages; an assistant's
 *   `text`, `reasoning` and `tool` blocks become `text`, `thinking` and
 *   `toolCall`. A tool's result lives in its block: each settled tool also
 *   becomes a `toolResult` message right after its assistant
 *   (`<message id>/<call id>`).
 * - a `!` command (`shell`) is pi's `bashExecution` (an aside on the phone),
 *   a `synthetic` message (a subagent's or a background job's result) an
 *   aside, a finished compaction a `compaction`, `model-switched` a
 *   `model_change`. The rest (`system`, `skill`, `idle`, …) isn't shown.
 * - only settled messages are entries: the history stops at the first one
 *   still being written (a streaming assistant, a running `!` command or
 *   compaction), which the events (`Stream`) show meanwhile.
 *
 * The entries are pi's shape (`pi/translate.ts` makes them omp's).
 *
 * Events: `Stream` turns opencode's events (`session.step.*`,
 * `session.text.*`, `session.tool.*`, …) into omp's agent events, the
 * message streamed so far going whole in every `message_update`.
 *
 * Questions: a permission request is a select (allow once, allow always,
 * reject); a form (the `question` tool, plugins) is asked field by field.
 */
import type { PiEntry } from "../pi/api.ts";
import type { Question } from "../pi/ui.ts";
import { shownOptions } from "../pi/ui.ts";
import { clip } from "../text.ts";
import type { Json } from "./api.ts";

const MAX_TITLE = 2000;

const obj = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);
const num = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) ? value : 0);

function iso(ms: unknown): string {
	return new Date(typeof ms === "number" ? ms : 0).toISOString();
}

/** `data:<mime>;base64,<data>` as an omp image block, else undefined. */
function dataImage(uri: unknown, mime?: unknown): Json | undefined {
	const m = typeof uri === "string" ? /^data:([^;,]+);base64,(.*)$/s.exec(uri) : null;
	if (!m) return undefined;
	const type = typeof mime === "string" ? mime : m[1];
	return type.startsWith("image/") ? { type: "image", data: m[2], mimeType: type } : undefined;
}

/** A tool's content (`Tool.Content`) as omp's: text, and images it carries; other files named. */
export function toolContent(content: unknown): Json[] {
	if (typeof content === "string") return [{ type: "text", text: content }];
	if (!Array.isArray(content)) return [];
	return content.flatMap((c): Json[] => {
		const part = obj(c);
		if (part.type === "text" && typeof part.text === "string") return [{ type: "text", text: part.text }];
		if (part.type === "file") {
			const image = dataImage(part.uri, part.mime);
			return [image ?? { type: "text", text: `(file: ${str(part.name) ?? str(part.uri)?.slice(0, 200) ?? "?"})` }];
		}
		return [];
	});
}

function usage(m: Json): Json | undefined {
	const t = obj(m.tokens);
	if (!m.tokens) return undefined;
	const cache = obj(t.cache);
	const input = num(t.input);
	const output = num(t.output) + num(t.reasoning);
	const cacheRead = num(cache.read);
	const cacheWrite = num(cache.write);
	return {
		input,
		output,
		cacheRead,
		cacheWrite,
		totalTokens: input + output + cacheRead + cacheWrite,
		cost: { total: num(m.cost) },
	};
}

function stopReason(m: Json): string | undefined {
	const error = obj(m.error);
	if (m.error) return error.type === "aborted" ? "aborted" : "error";
	switch (m.finish) {
		case "stop":
			return "stop";
		case "tool-calls":
			return "toolUse";
		case "length":
			return "length";
		case "content-filter":
		case "error":
			return "error";
		case undefined:
			return undefined;
		default:
			return "stop";
	}
}

/** A tool block's call, as omp's `toolCall`: its input once it is whole, else `{}`. */
function toolCall(block: Json): Json {
	const state = obj(block.state);
	const input = state.status === "streaming" ? {} : obj(state.input);
	return { type: "toolCall", id: str(block.id) ?? "", name: str(block.name) ?? "tool", arguments: input };
}

/** An assistant message's content as omp's. */
export function assistantContent(content: unknown): Json[] {
	if (!Array.isArray(content)) return [];
	return content.flatMap((c): Json[] => {
		const block = obj(c);
		if (block.type === "text" && typeof block.text === "string") return [{ type: "text", text: block.text }];
		if (block.type === "reasoning" && typeof block.text === "string") return [{ type: "thinking", thinking: block.text }];
		if (block.type === "tool") return [toolCall(block)];
		return [];
	});
}

/** An assistant message as omp's (`role: "assistant"`). */
export function assistantMessage(m: Json): Json {
	const model = obj(m.model);
	const error = obj(m.error);
	const reason = stopReason(m);
	const used = usage(m);
	return {
		role: "assistant",
		content: assistantContent(m.content),
		...(typeof model.id === "string" ? { model: model.id } : {}),
		...(typeof model.providerID === "string" ? { provider: model.providerID } : {}),
		...(reason ? { stopReason: reason } : {}),
		...(typeof error.message === "string" && reason === "error" ? { errorMessage: error.message } : {}),
		...(used ? { usage: used } : {}),
		timestamp: num(obj(m.time).created),
	};
}

function userContent(m: Json): Json[] {
	const images = (Array.isArray(m.files) ? m.files : []).map(f => dataImage(obj(f).uri)).filter(i => i !== undefined);
	return [{ type: "text", text: str(m.text) ?? "" }, ...images];
}

/** A message still being written: it, and what follows it, aren't entries yet. */
export function settled(m: Json): boolean {
	const time = obj(m.time);
	switch (m.type) {
		case "assistant":
			return typeof time.completed === "number" || m.finish !== undefined || m.error !== undefined;
		case "shell":
			return m.status !== "running";
		case "compaction":
			return m.status !== "running";
	}
	return true;
}

/** The entries of a session's messages (oldest first), as pi saves them; up to the first message not settled. */
export function entries(messages: Json[]): PiEntry[] {
	const out: PiEntry[] = [];
	const push = (e: Omit<PiEntry, "parentId">) => {
		out.push({ ...e, parentId: out.at(-1)?.id ?? null } as PiEntry);
	};
	for (const m of messages) {
		if (!settled(m)) break;
		const id = str(m.id);
		if (!id) continue;
		const created = num(obj(m.time).created);
		const timestamp = iso(created);
		switch (m.type) {
			case "user":
				push({ type: "message", id, timestamp, message: { role: "user", content: userContent(m), timestamp: created } });
				break;
			case "assistant": {
				push({ type: "message", id, timestamp, message: assistantMessage(m) });
				for (const c of Array.isArray(m.content) ? m.content : []) {
					const block = obj(c);
					const state = obj(block.state);
					if (block.type !== "tool" || (state.status !== "completed" && state.status !== "error")) continue;
					const isError = state.status === "error";
					let content = toolContent(state.content);
					if (isError && content.length === 0) content = [{ type: "text", text: str(obj(state.error).message) ?? "error" }];
					push({
						type: "message",
						id: `${id}/${str(block.id) ?? ""}`,
						timestamp,
						message: {
							role: "toolResult",
							toolCallId: str(block.id) ?? "",
							toolName: str(block.name) ?? "tool",
							isError,
							content,
							timestamp: created,
						},
					});
				}
				break;
			}
			case "shell": {
				const output = obj(m.output);
				push({
					type: "message",
					id,
					timestamp,
					message: { role: "bashExecution", command: str(m.command) ?? "", output: str(output.output) ?? "", timestamp: created },
				});
				break;
			}
			case "synthetic":
				push({ type: "custom_message", id, timestamp, customType: "opencode", content: str(m.text) ?? "", display: true });
				break;
			case "compaction":
				if (m.status === "completed") {
					push({ type: "compaction", id, timestamp, summary: str(m.summary) ?? "", tokensBefore: num(obj(m.tokens).input) });
				}
				break;
			case "model-switched": {
				const model = obj(m.model);
				if (typeof model.providerID === "string" && typeof model.id === "string") {
					push({ type: "model_change", id, timestamp, provider: model.providerID, modelId: model.id });
				}
				break;
			}
		}
	}
	return out;
}

// ── events ──

interface Block {
	key: string;
	part: Json;
}

interface Streaming {
	message: Json;
	blocks: Block[];
	tools: Map<string, string>;
}

/**
 * opencode's events for one session as omp's agent events. A message being
 * written is kept here, block by block, from `session.step.started` to
 * `session.step.ended`; `seed` takes one already under way (a room opened
 * mid-step).
 */
export class Stream {
	#open = new Map<string, Streaming>();

	/** An assistant message being written, read from the server: the deltas that follow add to it. */
	seed(m: Json): void {
		const id = str(m.id);
		if (!id || m.type !== "assistant" || settled(m)) return;
		const s = this.#start(id, obj(m.model), num(obj(m.time).created));
		const content = Array.isArray(m.content) ? m.content : [];
		// opencode numbers text and reasoning blocks each from 0 (the events' `ordinal`).
		let texts = 0;
		let thoughts = 0;
		for (const c of content) {
			const block = obj(c);
			if (block.type === "text") s.blocks.push({ key: `text:${texts++}`, part: { type: "text", text: str(block.text) ?? "" } });
			else if (block.type === "reasoning") {
				s.blocks.push({ key: `reasoning:${thoughts++}`, part: { type: "thinking", thinking: str(block.text) ?? "" } });
			} else if (block.type === "tool") {
				s.blocks.push({ key: `tool:${str(block.id)}`, part: toolCall(block) });
				s.tools.set(str(block.id) ?? "", str(block.name) ?? "tool");
			}
		}
	}

	#start(id: string, model: Json, at: number): Streaming {
		const s: Streaming = {
			message: {
				role: "assistant",
				content: [],
				...(typeof model.id === "string" ? { model: model.id } : {}),
				...(typeof model.providerID === "string" ? { provider: model.providerID } : {}),
				timestamp: at,
			},
			blocks: [],
			tools: new Map(),
		};
		this.#open.set(id, s);
		return s;
	}

	#message(s: Streaming, extra: Json = {}): Json {
		return { ...s.message, content: s.blocks.map(b => ({ ...b.part })), ...extra };
	}

	#block(s: Streaming, key: string, make: () => Json): Json {
		let block = s.blocks.find(b => b.key === key);
		if (!block) {
			block = { key, part: make() };
			s.blocks.push(block);
		}
		return block.part;
	}

	/** A step under way: each message being written, as omp's, newest last. */
	get messages(): Json[] {
		return [...this.#open.values()].map(s => this.#message(s));
	}

	/** omp's events for one of opencode's (`{type, data}`), in order; none for most. */
	on(event: Json): Json[] {
		const d = obj(event.data);
		const id = str(d.assistantMessageID);
		const s = id ? this.#open.get(id) : undefined;
		const update = (x: Streaming) => [{ type: "message_update", message: this.#message(x) }];
		switch (event.type) {
			case "session.execution.started":
				return [{ type: "agent_start" }];
			case "session.execution.succeeded":
			case "session.execution.interrupted":
				this.#open.clear();
				return [{ type: "agent_end" }];
			case "session.execution.failed": {
				this.#open.clear();
				const message = str(obj(d.error).message);
				return [...(message ? [{ type: "notice", level: "error", message }] : []), { type: "agent_end" }];
			}
			case "session.step.started": {
				if (!id) return [];
				const x = this.#start(id, obj(d.model), num(d.started) || num(event.created));
				return [{ type: "message_start", message: this.#message(x) }];
			}
			case "session.text.started":
			case "session.reasoning.started":
			case "session.text.delta":
			case "session.reasoning.delta":
			case "session.text.ended":
			case "session.reasoning.ended": {
				if (!s) return [];
				const reasoning = (event.type as string).startsWith("session.reasoning");
				const field = reasoning ? "thinking" : "text";
				const part = this.#block(s, `${reasoning ? "reasoning" : "text"}:${num(d.ordinal)}`, () =>
					reasoning ? { type: "thinking", thinking: "" } : { type: "text", text: "" },
				);
				if (typeof d.delta === "string") part[field] = `${str(part[field]) ?? ""}${d.delta}`;
				if (typeof d.text === "string") part[field] = d.text;
				return update(s);
			}
			case "session.tool.input.started": {
				const call = str(d.id);
				if (!s || !call) return [];
				s.tools.set(call, str(d.name) ?? "tool");
				this.#block(s, `tool:${call}`, () => ({ type: "toolCall", id: call, name: str(d.name) ?? "tool", arguments: {} }));
				return update(s);
			}
			case "session.tool.called": {
				const call = str(d.id);
				if (!call) return [];
				const name = s?.tools.get(call) ?? "tool";
				if (s)
					this.#block(s, `tool:${call}`, () => ({ type: "toolCall", id: call, name, arguments: {} })).arguments = obj(d.input);
				return [...(s ? update(s) : []), { type: "tool_execution_start", toolCallId: call, toolName: name, args: obj(d.input) }];
			}
			case "session.tool.success":
			case "session.tool.failed": {
				const call = str(d.id);
				if (!call) return [];
				const isError = event.type === "session.tool.failed";
				let content = toolContent(d.content);
				if (isError && content.length === 0) content = [{ type: "text", text: str(obj(d.error).message) ?? "error" }];
				return [
					{
						type: "tool_execution_end",
						toolCallId: call,
						toolName: this.#toolName(call),
						isError,
						result: { content },
					},
				];
			}
			case "session.step.ended":
			case "session.step.failed": {
				if (!id || !s) return [];
				this.#open.delete(id);
				const failed = event.type === "session.step.failed";
				const error = obj(d.error);
				const reason = failed ? (error.type === "aborted" ? "aborted" : "error") : stopReason({ finish: d.finish });
				return [
					{
						type: "message_end",
						message: this.#message(s, {
							...(reason ? { stopReason: reason } : {}),
							...(failed && reason === "error" && typeof error.message === "string" ? { errorMessage: error.message } : {}),
						}),
					},
				];
			}
			case "session.retry.scheduled":
				return [
					{
						type: "auto_retry_start",
						attempt: num(d.attempt),
						delayMs: Math.max(0, num(d.at) - num(event.created)),
						errorMessage: str(obj(d.error).message) ?? "",
					},
				];
			case "session.compaction.started":
				return [{ type: "auto_compaction_start", reason: d.reason === "manual" ? "manual" : "threshold", action: "compact" }];
			case "session.compaction.ended":
				return [{ type: "auto_compaction_end", aborted: false, willRetry: false }];
			case "session.compaction.failed": {
				const message = str(obj(d.error).message);
				return [
					{
						type: "auto_compaction_end",
						aborted: message === undefined,
						willRetry: false,
						...(message ? { errorMessage: message } : {}),
					},
				];
			}
		}
		return [];
	}

	#toolName(call: string): string {
		for (const s of this.#open.values()) {
			const name = s.tools.get(call);
			if (name) return name;
		}
		return "tool";
	}
}

// ── questions ──

export const ALLOW_ONCE = "Allow once";
export const ALLOW_ALWAYS = "Allow always (saved for this project)";
export const REJECT = "Reject (and every other request waiting in this session)";

/** A permission request (`permission.asked`) as a select. */
export function permissionQuestion(request: Json): Question {
	const resources = Array.isArray(request.resources) ? request.resources.filter(r => typeof r === "string") : [];
	const head = `${str(request.action) ?? "permission"}${resources.length > 0 ? `: ${resources.join(", ")}` : ""}`;
	const message = str(request.message);
	return {
		kind: "select",
		title: clip(message ? `${head}\n${message}` : head, MAX_TITLE),
		options: [ALLOW_ONCE, ALLOW_ALWAYS, REJECT],
		approval: true,
	};
}

/** The phone's answer to a permission question as opencode's decision; undefined when dismissed. */
export function permissionDecision(value: string | undefined): "once" | "always" | "reject" | undefined {
	if (value === ALLOW_ONCE) return "once";
	if (value === ALLOW_ALWAYS) return "always";
	if (value === REJECT) return "reject";
	return undefined;
}

export const TYPE_ANSWER = "Type an answer…";
export const YES = "Yes";
export const NO = "No";

/** What to do with a field's answer: its value, a question to ask next, or nothing to send (dismissed). */
export type Answered = { value: unknown } | { ask: Question; then: (value: string | undefined) => Answered } | undefined;

export interface FieldAsk {
	question: Question;
	answer: (value: string | undefined) => Answered;
}

/** Whether a field is asked, given the answers so far (its `when` conditions, `hidden`). */
export function shown(field: Json, answers: Json): boolean {
	if (field.hidden === true || field.type === "external") return false;
	const when = Array.isArray(field.when) ? field.when : [];
	return when.every(c => {
		const w = obj(c);
		const same = answers[str(w.key) ?? ""] === w.value;
		return w.op === "neq" ? !same : same;
	});
}

function fieldTitle(form: Json, field: Json): string {
	const title = str(field.title) ?? str(field.key) ?? "";
	const description = str(field.description);
	const formTitle = str(form.title);
	const lines = [formTitle && formTitle !== title && formTitle !== "Questions" ? formTitle : undefined, title, description];
	return clip(lines.filter((l): l is string => !!l && l.trim() !== "").join("\n"), MAX_TITLE);
}

/**
 * How to ask one field of a form: a select for options and booleans, an
 * editor for text and numbers, a comma-separated editor for a multiselect.
 */
export function fieldAsk(form: Json, field: Json): FieldAsk {
	const title = fieldTitle(form, field);
	const options = (Array.isArray(field.options) ? field.options : []).map(obj);
	const labels = options.map(o => str(o.label) ?? str(o.value) ?? "");
	const editor = (prefix = ""): Question => ({ kind: "editor", title: clip(`${prefix}${title}`, MAX_TITLE) });
	switch (field.type) {
		case "boolean":
			return {
				question: { kind: "select", title, options: [YES, NO] },
				answer: value => (value === YES ? { value: true } : value === NO ? { value: false } : undefined),
			};
		case "number":
		case "integer": {
			const parse = (value: string | undefined): Answered => {
				if (value === undefined) return undefined;
				const n = Number(value.trim());
				const ok = value.trim() !== "" && Number.isFinite(n) && (field.type === "number" || Number.isInteger(n));
				return ok
					? { value: n }
					: { ask: editor(field.type === "integer" ? "A whole number, please.\n" : "A number, please.\n"), then: parse };
			};
			return { question: editor(), answer: parse };
		}
		case "multiselect": {
			const prompt = clip(`${title}\nOne or more of: ${labels.join(", ")} (comma-separated)`, MAX_TITLE);
			const parse = (value: string | undefined): Answered => {
				if (value === undefined) return undefined;
				const picked = value
					.split(",")
					.map(v => v.trim())
					.filter(v => v !== "");
				const values: string[] = [];
				for (const p of picked) {
					const i = labels.findIndex(l => l.toLowerCase() === p.toLowerCase());
					if (i >= 0) values.push(str(options[i].value) ?? labels[i]);
					else if (field.custom === true) values.push(p);
					else return { ask: { kind: "editor", title: clip(`Not an option: ${p}.\n${prompt}`, MAX_TITLE) }, then: parse };
				}
				return { value: values };
			};
			return { question: { kind: "editor", title: prompt }, answer: parse };
		}
		default: {
			if (options.length === 0) return { question: editor(), answer: value => (value === undefined ? undefined : { value }) };
			const custom = field.custom === true;
			const shownLabels = shownOptions(labels);
			return {
				question: { kind: "select", title, options: custom ? [...shownLabels, TYPE_ANSWER] : shownLabels },
				answer: value => {
					if (value === undefined) return undefined;
					if (custom && value === TYPE_ANSWER) {
						return { ask: editor(), then: typed => (typed === undefined ? undefined : { value: typed }) };
					}
					const i = shownLabels.indexOf(value);
					return i < 0 ? undefined : { value: str(options[i].value) ?? labels[i] };
				},
			};
		}
	}
}

/**
 * The history `cache` with its newest messages read again (`latest`, the
 * newest `limit`, oldest first): undefined when they don't reach back into
 * it, and the whole history must be read.
 */
export function mergeMessages(cache: Json[], latest: Json[], limit: number): Json[] | undefined {
	if (latest.length < limit) return latest;
	const i = cache.findIndex(m => m.id === latest[0].id);
	return i < 0 ? undefined : [...cache.slice(0, i), ...latest];
}
