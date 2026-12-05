/**
 * opencode's sessions, hosted by the directory host: OpenCode 2 runs every
 * session in its shared background server, so a phone needs no opencode
 * process of its own. For each session a phone may open, the bridge hosts an
 * omp Collab room (`pi/collab.ts`, as for pi) on the pi relay, and drives the
 * session through the server's API (`api.ts`): its history from
 * `GET /api/session/{id}/message`, its live run from the one event stream
 * (`/api/event`), prompts, aborts and answers back over HTTP.
 *
 * - A room is opened for each top-level session running now, and for each
 *   one a phone resumes or starts; one with no guest, idle and asking
 *   nothing, closes after 10 minutes. A deleted or archived session's room
 *   says `bye`.
 * - A subagent's session (one with a parent) has no room: its permission
 *   requests and forms are asked in its top-level session's room.
 * - Permission requests go to the phones as a select, forms field by field
 *   (`translate.ts`); an answer given elsewhere (the terminal) withdraws the
 *   question (`ui-request-end`).
 * - A prompt that names one of opencode's slash commands (`/name args`:
 *   its own, `/init`, `/review`…, and the user's) runs that command
 *   (`POST /api/session/{id}/command`), as typed in opencode's terminal;
 *   an unknown `/word` goes to the model. A failure is a notice.
 * - Notices: `done` when a top-level session's run ends (but by the user's
 *   own interrupt), `input` when it starts waiting for an answer.
 * - The phone names a new session by its own UUID; opencode makes its own
 *   ids (`ses_…`). The bridge lists such a session under the phone's id for
 *   as long as it runs.
 *
 * Only OpenCode 2 is spoken: a server without `/api/info`, or of another
 * major version, is named in the listing's error instead.
 */
import { statSync } from "node:fs";
import type { OmpHost } from "../directory.ts";
import type { Link } from "../link.ts";
import type { Result } from "../omp.ts";
import type { PiEntry } from "../pi/api.ts";
import { CollabHost, piRelay, slashCommand } from "../pi/collab.ts";
import { opencodeExecutable, run, sleep } from "../proc.ts";
import type { FolderUse } from "../sessions.ts";
import type { SocketFactory } from "../socket.ts";
import { ApiError, type Delivery, type Json, OpencodeApi, discover, loadIds, saveIds, serviceFile } from "./api.ts";
import {
	type Answered,
	Stream,
	entries,
	fieldAsk,
	mergeMessages,
	permissionDecision,
	permissionQuestion,
	shown,
} from "./translate.ts";

const IDLE_MS = 10 * 60_000;
const LATEST = 50;
const START_SERVICE_MS = 60_000;
const VERSION_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 30_000;
const NOTICE_MS = 60_000;
const MAX_NOTICES = 20;

export type Log = (level: "info" | "warn" | "error", text: string) => void;

export interface BridgeOptions {
	log: Log;
	relay?: string;
	openSocket?: SocketFactory;
	monotonic?: () => number;
}

export interface SavedSession {
	sid: string;
	title: string | null;
	cwd: string;
	modified: number;
	path: string;
	kind: "opencode";
}

type NoticeKind = "done" | "input";

const obj = (value: unknown): Json => (value && typeof value === "object" && !Array.isArray(value) ? (value as Json) : {});
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function isDir(path: string): boolean {
	try {
		return statSync(path).isDirectory();
	} catch {
		return false;
	}
}

const V2 =
	"Portal speaks OpenCode 2 (npm @opencode/cli): update opencode (npm i -g @opencode/cli, or opencode upgrade) for your phone to see its sessions.";

/** One session's room. */
class Room {
	readonly sid: string;
	host!: CollabHost;
	info: Json;
	messages: Json[];
	branch: PiEntry[];
	stream = new Stream();
	busy: boolean;
	queued = 0;
	touched: number;
	/** Questions put to the phones, by permission or form id: withdraws each. */
	asked = new Map<string, () => void>();
	/** The guests' prompts, sent one after another so they arrive in order. */
	sending: Promise<void> = Promise.resolve();
	refreshing = false;
	again: "no" | "yes" | "resync" = "no";
	closed = false;

