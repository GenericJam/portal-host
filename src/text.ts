/**
 * Text helpers that match the Elixir host's: base64url, Elixir's
 * `URI.encode_query` / `decode_query` (www-form), and lengths in graphemes
 * (Elixir's `String.length/1` and `String.slice/3` count graphemes).
 */

export function b64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64url");
}

/** Strict unpadded base64url, as Elixir's `Base.url_decode64(text, padding: false)`. */
export function unb64(text: string): Uint8Array | undefined {
	if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) return undefined;
	return new Uint8Array(Buffer.from(text, "base64url"));
}

const UNRESERVED = /[A-Za-z0-9\-._~]/;

/** Elixir's `URI.encode_www_form/1`: unreserved characters kept, space as `+`, the rest %XX. */
export function encodeWwwForm(text: string): string {
	let out = "";
	for (const byte of Buffer.from(text, "utf8")) {
		const ch = String.fromCharCode(byte);
		if (byte < 0x80 && UNRESERVED.test(ch)) out += ch;
		else if (byte === 0x20) out += "+";
		else out += `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
	}
	return out;
}

/** Elixir's `URI.encode_query/1` for a list of pairs. */
export function encodeQuery(pairs: Array<[string, string]>): string {
	return pairs.map(([k, v]) => `${encodeWwwForm(k)}=${encodeWwwForm(v)}`).join("&");
}

function decodeWwwForm(text: string): string {
	return decodeURIComponent(text.replace(/\+/g, " "));
}

/** Every `key=value` pair of a query, in order (`URI.query_decoder/1`). */
export function decodeQuery(query: string): Array<[string, string]> {
	if (query === "") return [];
	return query.split("&").map(part => {
		const i = part.indexOf("=");
		return i < 0 ? [decodeWwwForm(part), ""] : [decodeWwwForm(part.slice(0, i)), decodeWwwForm(part.slice(i + 1))];
	});
}

const segmenter = new Intl.Segmenter("en", { granularity: "grapheme" });

export function graphemes(text: string): string[] {
	return Array.from(segmenter.segment(text), s => s.segment);
}

/** At most `max` graphemes, the last one `…` when it was longer. */
export function clip(text: string, max: number): string {
	const g = graphemes(text);
	return g.length > max ? `${g.slice(0, max - 1).join("")}…` : text;
}

/** No control characters but line breaks, no format (direction) characters, valid UTF-16, trimmed, at most `max` graphemes. */
export function clean(text: string, max: number): string {
	return clip(
		text
			.toWellFormed()
			.replace(/[^\n\P{Cc}]|\p{Cf}/gu, "")
			.trim(),
		max,
	);
}

/** A path's last segment, as Elixir's `Path.basename/1` (trailing slashes ignored). */
export function basename(path: string): string {
	const trimmed = path.replace(/\/+$/, "");
	const i = trimmed.lastIndexOf("/");
	return i < 0 ? trimmed : trimmed.slice(i + 1);
}
