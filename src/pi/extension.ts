/**
 * Portal for pi: the `/portal` command (pairing, status, the host),
 * `notify_phone`, and sharing: while this computer is paired
 * (`~/.config/portal/mac_host.json` exists), every pi session shares itself
 * as an omp Collab host (`collab.ts`) on the pi relay, and publishes itself
 * in the registry (`registry.ts`) so the directory host lists it to the
 * paired phones with its control link. The link never leaves this process
 * but through the owner-only registry socket.
 *
 * The extension is runtime-neutral: pi runs it on Node.
 */
import { join } from "node:path";
import { cliStore } from "../autostart.ts";
import { notifyBlocker, type Output, portal } from "../commands.ts";
import { loadConfig } from "../config.ts";
import { DESCRIPTION, notifyPhone } from "../notify.ts";
import { ompExecutable } from "../proc.ts";
import { qrWidth } from "../qr.ts";
import { graphemes } from "../text.ts";
import type { Component, Context, ExtensionAPI, Json, TypeBox } from "./api.ts";
import { CollabHost } from "./collab.ts";
import { Prompts } from "./prompts.ts";
import { type Published, publish } from "./registry.ts";
import { compactionEvent, wireMessage } from "./translate.ts";
import { wrapDialogs } from "./ui.ts";

const CLI = join(import.meta.dirname, "..", "cli.ts");
const ENTRY = "portal";

/** `text` cut into lines of at most `width` columns, at spaces when it can. */
export function wrap(text: string, width: number): string[] {
	const out: string[] = [];
	for (const line of text.split("\n")) {
		let rest = graphemes(line);
		if (rest.length === 0) out.push("");
		while (rest.length > 0) {
			if (rest.length <= width) {
				out.push(rest.join(""));
				break;
			}
			const space = rest.lastIndexOf(" ", width);
			const cut = space > 0 ? space : Math.max(1, width);
			out.push(rest.slice(0, cut).join(""));
			rest = rest.slice(space > 0 ? cut + 1 : cut);
		}
	}
	return out;
}

function textBlock(lines: string[]): Component {
	return { render: width => wrap(lines.join("\n"), Math.max(1, width)), invalidate() {} };
}

/** The QR on screen only, in an overlay that closes on any key: never in the transcript or the session file. */
async function showSecret(ctx: Context, secret: NonNullable<Output["secret"]>, lines: string[]) {
	const width = qrWidth(secret.qr);
	const after = ["", ...lines, ...(secret.code ? ["", `Code: ${secret.code}`] : []), "", "Press any key to close."];
	await ctx.ui.custom<void>(
		(_tui, _theme, _keys, done) => ({
			render(cols) {
				const text = (rows: string[]) => wrap(rows.join("\n"), Math.max(1, cols));
				if (cols < width) {
					return text([`The terminal is ${cols} columns wide and this code needs ${width}: widen it (or zoom out).`, ...after]);
				}
				return [...secret.qr, ...text(after)];
			},
			handleInput() {
				done(undefined);
			},
			invalidate() {},
		}),
		{ overlay: true },
	);
}

export interface PiExtensionDeps {
	typebox?: () => Promise<TypeBox>;
	/** Sharing on (tests: a relay of their own); the default shares when the computer is paired. */
	paired?: () => boolean;
	relay?: string;
}

const ACTIVE = Symbol.for("portal-host.pi.active");
type Global = { [ACTIVE]?: string };

