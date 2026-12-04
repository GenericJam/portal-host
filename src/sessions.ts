/**
 * The omp sessions saved on this computer, newest first, that the host offers
 * the phones for resuming, and the folders they ran in, where a phone may
 * start a new session (`Mix.Portal.Sessions`).
 *
 * A session is a top-level `<sessions dir>/<project>/<file>.jsonl`, read from
 * its first 64 KiB: the title slot, the session header (`id`, `cwd`), and for
 * a session without a title its first user message. The sessions directory is
 * `$PORTAL_OMP_SESSIONS`, else `$PI_CODING_AGENT_DIR/sessions`, else
 * `~/.omp/agent/sessions`.
 */
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isSid } from "./directory.ts";
import { clip } from "./text.ts";

const HEAD_BYTES = 65_536;
const MAX_TITLE = 120;
const MAX_FOLDER_FILES = 500;

export interface Entry {
	sid: string;
	title: string | null;
	cwd: string;
	modified: number;
}

export interface FolderUse {
	path: string;
	used: number;
}

/** What each file read held, by path, with the mtime it was read at. */
export type Catalog = Map<string, { mtime: number; entry: Entry | undefined }>;

export function sessionsDir(): string {
	if (process.env.PORTAL_OMP_SESSIONS) return process.env.PORTAL_OMP_SESSIONS;
	if (process.env.PI_CODING_AGENT_DIR) return join(process.env.PI_CODING_AGENT_DIR, "sessions");
	return join(homedir(), ".omp", "agent", "sessions");
}

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

// A missing sessions directory lists nothing. mtimes in seconds, as Elixir's posix stat.
function files(root: string): Array<{ path: string; mtime: number }> {
	const found: Array<{ path: string; mtime: number }> = [];
	let projects: string[];
	try {
		projects = readdirSync(root);
	} catch {
		return found;
	}
	for (const project of projects) {
		const dir = join(root, project);
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const path = join(dir, name);
			try {
				const stat = statSync(path);
				if (stat.isFile()) found.push({ path, mtime: Math.floor(stat.mtimeMs / 1000) });
			} catch {}
		}
	}
	return found;
}

/**
 * The `n` newest sessions whose id isn't in `exclude`, and the `m` folders of
 * the newest sessions (shared or not; directories that still exist, newest
 * use first, looked for in the newest 500 files). A file is read again only
 * when its mtime changed since `catalog`; the catalog returned holds only the
 * files looked at.
 */
export function newest(
	n: number,
	m: number,
	exclude: Set<string>,
	catalog: Catalog = new Map(),
	root = sessionsDir(),
): { entries: Entry[]; folders: FolderUse[]; catalog: Catalog } {
	const entries: Entry[] = [];
	const folders: FolderUse[] = [];
	const cwds = new Set<string>();
	const seen: Catalog = new Map();
	const sorted = files(root).sort((a, b) => b.mtime - a.mtime);
	for (const { path, mtime } of sorted) {
		const cached = catalog.get(path);
		const entry = cached && cached.mtime === mtime ? cached.entry : read(path, mtime);
		seen.set(path, { mtime, entry });
		if (entry) {
			if (entries.length < n && !exclude.has(entry.sid)) entries.push(entry);
			if (folders.length < m && !cwds.has(entry.cwd)) {
				cwds.add(entry.cwd);
				if (isDir(entry.cwd)) folders.push({ path: entry.cwd, used: entry.modified });
			}
		}
		const foldersDone = folders.length >= m || seen.size >= MAX_FOLDER_FILES;
		if (entries.length >= n && foldersDone) break;
	}
	return { entries, folders, catalog: seen };
}

/** True when a session file for `sid` is saved here: omp names it `<time>_<sid>.jsonl`. */
export function known(sid: string, root = sessionsDir()): boolean {
	if (!isSid(sid)) throw new Error("not a session id");
	let projects: string[];
	try {
		projects = readdirSync(root);
	} catch {
		return false;
	}
	const suffix = `_${sid}.jsonl`;
	return projects.some(project => {
		try {
			return readdirSync(join(root, project)).some(name => name.endsWith(suffix));
		} catch {
			return false;
		}
	});
}

function head(path: string): string | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(HEAD_BYTES);
		const size = readSync(fd, buf, 0, HEAD_BYTES, 0);
		return buf.subarray(0, size).toString("utf8");
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function text(content: unknown): string {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		for (const part of content) if (part?.type === "text" && typeof part.text === "string") return part.text;
	}
	return "";
}

// The first non-blank line, bounded; null when there is none.
function oneLine(value: string): string | null {
	const line = (value.split("\n").find(l => l.trim() !== "") ?? "").trim();
	return line === "" ? null : clip(line, MAX_TITLE);
}

// The title slot comes first, then the session header, then entries: stop at
// the header when the slot had a title, else at the first user message.
function read(path: string, mtime: number): Entry | undefined {
	const content = head(path);
	if (content === undefined) return undefined;
	let title: string | null | undefined;
	let first: string | null | undefined;
	let sid: unknown;
	let cwd: unknown;
	for (const line of content.split("\n")) {
		let json: Record<string, unknown> | undefined;
		try {
			json = JSON.parse(line);
		} catch {}
		if (json?.type === "title" && typeof json.title === "string") title = oneLine(json.title);
		else if (json?.type === "session" && typeof json.id === "string" && typeof json.cwd === "string") {
			sid = json.id;
			cwd = json.cwd;
		} else if (json?.type === "message") {
			const message = json.message as Record<string, unknown> | undefined;
			if (message?.role === "user" && first === undefined) first = oneLine(text(message.content));
		}
		if (sid !== undefined && (title != null || first != null)) break;
	}
	if (!isSid(sid) || typeof cwd !== "string") return undefined;
	return { sid, title: title ?? first ?? null, cwd, modified: mtime * 1000 };
}
