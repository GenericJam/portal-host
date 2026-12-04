/**
 * Where the directory host finds the live pi sessions, as omp's
 * `~/.omp/run/collab-hosts` (pi has no registry of its own): each pi this
 * package's extension shares writes `<instance>.json` into an owner-only
 * directory and answers on the Unix socket `<instance>.sock` beside it.
 *
 * The file holds `{"v": 1, "instanceId", "pid", "socket", "bearer",
 * "createdAt"}`, readable by this user only. A request is one JSON line,
 * `{"op": "snapshot" | "link", "bearer"}`; the answer one JSON line:
 * `{"ok": true, "host": {...}}` (the session, shaped as an `omp collab list`
 * entry) or `{"ok": true, "url": <control link>}`, else `{"ok": false,
 * "error"}`. The link is a secret: it only ever goes through the socket.
 *
 * The directory is `$PORTAL_PI_RUN`, else `pi-run` next to the pairing.
 */
import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { type Server, createConnection, createServer } from "node:net";
import { dirname, join } from "node:path";
import { configPath, writePrivate } from "../config.ts";
import type { OmpHost } from "../directory.ts";
import type { Result } from "../omp.ts";

const V = 1;
const MAX_LINE = 65_536;
const ASK_MS = 2000;

export function registryDir(): string {
	return process.env.PORTAL_PI_RUN || join(dirname(configPath()), "pi-run");
}

/** What a shared pi session tells the host: an `omp collab list` entry, with `agent: "pi"`. */
export interface PiHost extends OmpHost {
	instanceId: string;
	generation: number;
	pid: number;
	sessionId: string;
	sessionName: string | null;
	cwd: string;
	model: { provider: string; id: string } | null;
	startedAt: number;
	participants: number;
	relayConnected: boolean;
	busy: boolean;
	inputRequired: boolean;
	access: "control";
	agent: "pi";
}

export interface Published {
	instanceId: string;
	close(): void;
}

interface RegistryFile {
	v: number;
	instanceId: string;
	pid: number;
	socket: string;
	bearer: string;
	createdAt: number;
}

function ownerOnlyDir(dir: string) {
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
}

function sameSecret(a: unknown, b: string): boolean {
	if (typeof a !== "string") return false;
	const x = Buffer.from(a);
	const y = Buffer.from(b);
	return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * Publishes this pi session: `snapshot` and `link` answer the host's asks
 * (`link` undefined while the session has no room). Resolves once the socket
 * listens and the file is written.
 */
export async function publish(
	handlers: { snapshot(): Omit<PiHost, "instanceId" | "pid">; link(): string | undefined },
	dir = registryDir(),
): Promise<Published> {
	ownerOnlyDir(dir);
	const instanceId = randomBytes(8).toString("hex");
	const bearer = randomBytes(18).toString("base64url");
	const socket = join(dir, `${instanceId}.sock`);
	const file = join(dir, `${instanceId}.json`);

	const server: Server = createServer(conn => {
		let buffer = "";
		conn.setEncoding("utf8");
		conn.on("error", () => {});
		conn.on("data", (chunk: string) => {
			buffer += chunk;
			if (buffer.length > MAX_LINE) return conn.destroy();
			const nl = buffer.indexOf("\n");
			if (nl < 0) return;
			let answer: object;
			try {
				const req = JSON.parse(buffer.slice(0, nl));
				if (!sameSecret(req?.bearer, bearer)) answer = { ok: false, error: "not allowed" };
				else if (req.op === "snapshot") answer = { ok: true, host: { ...handlers.snapshot(), instanceId, pid: process.pid } };
				else if (req.op === "link") {
					const url = handlers.link();
					answer = url ? { ok: true, url } : { ok: false, error: "the session isn't shared yet" };
				} else answer = { ok: false, error: "unknown op" };
			} catch {
				answer = { ok: false, error: "bad request" };
			}
			conn.end(`${JSON.stringify(answer)}\n`);
		});
	});
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	server.once("error", reject);
	server.listen(socket, () => resolve());
	await promise;
	chmodSync(socket, 0o600);
	const record: RegistryFile = { v: V, instanceId, pid: process.pid, socket, bearer, createdAt: Date.now() };
	writePrivate(file, `${JSON.stringify(record)}\n`);

	const remove = () => {
		rmSync(file, { force: true });
		rmSync(socket, { force: true });
	};
	process.once("exit", remove);
	return {
		instanceId,
		close() {
			process.off("exit", remove);
			server.close();
			remove();
		},
	};
}

// ── the host's side ──

function records(dir: string): RegistryFile[] {
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return [];
	}
	const found: RegistryFile[] = [];
	for (const name of names) {
		if (!name.endsWith(".json")) continue;
		try {
			const path = join(dir, name);
			if (!statSync(path).isFile()) continue;
			const r = JSON.parse(readFileSync(path, "utf8"));
			if (
				r?.v === V &&
				typeof r.instanceId === "string" &&
				/^[0-9a-f]{16}$/.test(r.instanceId) &&
				name === `${r.instanceId}.json` &&
				Number.isInteger(r.pid) &&
				typeof r.socket === "string" &&
				typeof r.bearer === "string"
			) {
				found.push(r);
			}
		} catch {}
	}
	return found;
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code === "EPERM";
	}
}