/** The extension, with TypeBox and the pairing check replaceable (tests). */
export function createPiExtension(deps: PiExtensionDeps = {}) {
	return async function portalPiExtension(pi: ExtensionAPI) {
		// Two copies of this package in one pi (installed and `-e`): the first one loaded serves.
		const global = globalThis as Global;
		if (global[ACTIVE] !== undefined && global[ACTIVE] !== import.meta.url) return;
		global[ACTIVE] = import.meta.url;

		const paired = deps.paired ?? (() => loadConfig().ok);
		let share: Share | undefined;
		// A share being started, so a second start waits for it; `ended` once the session shut down.
		let starting: Promise<void> | undefined;
		let ended = false;

		const ensureShared = (ctx: Context): Promise<void> => {
			if (share || ended || !paired()) return Promise.resolve();
			starting ??= startSharing(pi, ctx, deps.relay)
				.then(started => {
					if (ended) started.stop("the session ended");
					else share = started;
				})
				.finally(() => {
					starting = undefined;
				});
			return starting;
		};

		pi.registerEntryRenderer?.(ENTRY, entry => {
			const lines = (entry.data as { lines?: unknown } | undefined)?.lines;
			return textBlock(Array.isArray(lines) ? lines.map(String) : []);
		});

		const show = (lines: string[]) => pi.appendEntry(ENTRY, { lines });

		pi.registerCommand("portal", {
			description: "Portal: pair your phone, the host that serves it, status (pair | status | host start|stop|install|uninstall)",
			async handler(args, ctx) {
				const store = ompExecutable() ? cliStore() : undefined;
				const out = await portal(args, store, async previous =>
					ctx.hasUI
						? ctx.ui.confirm(
								"Restore collab.autoStart?",
								`Put omp's collab.autoStart back to ${previous}? New omp sessions then stop sharing themselves with your phone.`,
							)
						: false,
				);
				const tui = ctx.mode === "tui";
				show(
					out.secret && !tui
						? [...out.lines, `The pairing QR needs pi's terminal UI: run /portal pair there, or in a terminal: node ${CLI} pair`]
						: out.lines,
				);
				if (out.secret && tui)
					await showSecret(
						ctx,
						out.secret,
						out.lines.filter(l => l.startsWith("Check words")),
					);
				// Paired just now: this session shares itself from now on.
				await ensureShared(ctx);
			},
		});

		// Only agents on a computer that can reach a phone see the tool.
		if (notifyBlocker() === undefined) {
			const Type = await (deps.typebox ?? loadTypeBox)();
			pi.registerTool({
				name: "notify_phone",
				label: "Notify phone",
				description: DESCRIPTION,
				promptSnippet: "Send a short notification to the user's phone (Portal)",
				parameters: Type.Object({
					message: Type.String({ description: "What to tell the user: what finished, or what you need from them" }),
					title: Type.Optional(Type.String({ description: "Optional short title; the session's title by default" })),
				}),
				async execute(_id, params, _signal, _onUpdate, ctx) {
					const { text, sent } = await notifyPhone(params, { sid: ctx.sessionManager.getSessionId(), cwd: ctx.cwd });
					return { content: [{ type: "text", text }], details: { sent } };
				},
			});
		}

		pi.on("session_start", async (_event, ctx) => {
			// A one-shot run (`pi -p`, `--mode json`) ends before a phone could join.
			if (ctx.mode === "print" || ctx.mode === "json") return;
			try {
				await ensureShared(ctx);
			} catch (e) {
				ctx.ui.notify(`Portal: couldn't share this session with your phone: ${(e as Error).message}`, "warning");
			}
		});

		pi.on("session_shutdown", async event => {
			ended = true;
			share?.stop(event.reason === "quit" ? "the session ended" : "the session was replaced");
			share = undefined;
			if (global[ACTIVE] === import.meta.url) delete global[ACTIVE];
		});

		// Every event goes to the share there is, if any.
		const on = <E extends Parameters<ExtensionAPI["on"]>[0]>(name: E, handle: (s: Share, event: Json, ctx: Context) => void) =>
			pi.on(name, (event, ctx) => {
				if (share) handle(share, event as Json, ctx);
			});
		on("agent_start", (s, _e, ctx) => s.running(true, ctx));
		on("agent_settled", (s, e, ctx) => s.running(false, ctx, e.aborted === true));
		for (const name of ["message_start", "message_update", "message_end"] as const) {
			on(name, (s, e, ctx) => {
				s.ctx = ctx;
				const message = wireMessage(e.message);
				if (message) s.host.event({ type: name, message });
				if (name === "message_end") s.host.entriesSoon();
			});
		}
		for (const name of ["tool_execution_start", "tool_execution_update", "tool_execution_end"] as const) {
			on(name, (s, e) => {
				const { type: _type, ...fields } = e;
				s.host.event({ type: name, ...fields });
			});
		}
		for (const name of ["session_before_compact", "session_compact", "session_compact_failed"] as const) {
			on(name, (s, e) => {
				const event = compactionEvent(name, e);
				if (event) s.host.event(event);
				s.host.entriesSoon();
			});
		}
		for (const name of ["turn_end", "session_tree", "model_select", "thinking_level_select", "session_info_changed"] as const) {
			on(name, (s, _e, ctx) => {
				s.ctx = ctx;
				s.host.entriesSoon();
				s.host.stateSoon();
			});
		}
		// The other dialogs are raced against the phones, whose questions `host.asking` counts.
		on("ui_prompt_start", (s, e) => e.kind === "custom" && s.prompting(1));
		on("ui_prompt_end", (s, e) => e.kind === "custom" && s.prompting(-1));
	};
}

