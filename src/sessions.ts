/**
 * The sessions saved on this computer, newest first, that the host offers
 * the phones for resuming, and the folders they ran in, where a phone may
 * start a new session (`Mix.Portal.Sessions`).
 *
 * omp and pi save sessions the same way: a top-level
 * `<sessions dir>/<project>/<time>_<id>.jsonl`, read from its first 64 KiB.
 * omp's starts with a title slot, then the session header (`id`, `cwd`); pi's
 * starts with the header, and its name is the last `session_info` entry,
 * looked for in the last 64 KiB too. A session without a title shows its first
 * user message.
 *
 * omp's sessions are in `$PORTAL_OMP_SESSIONS`, else
 * `$PI_CODING_AGENT_DIR/sessions`, else `~/.omp/agent/sessions`; pi's in
 * `$PORTAL_PI_SESSIONS`, else pi's own `$PI_CODING_AGENT_SESSION_DIR`, its
 * `sessionDir` setting, or `<agent dir>/sessions`, the agent dir being
 * `$PI_CODING_AGENT_DIR` or `~/.pi/agent`. Both agents read that variable, so
 * with it set they share one directory, and each keeps its own files.
 */
import { closeSync, fstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type AgentName, isSid } from "./directory.ts";
import { clip } from "./text.ts";

const HEAD_BYTES = 65_536;
const MAX_TITLE = 120;
const MAX_FOLDER_FILES = 500;

export interface Entry {
	sid: string;
	title: string | null;
	cwd: string;
	modified: number;
	/** The session file. */
	path: string;
	/** Who wrote it, by its first line: omp's files start with a title slot. */
	kind: AgentName;
}

export interface FolderUse {
	path: string;
	used: number;
}

/** What each file read held, by path, with the mtime it was read at. */
export type Catalog = Map<string, { mtime: number; entry: Entry | undefined }>;

const expandHome = (path: string) => (path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path);

export function ompSessionsDir(): string {
	if (process.env.PORTAL_OMP_SESSIONS) return process.env.PORTAL_OMP_SESSIONS;
	if (process.env.PI_CODING_AGENT_DIR) return join(expandHome(process.env.PI_CODING_AGENT_DIR), "sessions");
	return join(homedir(), ".omp", "agent", "sessions");
}

/** pi's agent directory: `$PI_CODING_AGENT_DIR`, else `~/.pi/agent`. */
export function piAgentDir(): string {
	return expandHome(process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"));
}

export function piSessionsDir(): string {
	if (process.env.PORTAL_PI_SESSIONS) return process.env.PORTAL_PI_SESSIONS;
	if (process.env.PI_CODING_AGENT_SESSION_DIR) return expandHome(process.env.PI_CODING_AGENT_SESSION_DIR);
	const agentDir = piAgentDir();
	try {
		const dir = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"))?.sessionDir;
		if (typeof dir === "string" && dir.trim() !== "") {
			const path = expandHome(dir.trim());
			return isAbsolute(path) ? path : resolve(agentDir, path);
		}
	} catch {}
	return join(agentDir, "sessions");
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
 * files looked at. With `only`, sessions another agent wrote are left out
 * (omp and pi saving into one directory).
 */
export function newest(
	n: number,
	m: number,
	exclude: Set<string>,
	catalog: Catalog = new Map(),
	root = ompSessionsDir(),
	only?: AgentName,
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
		if (entry && (only === undefined || entry.kind === only)) {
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

/** True when a session file for `sid` is saved here: omp and pi name it `<time>_<sid>.jsonl` (a time without `_`). */
export function known(sid: string, root = ompSessionsDir()): boolean {
	if (!isSid(sid)) throw new Error("not a session id");
	let projects: string[];
	try {
		projects = readdirSync(root);
	} catch {
		return false;
	}
	const suffix = `_${sid}.jsonl`;
	// The time before the sid has no `_`: `ses_X` isn't the session whose id ends in `_ses_X`.
	const named = (name: string) => name.endsWith(suffix) && !name.slice(0, -suffix.length).includes("_");
	return projects.some(project => {
		try {
			return readdirSync(join(root, project)).some(named);
		} catch {
			return false;
		}
	});
}

// The first 64 KiB, and the last 64 KiB when the file is longer (`tail`, its first line cut).
function ends(path: string): { head: string; tail: string } | undefined {
	let fd: number | undefined;
	try {
		fd = openSync(path, "r");
		const buf = Buffer.alloc(HEAD_BYTES);
		const size = readSync(fd, buf, 0, HEAD_BYTES, 0);
		const head = buf.subarray(0, size).toString("utf8");
		const total = fstatSync(fd).size;
		if (total <= HEAD_BYTES) return { head, tail: "" };
		const got = readSync(fd, buf, 0, HEAD_BYTES, Math.max(HEAD_BYTES, total - HEAD_BYTES));
		const tail = buf.subarray(0, got).toString("utf8");
		return { head, tail: tail.slice(tail.indexOf("\n") + 1) };
	} catch {
		return undefined;
	} finally {
		if (fd !== undefined) closeSync(fd);
	}
}

function parse(line: string): Record<string, unknown> | undefined {
	try {
		const json = JSON.parse(line);
		return json && typeof json === "object" ? json : undefined;
	} catch {
		return undefined;
	}
}

// pi's name: the last `session_info` entry's (cleared when empty).
function sessionInfoName(lines: string[], name: string | null | undefined): string | null | undefined {
	for (const line of lines) {
		if (!line.includes('"session_info"')) continue;
		const json = parse(line);
		if (json?.type === "session_info") name = typeof json.name === "string" ? oneLine(json.name) : null;
	}
	return name;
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

// omp: the title slot comes first, then the session header, then entries:
// stop at the header when the slot had a title, else at the first user
// message. pi: the header comes first; the name is the last session_info.
function read(path: string, mtime: number): Entry | undefined {
	const content = ends(path);
	if (content === undefined) return undefined;
	const lines = content.head.split("\n");
	const kind: AgentName = parse(lines[0] ?? "")?.type === "title" ? "omp" : "pi";
	let title: string | null | undefined;
	let first: string | null | undefined;
	let sid: unknown;
	let cwd: unknown;
	if (kind === "pi") {
		title = sessionInfoName(content.tail.split("\n"), sessionInfoName(lines, undefined));
	}
	for (const line of lines) {
		const json = parse(line);
		if (kind === "omp" && json?.type === "title" && typeof json.title === "string") title = oneLine(json.title);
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
	return { sid, title: title ?? first ?? null, cwd, modified: mtime * 1000, path, kind };
}
