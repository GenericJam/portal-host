/**
 * Portal for omp: the `/portal` command (pairing, status, the host) and the
 * `notify_phone` tool, and it keeps `collab.autoStart` on while this computer
 * is paired, so phones can open its sessions without `/collab`.
 */
import { type AutoStartStore, KEY, WANTED, cliStore, ensureAutoStart, registryStore } from "./autostart.ts";
import { autoStartLines, notifyBlocker, type Output, portal } from "./commands.ts";
import { loadConfig } from "./config.ts";
import { DESCRIPTION, notifyPhone } from "./notify.ts";
import { type Omp, cliOmp } from "./omp.ts";
import type { Context, ExtensionAPI } from "./omp-api.ts";
import { qrWidth } from "./qr.ts";
import { join } from "node:path";

const CLI = join(import.meta.dirname, "cli.ts");

/** omp's own settings when its registry can be reached (the change applies at once here), else `omp config`. */
async function settingsStore(pi: ExtensionAPI): Promise<AutoStartStore> {
	// A dynamic import on purpose: this internal path exists only inside omp, and omp's docs warn it may
	// move; a static import that fails would stop the whole extension from loading.
	try {
		// omp's loader resolves this literal specifier to its own copy; elsewhere (tests) it throws.
		const { lookup } = await import("@oh-my-pi/pi-coding-agent/config/registry");
		const handle = lookup(KEY);
		if (handle) return registryStore(handle, pi.pi.settings);
	} catch {}
	return cliStore();
}

function show(pi: ExtensionAPI, lines: string[]) {
	// Drawn and saved, never sent to the model.
	pi.sendMessage(
		{ customType: "portal", content: lines.join("\n"), display: true, excludeFromContext: true },
		{ triggerTurn: false },
	);
}

/** The QR on screen only, in an overlay that closes on any key: never in the transcript or the session file. */
async function showSecret(ctx: Context, secret: NonNullable<Output["secret"]>, lines: string[]) {
	const width = qrWidth(secret.qr);
	const rows = [...secret.qr, "", ...lines, ...(secret.code ? ["", `Code: ${secret.code}`] : []), "", "Press any key to close."];
	await ctx.ui.custom?.<void>(
		(_ui, _theme, _keys, done) => ({
			render(cols) {
				return cols < width
					? [`The terminal is ${cols} columns wide and this code needs ${width}: widen it (or zoom out).`, ...rows]
					: rows;
			},
			handleInput() {
				done(undefined);
			},
		}),
		{ overlay: true },
	);
}

/**
 * Puts `/collab` in the composer when this session doesn't share itself yet:
 * omp gives extensions no way to start sharing, and the session predates the
 * auto-start setting.
 */
async function offerShare(ctx: Context, listHosts: Omp["list"]) {
	if (ctx.mode !== "tui" || ctx.agent.kind !== "main" || !ctx.ui.setEditorText) return;
	const listed = await listHosts();
	const sid = ctx.sessionManager.getSessionId();
	if (listed.ok && listed.value.some(h => h.sessionId === sid)) return;
	if ((ctx.ui.getEditorText?.() ?? "") !== "") return;
	ctx.ui.setEditorText("/collab");
	ctx.ui.notify("Press Enter to share this session with your phone now (/collab is in the composer).", "info");
}

export interface ExtensionDeps {
	store?: (pi: ExtensionAPI) => Promise<AutoStartStore>;
	listHosts?: Omp["list"];
}

/** The extension, with its omp settings and `omp collab list` replaceable (tests). */
export function createPortalExtension(deps: ExtensionDeps = {}) {
	const listHosts = deps.listHosts ?? cliOmp.list;
	return async function portalExtension(pi: ExtensionAPI) {
		pi.setLabel("Portal");
		const store = await (deps.store ?? settingsStore)(pi);

		pi.registerCommand("portal", {
			description: "Portal: pair your phone, the host that serves it, status (pair | status | host start|stop|install|uninstall)",
			async handler(args, ctx) {
				const out = await portal(args, store, async previous =>
					ctx.hasUI
						? ctx.ui.confirm(
								"Restore collab.autoStart?",
								`Put omp's collab.autoStart back to ${previous}? New sessions then stop sharing themselves with your phone.`,
							)
						: false,
				);
				const tui = ctx.mode === "tui" && ctx.ui.custom !== undefined;
				show(
					pi,
					out.secret && !tui
						? [
								...out.lines,
								`The pairing QR needs omp's terminal UI: run /portal pair there, or in a terminal: BUN_BE_BUN=1 omp ${CLI} pair`,
							]
						: out.lines,
				);
				if (out.secret && tui)
					await showSecret(
						ctx,
						out.secret,
						out.lines.filter(l => l.startsWith("Check words")),
					);
				if (out.autoStartChanged) await offerShare(ctx, listHosts);
			},
		});

		// Only agents on a computer that can reach a phone see the tool.
		if (notifyBlocker() === undefined) {
			const z = pi.zod;
			pi.registerTool({
				name: "notify_phone",
				label: "Notify phone",
				description: DESCRIPTION,
				parameters: z.object({
					message: z.string().describe("What to tell the user: what finished, or what you need from them"),
					title: z.string().optional().describe("Optional short title; the session's title by default"),
				}),
				async execute(_id, params, _signal, _onUpdate, ctx) {
					const { text, sent } = await notifyPhone(params, { sid: ctx.sessionManager.getSessionId(), cwd: ctx.cwd });
					return { content: [{ type: "text", text }], details: { sent } };
				},
			});
		}

		// A paired computer keeps collab.autoStart on: it is what lets phones open sessions without /collab.
		pi.on("session_start", async (_event, ctx) => {
			if (ctx.agent.kind !== "main" || !loadConfig().ok) return;
			let ensured;
			try {
				ensured = await ensureAutoStart(store, false);
			} catch (e) {
				ctx.ui.notify(`Portal: couldn't turn on collab.autoStart: ${(e as Error).message}`, "warning");
				return;
			}
			if (!ensured.changed || ensured.effective !== WANTED) return;
			ctx.ui.notify(`Portal: ${autoStartLines(ensured).join(" ")}`, "info");
			await offerShare(ctx, listHosts);
		});
	};
}

export default createPortalExtension();