async function loadTypeBox(): Promise<TypeBox> {
	// pi hands its extensions TypeBox; imported here, not at the top, so the rest loads anywhere.
	const typebox: { Type: TypeBox } = await import("typebox");
	return typebox.Type;
}

/** A session shared: its room, its registry entry, the dialogs it answers. */
interface Share {
	host: CollabHost;
	ctx: Context;
	/** A run started, or settled (`aborted`: stopped). */
	running(on: boolean, ctx: Context, aborted?: boolean): void;
	prompting(delta: 1 | -1): void;
	stop(reason: string): void;
}

async function startSharing(pi: ExtensionAPI, first: Context, relay: string | undefined): Promise<Share> {
	const startedAt = Date.now();
	let ctx = first;
	let busy = false;
	let prompts = 0;
	const sm = () => ctx.sessionManager;
	const guestPrompts = new Prompts(pi);

	const host = new CollabHost(
		{
			header() {
				const h = sm().getHeader();
				return {
					id: h?.id ?? sm().getSessionId(),
					timestamp: h?.timestamp ?? new Date(startedAt).toISOString(),
					cwd: h?.cwd ?? sm().getCwd(),
				};
			},
			branch: () => sm().getBranch(),
			state() {
				const model = ctx.model;
				return {
					isStreaming: busy,
					queuedMessageCount: busy && ctx.hasPendingMessages() ? 1 : 0,
					sessionName: pi.getSessionName(),
					cwd: sm().getCwd(),
					...(model
						? {
								model: {
									id: model.id,
									name: model.name ?? model.id,
									provider: model.provider,
									contextWindow: model.contextWindow ?? null,
								},
							}
						: {}),
					thinkingLevel: pi.getThinkingLevel(),
					contextUsage: ctx.getContextUsage(),
				};
			},
			prompt: (text, images, followUp, tell) => guestPrompts.send(text, images, followUp, busy, tell),
			abort: () => ctx.abort(),
		},
		{ relay },
	);

	const restoreDialogs = wrapDialogs(ctx.ui, host.ask);
	const ui = ctx.ui;
	const notify = ui.notify;
	ui.notify = (message, type) => {
		host.event({ type: "notice", level: type ?? "info", message: String(message) });
		return notify.call(ui, message, type);
	};

	let published: Published | undefined;
	try {
		published = await publish({
			snapshot: () => {
				const model = ctx.model;
				return {
					generation: host.generation,
					sessionId: sm().getSessionId(),
					sessionName: pi.getSessionName() ?? null,
					cwd: sm().getCwd(),
					model: model ? { provider: model.provider, id: model.id } : null,
					startedAt,
					participants: host.participants,
					relayConnected: host.relayConnected,
					busy,
					inputRequired: host.asking || prompts > 0,
					access: "control",
					agent: "pi",
				};
			},
			link: () => (host.relayConnected ? host.controlLink() : undefined),
		});
	} catch (e) {
		restoreDialogs();
		if (ui.notify !== notify) ui.notify = notify;
		throw e;
	}
	host.start();

	return {
		host,
		get ctx() {
			return ctx;
		},
		set ctx(next) {
			ctx = next;
		},
		running(on, next, aborted = false) {
			ctx = next;
			if (!on) guestPrompts.settled(aborted);
			if (on === busy) return;
			busy = on;
			host.event({ type: on ? "agent_start" : "agent_end" });
			host.stateSoon();
		},
		prompting(delta) {
			prompts = Math.max(0, prompts + delta);
		},
		stop(reason) {
			host.stop(reason);
			published?.close();
			restoreDialogs();
			if (ui.notify !== notify) ui.notify = notify;
		},
	};
}

export default createPiExtension();
