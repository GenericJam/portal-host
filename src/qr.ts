/**
 * A QR code for the terminal, as `Mix.Portal.QR` draws it: black modules on
 * white whatever the theme (256-colour 16 and 231), two rows per line with the
 * upper half block, inside the 4-module quiet zone the spec asks for.
 */
import qrcode from "qrcode-generator";

export function qrLines(text: string): string[] {
	const qr = qrcode(0, "M");
	qr.addData(text, "Byte");
	qr.make();
	const n = qr.getModuleCount();
	const size = n + 8;
	const dark = (r: number, c: number) => r >= 4 && c >= 4 && r < n + 4 && c < n + 4 && qr.isDark(r - 4, c - 4);
	const colour = (d: boolean) => (d ? 16 : 231);
	const lines: string[] = [];
	for (let r = 0; r < size; r += 2) {
		let line = "";
		for (let c = 0; c < size; c++) line += `\x1b[38;5;${colour(dark(r, c))};48;5;${colour(dark(r + 1, c))}m▀`;
		lines.push(`${line}\x1b[0m`);
	}
	return lines;
}

/** The columns the code needs: a row that wraps can't be scanned. */
export function qrWidth(lines: string[]): number {
	return lines.length === 0 ? 0 : lines[0].split("▀").length - 1;
}