	constructor(sid: string, info: Json, messages: Json[], busy: boolean, now: number) {
		this.sid = sid;
		this.info = info;
		this.messages = messages;
		this.branch = entries(messages);
		this.busy = busy;
		this.touched = now;
		const last = messages.at(-1);
		if (last) this.stream.seed(last);
	}

	get title(): string | null {
		const title = str(this.info.title);
		return title && title.trim() !== "" ? title : null;
	}

	get cwd(): string {
		return str(obj(this.info.location).directory) ?? "";
	}

	/** The model of the newest assistant message or model switch. */
	get model(): { provider: string; id: string } | undefined {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const m = this.messages[i];
			if (m.type !== "assistant" && m.type !== "model-switched") continue;
			const model = obj(m.model);
			if (typeof model.providerID === "string" && typeof model.id === "string") {
				return { provider: model.providerID, id: model.id };
			}
		}
		return undefined;
	}
}

export class OpencodeBridge {
	#opts: BridgeOptions;
	#now: () => number;
	#api?: OpencodeApi;
	/** Why the server can't be used, when it can't: the listing's error. */
	#error?: string;
	#loop?: AbortController;
	#stopped = false;
	#rooms = new Map<string, Room>();
	#opening = new Map<string, Promise<Result<Room>>>();
	/** Each session's parent (null: top-level), as learnt. */
	#parents = new Map<string, string | null>();
	/** The phone's id of a session it started → opencode's, and back (kept beside the pairing: `loadIds`). */
	#byPhone: Map<string, string>;
	#toPhone: Map<string, string>;
	/** The requests (permissions, forms) each top-level session waits on. */
	#waiting = new Map<string, Set<string>>();
	#notices: Array<{ kind: NoticeKind; host: OmpHost; at: number }> = [];
	#serviceStarted = -Infinity;
	/** Whether a look found no server yet this run: the first starts it. */
	#looked = false;
	/** Bumped by each event that changes a run or a question: a look read while one came in is stale. */
	#epoch = 0;
	#versionChecked?: { at: number; version: string };
	#logged = new Set<string>();

	constructor(opts: BridgeOptions) {
		this.#opts = opts;
		this.#now = opts.monotonic ?? (() => performance.now());
		this.#byPhone = loadIds();
		this.#toPhone = new Map([...this.#byPhone].map(([phone, sid]) => [sid, phone]));
	}

	#log(level: "info" | "warn" | "error", text: string, once = false) {
		if (once) {
			if (this.#logged.has(text)) return;
			this.#logged.add(text);
		}
		this.#opts.log(level, `Portal host: opencode: ${text}`);
	}