function forget(dir: string, r: RegistryFile) {
	rmSync(join(dir, `${r.instanceId}.json`), { force: true });
	rmSync(join(dir, `${r.instanceId}.sock`), { force: true });
}

type Answer = { ok: true; json: Record<string, unknown> } | { ok: false; error: string; gone?: boolean };

function ask(r: RegistryFile, op: "snapshot" | "link"): Promise<Answer> {
	const { promise, resolve } = Promise.withResolvers<Answer>();
	const conn = createConnection(r.socket);
	let buffer = "";
	const timer = setTimeout(() => {
		conn.destroy();
		resolve({ ok: false, error: "a pi session didn't answer" });
	}, ASK_MS);
	conn.setEncoding("utf8");
	conn.on("connect", () => conn.write(`${JSON.stringify({ op, bearer: r.bearer })}\n`));
	conn.on("data", (chunk: string) => {
		buffer += chunk;
		if (buffer.length > MAX_LINE) conn.destroy();
	});
	conn.on("error", e => {
		clearTimeout(timer);
		const code = (e as NodeJS.ErrnoException).code;
		resolve({ ok: false, error: `a pi session's socket: ${e.message}`, gone: code === "ECONNREFUSED" || code === "ENOENT" });
	});
	conn.on("close", () => {
		clearTimeout(timer);
		try {
			const json = JSON.parse(buffer.slice(0, buffer.indexOf("\n")));
			resolve(json?.ok === true ? { ok: true, json } : { ok: false, error: String(json?.error ?? "no answer") });
		} catch {
			resolve({ ok: false, error: "a pi session answered something unexpected" });
		}
	});
	return promise;
}

/** The live pi sessions: what each answers. A file whose pi is gone is removed. */
export async function listHosts(dir = registryDir()): Promise<OmpHost[]> {
	const answers = await Promise.all(
		records(dir).map(async r => {
			if (!alive(r.pid)) {
				forget(dir, r);
				return undefined;
			}
			const answer = await ask(r, "snapshot");
			if (!answer.ok) {
				if (answer.gone) forget(dir, r);
				return undefined;
			}
			const host = answer.json.host;
			return host && typeof host === "object" && !Array.isArray(host) ? (host as OmpHost) : undefined;
		}),
	);
	return answers.filter((h): h is OmpHost => h !== undefined);
}

/** The control link of the pi session `instanceId`. */
export async function hostLink(instanceId: string, dir = registryDir()): Promise<Result<string>> {
	const r = records(dir).find(r => r.instanceId === instanceId);
	if (!r) return { ok: false, error: "that pi session ended." };
	const answer = await ask(r, "link");
	if (!answer.ok) return { ok: false, error: answer.error };
	return typeof answer.json.url === "string"
		? { ok: true, value: answer.json.url }
		: { ok: false, error: "a pi session answered something unexpected" };
}
