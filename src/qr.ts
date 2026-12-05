/**
 * A QR code for the terminal, as `Mix.Portal.QR` draws it: black modules on
 * white whatever the theme (256-colour 16 and 231), two rows per line with the
 * upper half block, inside the 4-module quiet zone the spec asks for.
 */
import qrcode from "qrcode-generator";

/** One line's cells of the same colours: `top` and `bottom` dark or not, `n` columns. */
export interface Run {
	top: boolean;
	bottom: boolean;
	n: number;
}

/** The code's lines, two module rows each, as runs of upper half blocks (`▀`: `top` the foreground). */
export function qrRuns(text: string): Run[][] {
	const qr = qrcode(0, "M");
	qr.addData(text, "Byte");
	qr.make();
	const n = qr.getModuleCount();
	const size = n + 8;
	const dark = (r: number, c: number) => r >= 4 && c >= 4 && r < n + 4 && c < n + 4 && qr.isDark(r - 4, c - 4);
	const lines: Run[][] = [];
	for (let r = 0; r < size; r += 2) {
		const runs: Run[] = [];
		for (let c = 0; c < size; c++) {
			const top = dark(r, c);
			const bottom = dark(r + 1, c);
			const last = runs.at(-1);
			if (last && last.top === top && last.bottom === bottom) last.n++;
			else runs.push({ top, bottom, n: 1 });
		}
		lines.push(runs);
	}
	return lines;
}

/** The lines of `qrRuns`, in 256-colour escapes. */
export function qrLines(lines: Run[][]): string[] {
	const colour = (d: boolean) => (d ? 16 : 231);
	return lines.map(
		runs => `${runs.map(r => `\x1b[38;5;${colour(r.top)};48;5;${colour(r.bottom)}m${"▀".repeat(r.n)}`).join("")}\x1b[0m`,
	);
}

/** The columns the code needs: a row that wraps can't be scanned. */
export function qrWidth(lines: string[]): number {
	return lines.length === 0 ? 0 : lines[0].split("▀").length - 1;
}