	/** Closes every room (`bye`) and the event stream. */
	stop(): void {
		this.#stopped = true;
		this.#loop?.abort();
		for (const room of this.#rooms.values()) this.#close(room, "the computer's Portal host stopped");
	}

	// ── the server ──

	/**
	 * The server, checked: OpenCode 2, answering with this password. `start`:
	 * a phone asked for an opencode session, so a shared service that isn't
	 * running is started.
	 */
	async #connect(start = false): Promise<Result<OpencodeApi>> {
		const endpoint = discover();
		if (!endpoint) return { ok: false, error: await this.#noServer(start) };
		if (this.#api && this.#api.endpoint.url === endpoint.url && this.#api.endpoint.id === endpoint.id) {
			return this.#error ? { ok: false, error: this.#error } : { ok: true, value: this.#api };
		}
		const api = new OpencodeApi(endpoint);
		let info: Json;
		try {
			info = await api.info();
		} catch (e) {
			const status = e instanceof ApiError ? e.status : 0;
			if (status === 0 && endpoint.source === "service") return { ok: false, error: await this.#noServer(start) };
			if (status === 401) return { ok: false, error: `opencode's server at ${endpoint.url} refused the password.` };
			if (status === 404) return { ok: false, error: `The opencode server at ${endpoint.url} is OpenCode 1. ${V2}` };
			return { ok: false, error: (e as Error).message };
		}
		const version = str(info.version) ?? "";
		this.#api = api;
		if (!/^2\./.test(version)) {
			this.#error = `The opencode server at ${endpoint.url} is version ${version || "unknown"}. ${V2}`;
			this.#log("warn", this.#error, true);
			return { ok: false, error: this.#error };
		}
		this.#error = undefined;
		this.#log("info", `talking to opencode ${version} at ${endpoint.url}`);
		this.#listen(api);
		return { ok: true, value: api };
	}

	/**
	 * No server answers: an OpenCode 1 is named; an OpenCode 2 gets its shared
	 * service started (`opencode service start`): at the host's first look
	 * (once a run, so a computer with only opencode isn't left with nothing to
	 * list), and when a phone asks for one of its sessions (`start`), at most
	 * once a minute. Later looks never start it: a user who stopped it keeps it
	 * off until the host starts again.
	 */
	async #noServer(start: boolean): Promise<string> {
		if (process.env.PORTAL_OPENCODE_URL) return `opencode's server at ${process.env.PORTAL_OPENCODE_URL} doesn't answer.`;
		const exe = opencodeExecutable();
		if (!exe) return `opencode's background server isn't running (${serviceFile()} isn't there).`;
		// Asked again every 5 minutes: an upgrade from OpenCode 1 is noticed.
		if (!this.#versionChecked || this.#now() - this.#versionChecked.at > VERSION_MS) {
			let version = "";
			try {
				version = (await run(exe, ["--version"], { timeoutMs: 10_000 })).out.trim();
			} catch {}
			this.#versionChecked = { at: this.#now(), version };
		}
		const { version } = this.#versionChecked;
		if (/^(opencode )?v?1\./.test(version)) return `This computer has OpenCode 1 (${version}). ${V2}`;
		const first = !this.#looked;
		this.#looked = true;
		if (!start && !first) {
			return "opencode's background server isn't running: run opencode on the computer (or opencode service start) for your phone to see its sessions.";
		}
		if (this.#now() - this.#serviceStarted >= START_SERVICE_MS) {
			this.#serviceStarted = this.#now();
			this.#log("info", "starting opencode's background server (opencode service start)");
			void run(exe, ["service", "start"], { merge: true, timeoutMs: 60_000 }).then(
				r => r.code !== 0 && this.#log("warn", `opencode service start failed (${r.code})`, true),
				e => this.#log("warn", `opencode service start: ${(e as Error).message}`, true),
			);
		}
		return "opencode's background server isn't running: starting it (opencode service start); try again in a moment.";
	}

	// One event stream per server, read until it ends, then again (a server restarted is found again).
	#listen(api: OpencodeApi) {
		this.#loop?.abort();
		const loop = new AbortController();
		this.#loop = loop;
		void (async () => {
			let backoff = 1000;
			while (!loop.signal.aborted && this.#api === api) {
				try {
					for await (const event of api.events(loop.signal)) {
						backoff = 1000;
						this.#onEvent(event);
					}
				} catch (e) {
					if (loop.signal.aborted) return;
					this.#log("warn", `the event stream stopped: ${(e as Error).message}`, true);
				}
				if (loop.signal.aborted) return;
				await sleep(backoff);
				backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
				const now = discover();
				if (now?.url !== api.endpoint.url || now?.id !== api.endpoint.id) {
					// Another server now (the service restarted): the next look connects to it.
					if (this.#api === api) this.#api = undefined;
					await this.#connect();
					return;
				}
			}
		})();
	}

	// ── events ──

	#onEvent(event: Json) {
		const data = obj(event.data);
		if (/^(permission|form|session\.execution)\./.test(String(event.type))) this.#epoch++;
		if (event.type === "server.connected") {
			// Live only: what happened while it was away is read again.
			for (const room of this.#rooms.values()) {
				void this.#refresh(room, true);
				void this.#syncPending(room);
			}
			return;
		}
		if (event.type === "session.created") {
			const sid = str(data.sessionID);
			if (sid) this.#parents.set(sid, str(data.parentID) ?? null);
			return;
		}
		if (event.type === "permission.asked" || event.type === "form.created") {
			const request = event.type === "form.created" ? obj(data.form) : data;
			void this.#asked(event.type === "form.created" ? "form" : "permission", request);
			return;
		}
		if (event.type === "permission.replied" || event.type === "form.replied" || event.type === "form.cancelled") {
			const id = str(event.type === "permission.replied" ? data.requestID : data.id);
			const sid = str(data.sessionID);
			if (id && sid) void this.#settled(sid, id);
			return;
		}
		const sid = str(data.sessionID);
		if (!sid) return;
		if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(String(event.type))) {
			if (event.type !== "session.execution.interrupted" || data.reason !== "user") void this.#done(sid);
		}
		const room = this.#rooms.get(sid);
		if (!room) return;
		room.touched = this.#now();
		for (const out of room.stream.on(event)) room.host.event(out);
		switch (event.type) {
			case "session.execution.started":
				room.busy = true;
				room.host.stateSoon();
				return;
			case "session.execution.succeeded":
			case "session.execution.failed":
			case "session.execution.interrupted":
				room.busy = false;
				room.host.stateSoon();
				void this.#refresh(room);
				return;
			case "session.renamed":
				room.info = { ...room.info, title: data.title };
				room.host.stateSoon();
				return;
			case "session.revert.committed":
				void this.#refresh(room, true);
				return;
			case "session.deleted":
				this.#close(room, "the session was deleted");
				return;
			case "session.archived":
				this.#close(room, "the session was archived");
				return;
			case "session.step.ended":
			case "session.step.failed":
			case "session.model.selected":
			case "session.compaction.ended":
			case "session.inbox.enqueued":
			case "session.inbox.delivered":
			case "session.inbox.cancelled":
			case "session.inbox.delivery.changed":
				void this.#refresh(room);
		}
	}

