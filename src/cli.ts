/**
 * `/portal` in a terminal, for machines without an agent's TUI at hand:
 *
 *     BUN_BE_BUN=1 omp <package>/src/cli.ts pair [--text] …     (or: node <package>/src/cli.ts …)
 *     BUN_BE_BUN=1 omp <package>/src/cli.ts status
 *     BUN_BE_BUN=1 omp <package>/src/cli.ts host start|stop|install|uninstall
 *
 * It changes omp's settings with `omp config` (the default profile), when omp is installed.
 */
import { createInterface } from "node:readline/promises";
import { cliStore } from "./autostart.ts";
import { portal } from "./commands.ts";
import { ompExecutable } from "./proc.ts";
import { qrWidth } from "./qr.ts";

const args = process.argv.slice(2).map(a => (/[\s"'\\]/.test(a) ? JSON.stringify(a) : a));
const out = await portal(args.join(" "), ompExecutable() ? cliStore() : undefined, async previous => {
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
