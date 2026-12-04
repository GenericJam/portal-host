/**
 * `/portal` in a terminal, for machines without omp's TUI at hand:
 *
 *     BUN_BE_BUN=1 omp <plugin>/src/cli.ts pair [--text] …
 *     BUN_BE_BUN=1 omp <plugin>/src/cli.ts status
 *     BUN_BE_BUN=1 omp <plugin>/src/cli.ts host start|stop|install|uninstall
 *
 * It changes omp's settings with `omp config` (the default profile).
 */
import { createInterface } from "node:readline/promises";
import { cliStore } from "./autostart.ts";
import { portal } from "./commands.ts";
import { qrWidth } from "./qr.ts";

const args = process.argv.slice(2).map(a => (/[\s"'\\]/.test(a) ? JSON.stringify(a) : a));
const out = await portal(args.join(" "), cliStore(), async previous => {
	if (!process.stdin.isTTY) return false;
	const rl = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await rl.question(`Put omp's collab.autoStart back to ${previous}? [y/N] `);
	rl.close();
	return /^y/i.test(answer.trim());
});

if (out.secret) {
	const width = qrWidth(out.secret.qr);
	const columns = process.stdout.columns;
	if (columns && columns < width)
		console.log(`The terminal is ${columns} columns wide and this code needs ${width}: widen it (or zoom out).`);
	console.log(out.secret.qr.join("\n"));
	if (out.secret.code) console.log(`Code: ${out.secret.code}`);
}
console.log(out.lines.join("\n"));
