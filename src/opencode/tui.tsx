/**
 * Portal for opencode, the terminal part of the plugin: `/portal` (pairing,
 * status, the host), as in omp and pi. Its answer shows in a dialog; the
 * pairing QR only in a dialog of its own, drawn cell by cell, black on white
 * whatever the theme: never in the session, never sent to the model.
 */
import { cliStore } from "../autostart.ts";
import { type Output, portal } from "../commands.ts";
import { ompExecutable } from "../proc.ts";
import { goneDaemon } from "../service.ts";
import type { TuiContext, TuiPlugin } from "./plugin-api.ts";

const DARK = "#000000";
const LIGHT = "#ffffff";
// The dialog sizes' columns, less their padding.
const SIZES = [
	["medium", 56],
	["large", 84],
	["xlarge", 112],
] as const;

/** The QR, with the check words, then (once closed) the rest of what pairing said. */
function showSecret(ctx: TuiContext, secret: NonNullable<Output["secret"]>, all: string[]) {
	const lines = all.filter(l => l.startsWith("Check words"));
	let closed = false;
	// Once, and after the QR's dialog is gone: a dialog shown while one closes closes too, and again.
	const rest = () => {
		if (closed) return;
		closed = true;
		setTimeout(() => void ctx.ui.dialog.alert({ title: "Portal", message: all.join("\n") }), 0);
	};
	const width = secret.runs[0]?.reduce((n, r) => n + r.n, 0) ?? 0;
	const size = SIZES.find(([, cols]) => cols >= width);
	const cols = process.stdout.columns ?? 0;
	if (!size || (cols > 0 && cols < width + 4)) {
		void ctx.ui.dialog.alert({
			title: "Portal",
			message: `The terminal is ${cols} columns wide and the pairing code needs ${width + 4}: widen it (or zoom out), then /portal pair again.\n\n${all.join("\n")}`,
		});
		return;
	}
	ctx.ui.dialog.show(
		() => (
			<box flexDirection="column">
				{secret.runs.map(runs => (
					<text>
						{runs.map(r => (
							<span style={{ fg: r.top ? DARK : LIGHT, bg: r.bottom ? DARK : LIGHT }}>{"▀".repeat(r.n)}</span>
						))}
					</text>
				))}
				<text> </text>
				{[...lines, ...(secret.code ? ["", `Code: ${secret.code}`] : []), "", "Esc closes this."].map(line => (
					<text>{line}</text>
				))}
			</box>
		),
		rest,
	);
	ctx.ui.dialog.set({ size: size[0], centered: true });
}

const plugin: TuiPlugin = {
	id: "portal.tui",
	setup(ctx) {
		// opencode installs each version of a plugin in a directory of its own: an update leaves the host on the old one.
		if (goneDaemon()) {
			ctx.ui.toast.show({
				message: "Portal: the host's login service runs a copy of Portal an update removed: run /portal host install.",
				variant: "warning",
			});
		}
		ctx.keymap.layer(() => ({
			mode: "global",
			commands: [
				{
					id: "portal.command",
					title: "Portal: pair your phone, status, the host (pair | status | host start|stop|install|uninstall)",
					palette: true,
					slash: { name: "portal", arguments: true },
					async run(input) {
						const store = ompExecutable() ? cliStore() : undefined;
						const out = await portal(
							input ?? "",
							store,
							async previous =>
								(await ctx.ui.dialog.confirm({
									title: "Restore collab.autoStart?",
									message: `Put omp's collab.autoStart back to ${previous}? New omp sessions then stop sharing themselves with your phone.`,
								})) === true,
						);
						if (out.secret) {
							showSecret(ctx, out.secret, out.lines);
							return;
						}
						await ctx.ui.dialog.alert({ title: "Portal", message: out.lines.join("\n") });
					},
				},
			],
		}));
	},
};

export default plugin;