	/** The top-level session `sid` belongs to (itself when it has no parent). */
	async #rootOf(sid: string, api = this.#api): Promise<string> {
		let current = sid;
		for (let depth = 0; depth < 16; depth++) {
			let parent = this.#parents.get(current);
			if (parent === undefined) {
				if (!api) return current;
				try {
					parent = str((await api.session(current)).parentID) ?? null;
				} catch {
					return current;
				}
				this.#parents.set(current, parent);
			}
			if (parent === null) return current;
			current = parent;
		}
		return current;
	}

	#notice(kind: NoticeKind, sid: string, info: Json) {
		const at = this.#now();
		this.#notices = [
			...this.#notices.filter(n => at - n.at <= NOTICE_MS),
			{
				kind,
				at,
				host: {
					sessionId: this.#shown(sid),
					sessionName: str(info.title) ?? null,
					cwd: str(obj(info.location).directory) ?? null,
				},
			},
		].slice(-MAX_NOTICES);
	}

	async #info(sid: string): Promise<Json> {
		const room = this.#rooms.get(sid);
		if (room) return room.info;
		try {
			return (await this.#api?.session(sid)) ?? {};
		} catch {
			return {};
		}
	}

	async #done(sid: string) {
		if ((await this.#rootOf(sid)) !== sid || (this.#waiting.get(sid)?.size ?? 0) > 0) return;
		this.#notice("done", sid, await this.#info(sid));
	}

	async #asked(kind: "permission" | "form", request: Json) {
		const sid = str(request.sessionID);
		const id = str(request.id);
		if (!sid || !id) return;
		const root = await this.#rootOf(sid);
		const waiting = this.#waiting.get(root) ?? new Set();
		this.#waiting.set(root, waiting);
		if (waiting.size === 0) this.#notice("input", root, await this.#info(root));
		waiting.add(id);
		const room = this.#rooms.get(root);
		if (!room) return;
		room.touched = this.#now();
		if (kind === "permission") this.#askPermission(room, request);
		else this.#askForm(room, request);
	}

	async #settled(sid: string, id: string) {
		const root = await this.#rootOf(sid);
		this.#waiting.get(root)?.delete(id);
		const room = this.#rooms.get(root);
		room?.asked.get(id)?.();
		room?.asked.delete(id);
	}

	// ── questions ──

	#askPermission(room: Room, request: Json) {
		const id = str(request.id);
		const sid = str(request.sessionID);
		if (!id || !sid || room.asked.has(id)) return;
		const withdraw = room.host.ask(permissionQuestion(request), value => {
			room.asked.delete(id);
			const decision = permissionDecision(value);
			// Dismissed: the run still waits on it, so it is asked again (or answered on the computer).
			if (!decision) return this.#askPermission(room, request);
			this.#api?.replyPermission(sid, id, decision).catch(e => this.#failed(room, "answer the permission request", e));
		});
		room.asked.set(id, withdraw);
	}

	#askForm(room: Room, form: Json) {
		const id = str(form.id);
		const sid = str(form.sessionID);
		const fields = (Array.isArray(form.fields) ? form.fields : []).map(obj);
		// A sign-in (an `external` field) is done on the computer.
		if (!id || !sid || room.asked.has(id) || fields.some(f => f.type === "external")) return;
		const answers: Json = {};
		let current: (() => void) | undefined;
		let over = false;
		const end = () => {
			over = true;
			room.asked.delete(id);
		};
		room.asked.set(id, () => {
			over = true;
			current?.();
		});
		let i = 0;
		const ask = (field: Json, question: Parameters<CollabHost["ask"]>[0], answer: (v: string | undefined) => Answered) => {
			current = room.host.ask(question, value => {
				current = undefined;
				if (over) return;
				const answered = answer(value);
				if (!answered) {
					end();
					this.#api?.cancelForm(sid, id).catch(e => this.#failed(room, "dismiss the question", e));
				} else if ("ask" in answered) {
					ask(field, answered.ask, answered.then);
				} else {
					answers[str(field.key) ?? ""] = answered.value;
					i++;
					next();
				}
			});
		};
		const next = () => {
			while (i < fields.length && !shown(fields[i], answers)) i++;
			if (i < fields.length) {
				const { question, answer } = fieldAsk(form, fields[i]);
				ask(fields[i], question, answer);
				return;
			}
			end();
			this.#api?.replyForm(sid, id, answers).catch(e => this.#failed(room, "answer the question", e));
		};
		next();
	}

	#failed(room: Room, what: string, e: unknown) {
		const message = `Couldn't ${what}: ${(e as Error).message}`;
		this.#log("warn", message);
		room.host.event({ type: "notice", level: "error", message });
	}

	/**
	 * The room's session as the server has it now (opened, or events missed):
	 * running or not, and what it and its subagents wait for, asked; what no
	 * longer waits withdrawn.
	 */
	async #syncPending(room: Room) {
		const api = this.#api;
		if (!api) return;
		try {
			const epoch = this.#epoch;
			const active = await api.active();
			const sids = [room.sid];
			for (const s of active) if (s !== room.sid && (await this.#rootOf(s, api)) === room.sid) sids.push(s);
			const pending: Pending[] = [];
			for (const s of sids) pending.push(...(await this.#pendingOf(api, s)));
			// An event came in meanwhile: what was read may be older than it; the next look settles.
			if (this.#epoch !== epoch) return;
			this.#settle(room, active.includes(room.sid), pending);
			this.#waiting.set(room.sid, new Set(pending.map(([, r]) => String(r.id))));
		} catch (e) {
			this.#log("warn", `couldn't read what ${room.sid} waits for: ${(e as Error).message}`);
		}
	}

	async #pendingOf(api: OpencodeApi, sid: string): Promise<Pending[]> {
		const [permissions, forms] = await Promise.all([api.permissions(sid), api.forms(sid)]);
		return [...permissions.map((p): Pending => ["permission", p]), ...forms.map((f): Pending => ["form", f])].filter(
			([, r]) => typeof r.id === "string",
		);
	}

	// A room brought in line with the server: its run's state, its questions.
	#settle(room: Room, busy: boolean, pending: Pending[]) {
		if (room.busy !== busy) {
			room.busy = busy;
			room.host.stateSoon();
		}
		const ids = new Set(pending.map(([, r]) => r.id));
		for (const [id, withdraw] of room.asked) {
			if (ids.has(id)) continue;
			room.asked.delete(id);
			withdraw();
		}
		for (const [kind, request] of pending) {
			if (kind === "permission") this.#askPermission(room, request);
			else this.#askForm(room, request);
		}
	}

	// ── rooms ──

	#shown(sid: string): string {
		return this.#toPhone.get(sid) ?? sid;
	}

	#real(shownSid: string): string {
		return this.#byPhone.get(shownSid) ?? shownSid;
	}

	/** The room of `sid` (opencode's id), opened when there is none. */
	#room(sid: string, busy = false): Promise<Result<Room>> {
		const open = this.#rooms.get(sid);
		if (open) return Promise.resolve({ ok: true, value: open });
		let opening = this.#opening.get(sid);
		if (!opening) {
			opening = this.#openRoom(sid, busy).finally(() => this.#opening.delete(sid));
			this.#opening.set(sid, opening);
		}
		return opening;
	}

	async #openRoom(sid: string, busy: boolean): Promise<Result<Room>> {
		const connected = await this.#connect();
		if (!connected.ok) return connected;
		const api = connected.value;
		let info: Json;
		let messages: Json[];
		let inbox: Json[];
		try {
			[info, messages, inbox] = await Promise.all([api.session(sid), api.messages(sid), api.inbox(sid)]);
		} catch (e) {
			return { ok: false, error: (e as Error).message };
		}
		if (this.#stopped) return { ok: false, error: "the host stopped" };
		this.#parents.set(sid, str(info.parentID) ?? null);
		const room = new Room(sid, info, messages, busy, this.#now());
		room.queued = queued(inbox);
		room.host = new CollabHost(
			{
				header: () => ({
					id: this.#shown(sid),
					timestamp: new Date(Number(obj(room.info.time).created) || 0).toISOString(),
					cwd: room.cwd,
				}),
				branch: () => room.branch,
				state: () => {
					const model = room.model;
					return {
						isStreaming: room.busy,
						queuedMessageCount: room.queued,
						...(room.title ? { sessionName: room.title } : {}),
						cwd: room.cwd,
						...(model ? { model: { ...model, name: model.id } } : {}),
					};
				},
				prompt: (text, images, followUp) => {
					room.touched = this.#now();
					const files = (images ?? []).map(i => ({ uri: `data:${String(i.mimeType)};base64,${String(i.data)}` }));
					const command = slashCommand(text);
					room.sending = room.sending.then(async () => {
						const api = this.#api;
						if (!api) return;
						try {
							await submit(api, sid, text, files, followUp ? "queue" : "steer");
						} catch (e) {
							if (e instanceof ApiError && e.timedOut) {
								// opencode may be at it still (a slow plugin command): not a failure to report as one.
								const message = command
									? `/${command.name} may still be running: opencode didn't answer within 15 s.`
									: "The prompt may still have reached opencode: it didn't answer within 15 s.";
								this.#log("warn", message);
								room.host.event({ type: "notice", level: "info", message });
							} else this.#failed(room, command ? `run /${command.name}` : "send the prompt", e);
						}
					});
				},
				abort: () => {
					this.#api?.interrupt(sid).catch(e => this.#failed(room, "stop the run", e));
				},
			},
			{ relay: this.#opts.relay ?? piRelay(), openSocket: this.#opts.openSocket, agent: "opencode" },
		);
		this.#rooms.set(sid, room);
		room.host.start();
		void this.#syncPending(room);
		return { ok: true, value: room };
	}

	// Reads the room's session again: its title, its newest messages (all of them to resync), its inbox.
	async #refresh(room: Room, resync = false): Promise<void> {
		if (room.refreshing) {
			room.again = resync || room.again === "resync" ? "resync" : "yes";
			return;
		}
		const api = this.#api;
		if (!api || room.closed) return;
		room.refreshing = true;
		try {
			const [info, latest, inbox] = await Promise.all([
				api.session(room.sid),
				resync ? api.messages(room.sid) : api.latest(room.sid, LATEST),
				api.inbox(room.sid),
			]);
			let messages = resync ? latest : mergeMessages(room.messages, latest, LATEST);
			if (!messages) {
				messages = await api.messages(room.sid);
				resync = true;
			}
			if (room.closed) return;
			room.info = info;
			room.messages = messages;
			room.branch = entries(messages);
			room.queued = queued(inbox);
			if (resync) {
				room.stream = new Stream();
				const last = messages.at(-1);
				if (last) room.stream.seed(last);
				room.host.resnapshot();
			} else {
				room.host.entriesSoon();
			}
			room.host.stateSoon();
		} catch (e) {
			this.#log("warn", `couldn't read ${room.sid}: ${(e as Error).message}`, true);
		} finally {
			room.refreshing = false;
			const again = room.again;
			room.again = "no";
			if (again !== "no") void this.#refresh(room, again === "resync");
		}
	}

	#close(room: Room, reason: string) {
		room.closed = true;
		for (const withdraw of room.asked.values()) withdraw();
		room.host.stop(reason);
		this.#rooms.delete(room.sid);
	}

	// Rooms nobody uses: no guest, no run, no question, for 10 minutes.
	#sweep(live: Set<string>) {
		const now = this.#now();
		for (const room of this.#rooms.values()) {
			if (room.host.participants > 0 || room.busy || live.has(room.sid) || room.host.asking) room.touched = now;
			else if (now - room.touched > IDLE_MS) this.#close(room, "nobody used the room for 10 minutes");
		}
	}

	// ── what the directory host asks ──

	/**
	 * The sessions with a room on the relay, as `omp collab list` entries:
	 * the running ones get one first.
	 */
	async list(): Promise<Result<OmpHost[]>> {
		const connected = await this.#connect();
		if (!connected.ok) return connected;
		const api = connected.value;
		const busy = new Set<string>();
		const pending = new Map<string, Pending[]>();
		const epoch = this.#epoch;
		try {
			for (const sid of await api.active()) {
				const root = await this.#rootOf(sid, api);
				busy.add(root);
				const found = await this.#pendingOf(api, sid);
				if (found.length > 0) pending.set(root, [...(pending.get(root) ?? []), ...found]);
			}
		} catch (e) {
			return { ok: false, error: (e as Error).message };
		}
		for (const sid of busy) {
			const opened = await this.#room(sid, true);
			if (!opened.ok) this.#log("warn", `couldn't open a room for ${sid}: ${opened.error}`, true);
		}
		// What the server says now wins over events missed (runs, questions, what each session waits for),
		// unless an event came in while it was read: then the events are newer, and the next look settles.
		if (this.#epoch === epoch) {
			this.#waiting = new Map([...pending].map(([root, found]) => [root, new Set(found.map(([, r]) => String(r.id)))]));
			for (const room of this.#rooms.values()) this.#settle(room, busy.has(room.sid), pending.get(room.sid) ?? []);
		}
		const input = new Set(pending.keys());
		this.#sweep(busy);
		const hosts: OmpHost[] = [];
		for (const room of this.#rooms.values()) {
			if (!room.host.relayConnected) continue;
			const model = room.model;
			hosts.push({
				instanceId: `opencode:${room.sid}`,
				generation: room.host.generation,
				sessionId: this.#shown(room.sid),
				sessionName: room.title,
				cwd: room.cwd,
				model: model ?? null,
				startedAt: Number(obj(room.info.time).created) || null,
				participants: room.host.participants,
				relayConnected: true,
				busy: busy.has(room.sid),
				inputRequired: input.has(room.sid) || room.host.asking,
				access: "control",
				agent: "opencode",
			});
		}
		return { ok: true, value: hosts };
	}

	/** A listed session's control link. */
	link(host: OmpHost): Result<Link> {
		const id = typeof host.instanceId === "string" ? host.instanceId.replace(/^opencode:/, "") : "";
		const room = this.#rooms.get(id);
		return room ? { ok: true, value: room.host.link } : { ok: false, error: `opencode's ${id} has no room any more.` };
	}

	/** The `n` newest top-level sessions not in `exclude` (ids as listed), and the `m` folders sessions ran in. */
	async saved(n: number, m: number, exclude: Set<string>): Promise<Result<{ entries: SavedSession[]; folders: FolderUse[] }>> {
		const connected = await this.#connect();
		if (!connected.ok) return connected;
		let sessions: Json[];
		try {
			sessions = await connected.value.sessions(Math.min(200, n + exclude.size + m));
		} catch (e) {
			return { ok: false, error: (e as Error).message };
		}
		const found: SavedSession[] = [];
		const folders = new Map<string, number>();
		for (const s of sessions) {
			const id = str(s.id);
			const cwd = str(obj(s.location).directory);
			if (!id || !cwd) continue;
			const time = obj(s.time);
			const modified = Number(time.updated ?? time.created) || 0;
			const title = str(s.title)?.trim();
			const sid = this.#shown(id);
			if (found.length < n && !exclude.has(sid))
				found.push({ sid, title: title || null, cwd, modified, path: "", kind: "opencode" });
			if (folders.size < m && !folders.has(cwd) && isDir(cwd)) folders.set(cwd, modified);
		}
		return { ok: true, value: { entries: found, folders: [...folders].map(([path, used]) => ({ path, used })) } };
	}

	/** Opens the room of a saved session (its id as listed), for a phone that resumes it: opencode's id. */
	async open(shownSid: string): Promise<Result<string>> {
		const sid = this.#real(shownSid);
		const connected = await this.#connect(true);
		if (!connected.ok) return connected;
		const opened = await this.#room(sid);
		if (!opened.ok) return opened;
		opened.value.touched = this.#now();
		return { ok: true, value: sid };
	}

	/** A new session in `cwd` the phone names `phoneSid`, with its first message: opencode's id. */
	async create(phoneSid: string, cwd: string, text: string): Promise<Result<string>> {
		const connected = await this.#connect(true);
		if (!connected.ok) return connected;
		const api = connected.value;
		let sid: string | undefined;
		try {
			sid = str(obj(obj(await api.create(cwd)).data).id);
		} catch (e) {
			return { ok: false, error: (e as Error).message };
		}
		if (!sid) return { ok: false, error: "opencode made no session." };
		this.#byPhone.set(phoneSid, sid);
		this.#toPhone.set(sid, phoneSid);
		try {
			saveIds(this.#byPhone);
		} catch (e) {
			this.#log("warn", `couldn't save the new session's id: ${(e as Error).message}`, true);
		}
		const opened = await this.#room(sid);
		if (!opened.ok) return opened;
		if (text.trim() !== "") {
			try {
				await submit(api, sid, text, [], "steer");
			} catch (e) {
				return { ok: false, error: (e as Error).message };
			}
		}
		return { ok: true, value: sid };
	}

	/** The notices since the last call (a minute at most), as `[kind, host]`. */
	notices(): Array<["done" | "input", OmpHost]> {
		const now = this.#now();
		const fresh = this.#notices.filter(n => now - n.at <= NOTICE_MS);
		this.#notices = [];
		return fresh.map(n => [n.kind, n.host]);
	}
}

/** A request a session waits on: a permission request or a form. */
type Pending = ["permission" | "form", Json];

/** The prompts waiting their turn (`delivery: "queue"`). */
function queued(inbox: Json[]): number {
	return inbox.filter(i => i.delivery === "queue").length;
}

/**
 * A prompt, as typed in opencode: one that names a slash command opencode
 * has (`/name args`) runs that command; any other, an unknown `/word` too,
 * goes to the model.
 */
async function submit(api: OpencodeApi, sid: string, text: string, files: Array<{ uri: string }>, delivery: Delivery) {
	const command = slashCommand(text);
	if (command && (await api.command(sid, command.name, command.args, files, delivery))) return;
	await api.prompt(sid, text, files, delivery);
}
