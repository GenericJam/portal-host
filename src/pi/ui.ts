/**
 * Questions a pi session asks, answered from the terminal or a phone,
 * whichever comes first. pi has no ask tool of its own: questions come from
 * extensions through `ctx.ui`, one object every extension of the session
 * shares, so wrapping its `select`, `confirm`, `input` and `editor` lets a
 * phone answer any of them (pi-mobile does the same). This isn't an API pi
 * promises: a question drawn with `ctx.ui.custom` can't be answered remotely.
 *
 * Portal's guest asks only `select` and `editor` questions: `confirm` goes as
 * a Yes/No select, `input` as an editor. pi's own `editor` dialog takes no
 * abort signal, so when a phone answers one it stays open in the terminal
 * until closed there (its answer is then ignored).
 */
import { clip } from "../text.ts";
import type { DialogOptions, UI } from "./api.ts";

export type Question =
	{ kind: "select"; title: string; options: string[]; approval?: boolean } | { kind: "editor"; title: string };

/**
 * Puts a question to the phones: `answered` gets a phone's answer (undefined
 * when it dismissed the question). The function returned withdraws it.
 */
export type Ask = (question: Question, answered: (value: string | undefined) => void) => () => void;

export const YES = "Yes";
export const NO = "No";
// What one question may take, as Portal's guest shows it (50 options at most): far below a relay frame.
const MAX_TITLE = 2000;
const MAX_OPTION = 500;
const MAX_OPTIONS = 50;

/** The options as the phones get them: clipped, distinct, the first 50; each maps back to its original. */
export function shownOptions(options: string[]): string[] {
	const shown: string[] = [];
	for (const option of options.slice(0, MAX_OPTIONS)) {
		let text = clip(option, MAX_OPTION);
		for (let n = 2; shown.includes(text); n++) text = `${clip(option, MAX_OPTION - 6)} (${n})`;
		shown.push(text);
	}
	return shown;
}

const WRAPPED = Symbol.for("portal-host.ui-wrapped");

type Dialogs = Pick<UI, "select" | "confirm" | "input" | "editor">;

async function race<T>(
	ask: Ask,
	question: Question,
	local: (signal: AbortSignal) => Promise<T>,
	fromPhone: (value: string | undefined) => T,
	callerSignal?: AbortSignal,
): Promise<T> {
	const controller = new AbortController();
	const signal = callerSignal ? AbortSignal.any([callerSignal, controller.signal]) : controller.signal;
	const { promise: phone, resolve } = Promise.withResolvers<T>();
	const withdraw = ask(question, value => {
		resolve(fromPhone(value));
		controller.abort();
	});
	try {
		return await Promise.race([local(signal), phone]);
	} finally {
		withdraw();
	}
}

/**
 * Wraps `ui`'s dialogs so `ask` races each against the terminal. Returns the
 * function that puts the originals back. A `ui` wrapped already is left alone.
 */
export function wrapDialogs(ui: UI, ask: Ask): () => void {
	const marked = ui as UI & { [WRAPPED]?: true };
	if (marked[WRAPPED]) return () => {};
	const original: Dialogs = { select: ui.select, confirm: ui.confirm, input: ui.input, editor: ui.editor };
	const wrapped: Dialogs = {
		select: (title: string, options: string[], opts?: DialogOptions) => {
			const shown = shownOptions(options);
			return race(
				ask,
				{ kind: "select", title: clip(title, MAX_TITLE), options: shown },
				signal => original.select.call(ui, title, options, { ...opts, signal }),
				value => (value === undefined || !shown.includes(value) ? undefined : options[shown.indexOf(value)]),
				opts?.signal,
			);
		},
		confirm: (title: string, message: string, opts?: DialogOptions) =>
			race(
				ask,
				{ kind: "select", title: clip(message ? `${title}\n${message}` : title, MAX_TITLE), options: [YES, NO], approval: true },
				signal => original.confirm.call(ui, title, message, { ...opts, signal }),
				value => value === YES,
				opts?.signal,
			),
		input: (title: string, placeholder?: string, opts?: DialogOptions) =>
			race(
				ask,
				{ kind: "editor", title: clip(title, MAX_TITLE) },
				signal => original.input.call(ui, title, placeholder, { ...opts, signal }),
				value => value,
				opts?.signal,
			),
		editor: (title: string, prefill?: string) =>
			race(
				ask,
				{ kind: "editor", title: clip(title, MAX_TITLE) },
				() => original.editor.call(ui, title, prefill),
				value => value,
			),
	};
	Object.assign(ui, wrapped);
	marked[WRAPPED] = true;
	return () => {
		// Only our own wrappers go: another extension may have wrapped ours since.
		for (const key of Object.keys(wrapped) as Array<keyof Dialogs>) {
			if (ui[key] === wrapped[key]) Object.assign(ui, { [key]: original[key] });
		}
		delete marked[WRAPPED];
	};
}
