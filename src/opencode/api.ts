/**
 * opencode's server API (OpenCode 2, `@opencode/cli` 2.x): the part the
 * bridge uses, by hand over `fetch`, so it runs on Node and on Bun without
 * opencode's generated client.
 *
 * Every opencode client on a computer talks to one shared background server
 * per user, which registers itself in `$XDG_STATE_HOME/opencode/service.json`
 * (`~/.local/state/opencode/service.json`): its URL and password, HTTP Basic
 * with the user `opencode`. `$PORTAL_OPENCODE_URL` names another server
 * instead, with its password in `$OPENCODE_SERVER_PASSWORD` or
 * `$OPENCODE_PASSWORD`. The password stays in this process's memory: never
 * logged, never written anywhere.
 *
 * OpenCode 1 (`opencode-ai`) has another API, without `/api/info`: it is
 * named, not spoken.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { besideConfig, writePrivate } from "../config.ts";
import { opencodeExecutable } from "../proc.ts";

export type Json = Record<string, unknown>;

export interface Endpoint {
	url: string;
	password: string;
	/** Where it came from: the service file (its id changes when the service restarts), or the environment. */
	source: "service" | "env";
	/** The service's id and pid, to tell a restarted service. */
	id?: string;
}

const MESSAGE_PAGE = 200;
const MAX_MESSAGES = 10_000;
const TIMEOUT_MS = 15_000;

/** The shared service's registration file. */
export function serviceFile(): string {
	return join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "opencode", "service.json");
}

/** opencode installed here: its executable (`$PORTAL_OPENCODE`), a server named, or the shared service registered. */
export function opencodeInstalled(): boolean {
	return opencodeExecutable() !== undefined || !!process.env.PORTAL_OPENCODE_URL || existsSync(serviceFile());
}

/** The server to talk to: `$PORTAL_OPENCODE_URL`, else the shared service's registration; undefined when neither. */
export function discover(): Endpoint | undefined {
	const url = process.env.PORTAL_OPENCODE_URL;
	if (url) {
		const password = process.env.OPENCODE_SERVER_PASSWORD || process.env.OPENCODE_PASSWORD || "";
		return { url: url.replace(/\/+$/, ""), password, source: "env" };
	}
	try {
		const info = JSON.parse(readFileSync(serviceFile(), "utf8"));
		if (typeof info?.url !== "string") return undefined;
		return {
			url: info.url.replace(/\/+$/, ""),
			password: typeof info.password === "string" ? info.password : "",
			source: "service",
			id: `${info.id ?? ""}:${info.pid ?? ""}`,
		};
	} catch {
		return undefined;
	}
}

const IDS_FILE = "opencode_ids.json";
const MAX_IDS = 200;

/**
 * The ids phones gave the opencode sessions they started (a UUID; opencode
 * makes its own, `ses_…`): phone's → opencode's, kept beside the pairing so
 * the host lists those sessions under the phone's id after a restart, and
 * `notify_phone` names them so. Not a secret.
 */
export function loadIds(): Map<string, string> {
	try {
		const json = JSON.parse(readFileSync(besideConfig(IDS_FILE), "utf8"));
		return new Map(Object.entries(json).filter((e): e is [string, string] => typeof e[1] === "string"));
	} catch {
		return new Map();
	}
}

/** Saves the newest 200. */
export function saveIds(ids: Map<string, string>): void {
	writePrivate(besideConfig(IDS_FILE), JSON.stringify(Object.fromEntries([...ids].slice(-MAX_IDS))));
}

/** A request opencode answered with an error, or couldn't be made. */
export class ApiError extends Error {
	/** The HTTP status; 0 when the server couldn't be reached. */
	status: number;
	/** opencode's name for the error (`_tag`: `CommandNotFoundError`, …), when it gave one. */
	tag: string | undefined;
	/** No answer within the 15 s a request may take: what it asked for may still happen. */
	timedOut: boolean;
	constructor(status: number, message: string, tag?: string, timedOut = false) {
		super(message);
		this.status = status;
		this.tag = tag;
		this.timedOut = timedOut;
	}
}

export type Delivery = "steer" | "queue";
export type Decision = "once" | "always" | "reject";

export class OpencodeApi {
	readonly endpoint: Endpoint;
	#auth: string;

	constructor(endpoint: Endpoint) {
		this.endpoint = endpoint;
		this.#auth = `Basic ${Buffer.from(`opencode:${endpoint.password}`).toString("base64")}`;
	}

	async request(method: string, path: string, body?: unknown): Promise<unknown> {
		let res: Response;
		let text: string;
		try {
			res = await fetch(`${this.endpoint.url}${path}`, {
				method,
				headers: {
					authorization: this.#auth,
					accept: "application/json",
					...(body === undefined ? {} : { "content-type": "application/json" }),
				},
				body: body === undefined ? undefined : JSON.stringify(body),
				signal: AbortSignal.timeout(TIMEOUT_MS),
			});
			text = await res.text();
		} catch (e) {
			const timedOut = (e as Error).name === "TimeoutError";
			throw new ApiError(
				0,
				timedOut
					? `opencode ${method} ${path.split("?")[0]}: no answer within ${TIMEOUT_MS / 1000} s`
					: `opencode's server at ${this.endpoint.url} doesn't answer (${(e as Error).message})`,
				undefined,
				timedOut,
			);
		}
		if (!res.ok) {
			let message = text.slice(0, 300);
			let tag: string | undefined;
			try {
				const json = JSON.parse(text);
				if (typeof json?.message === "string") message = json.message;
				if (typeof json?._tag === "string") tag = json._tag;
			} catch {}
			throw new ApiError(res.status, `opencode ${method} ${path.split("?")[0]}: ${res.status} ${message}`, tag);
		}
		return text === "" ? undefined : JSON.parse(text);
	}

	#data = async (path: string): Promise<unknown> => ((await this.request("GET", path)) as Json | undefined)?.data;

	/** `{version, pid, …}`; an OpenCode 1 server has no such route (404). */
	async info(): Promise<Json> {
		return (await this.request("GET", "/api/info")) as Json;
	}

	/** The newest top-level sessions, not archived. */
	async sessions(limit: number): Promise<Json[]> {
		const data = await this.#data(`/api/session?parentID=null&archived=false&order=desc&limit=${limit}`);
		return Array.isArray(data) ? data : [];
	}

	/** The ids of the sessions running now (top-level and children). */
	async active(): Promise<string[]> {
		const data = await this.#data("/api/session/active");
		return data && typeof data === "object" ? Object.keys(data) : [];
	}

	async session(id: string): Promise<Json> {
		return (await this.#data(`/api/session/${encodeURIComponent(id)}`)) as Json;
	}

	/** A session's messages, oldest first: all of them, or the newest 10,000. */
	async messages(id: string): Promise<Json[]> {
		const pages: Json[][] = [];
		let count = 0;
		let path = `/api/session/${encodeURIComponent(id)}/message?order=desc&limit=${MESSAGE_PAGE}`;
		for (;;) {
			const page = (await this.request("GET", path)) as { data?: Json[]; cursor?: { next?: string } };
			const data = page?.data ?? [];
			pages.push(data);
			count += data.length;
			const next = page?.cursor?.next;
			if (data.length < MESSAGE_PAGE || !next || count >= MAX_MESSAGES) return pages.flat().reverse();
			path = `/api/session/${encodeURIComponent(id)}/message?limit=${MESSAGE_PAGE}&cursor=${encodeURIComponent(next)}`;
		}
	}

	/** The newest `limit` messages, oldest first. */
	async latest(id: string, limit: number): Promise<Json[]> {
		const data = await this.#data(`/api/session/${encodeURIComponent(id)}/message?order=desc&limit=${limit}`);
		return Array.isArray(data) ? data.reverse() : [];
	}

	/** The prompts waiting in a session's inbox. */
	async inbox(id: string): Promise<Json[]> {
		const data = await this.#data(`/api/session/${encodeURIComponent(id)}/inbox`);
		return Array.isArray(data) ? data : [];
	}

	async create(directory: string): Promise<Json> {
		return (await this.request("POST", "/api/session", { location: { directory } })) as Json;
	}

	async prompt(id: string, text: string, files: Array<{ uri: string }>, delivery: Delivery): Promise<void> {
		await this.request("POST", `/api/session/${encodeURIComponent(id)}/prompt`, {
			text,
			...(files.length > 0 ? { files } : {}),
			delivery,
		});
	}

	/**
	 * Runs the slash command `name` with `text` as its arguments; like a
	 * prompt, returns once it is under way. False when the session's location
	 * has no such command. opencode checks: its list (`/api/command`) is empty
	 * for a location it hasn't loaded yet.
	 */
	async command(id: string, name: string, text: string, files: Array<{ uri: string }>, delivery: Delivery): Promise<boolean> {
		try {
			await this.request("POST", `/api/session/${encodeURIComponent(id)}/command`, {
				name,
				text,
				...(files.length > 0 ? { files } : {}),
				delivery,
			});
			return true;
		} catch (e) {
			if (e instanceof ApiError && e.tag === "CommandNotFoundError") return false;
			throw e;
		}
	}

	async interrupt(id: string): Promise<void> {
		await this.request("POST", `/api/session/${encodeURIComponent(id)}/interrupt?resume=false`);
	}

	async permissions(id: string): Promise<Json[]> {
		const data = await this.#data(`/api/session/${encodeURIComponent(id)}/permission`);
		return Array.isArray(data) ? data : [];
	}

	async replyPermission(sid: string, requestId: string, decision: Decision): Promise<void> {
		await this.request("POST", `/api/session/${encodeURIComponent(sid)}/permission/${encodeURIComponent(requestId)}/reply`, {
			decision,
		});
	}

	async forms(id: string): Promise<Json[]> {
		const data = await this.#data(`/api/session/${encodeURIComponent(id)}/form`);
		return Array.isArray(data) ? data : [];
	}

	async replyForm(sid: string, formId: string, answer: Json): Promise<void> {
		await this.request("POST", `/api/session/${encodeURIComponent(sid)}/form/${encodeURIComponent(formId)}/reply`, {
			answer,
		});
	}

	async cancelForm(sid: string, formId: string): Promise<void> {
		await this.request("DELETE", `/api/session/${encodeURIComponent(sid)}/form/${encodeURIComponent(formId)}`);
	}

	/**
	 * The server's events (SSE `/api/event`), each `{id, type, data, …}`, until
	 * the stream ends or `signal` aborts. Live only: the first is
	 * `server.connected`, and nothing missed before it comes again.
	 */
	async *events(signal: AbortSignal): AsyncGenerator<Json> {
		let res: Response;
		try {
			res = await fetch(`${this.endpoint.url}/api/event`, {
				headers: { authorization: this.#auth, accept: "text/event-stream" },
				signal,
			});
		} catch (e) {
			throw new ApiError(0, `opencode's server at ${this.endpoint.url} doesn't answer (${(e as Error).message})`);
		}
		if (!res.ok || !res.body) throw new ApiError(res.status, `opencode's events: ${res.status}`);
		const decoder = new TextDecoder();
		let buffer = "";
		for await (const bytes of res.body) {
			buffer += decoder.decode(bytes, { stream: true });
			let end: number;
			while ((end = buffer.indexOf("\n\n")) >= 0) {
				const block = buffer.slice(0, end);
				buffer = buffer.slice(end + 2);
				const data = block
					.split("\n")
					.filter(line => line.startsWith("data:"))
					.map(line => line.slice(line.startsWith("data: ") ? 6 : 5))
					.join("\n");
				if (data === "") continue;
				try {
					const event = JSON.parse(data);
					if (event && typeof event === "object" && typeof event.type === "string") yield event;
				} catch {}
			}
		}
	}
}
