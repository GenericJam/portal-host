/**
 * The host's WebSocket to a Collab relay (`Portal.Collab.Socket` with
 * `role: :host`): `<room url>?role=host`, sealed frames in, sealed frames out.
 *
 * Reconnects with exponential backoff (1 s doubling to 30 s, ±25 % jitter).
 * 4004 and 4029 are final. 4009 (another host holds the room: maybe this
 * host's own earlier connection the relay hasn't dropped yet) is retried with
 * growing waits. A guest frame that doesn't open with the room key is dropped.
 *
 * Bun's WebSocket pings the relay every 25 s; Node's can't send pings, and
 * answers the relay's own (every 10 s), which keep the room open as well.
 */
import { decode, encode } from "./wire.ts";

const BACKOFF_BASE = 1000;
const BACKOFF_MAX = 30_000;
const PING_EVERY = 25_000;

const FINAL: Record<number, string> = {
	4004: "the room doesn't exist (the session may have ended)",
	4029: "the room is full",
};

export type SocketEvent =
	| { type: "open" }
	| { type: "frame"; frame: Record<string, unknown>; peer: number }
	| { type: "control"; msg: Record<string, unknown> }
	| { type: "closed"; reason: string; retrying: boolean };

export interface HostSocket {
	/** Sends to guest `peer`, or to every guest (0). */
	send(frame: object, peer?: number): void;
	/** Frames sent but not yet on the wire (to hold back while the relay is slow). */
	buffered(): number;
	close(): void;
}

/** Bun's WebSocket can ping; the standard one can't. */
type Pinging = WebSocket & { ping?: () => void };

export type SocketFactory = (url: string, key: Uint8Array, onEvent: (e: SocketEvent) => void) => HostSocket;

export const openHostSocket: SocketFactory = (wsUrl, key, onEvent) => {
	const url = `${wsUrl}?role=host`;
	let ws: WebSocket | undefined;
	let attempt = 0;
	let retryMissing = false;
	let stopped = false;
	let ping: ReturnType<typeof setInterval> | undefined;
	let wait: ReturnType<typeof setTimeout> | undefined;

	function connect() {
		const socket = new WebSocket(url);
		ws = socket;
		socket.binaryType = "arraybuffer";
		socket.onopen = () => {
			if (stopped || ws !== socket) return;
			// While another host holds the room the relay accepts each try, then refuses: keep the backoff growing.
			if (!retryMissing) attempt = 0;
			clearInterval(ping);
			const pinging: Pinging = socket;
			ping = setInterval(() => pinging.ping?.(), PING_EVERY);
			onEvent({ type: "open" });
		};
		socket.onmessage = event => {
			if (stopped || ws !== socket) return;
			if (typeof event.data === "string") {
				try {
					const msg = JSON.parse(event.data);
					if (msg && typeof msg === "object" && "t" in msg) onEvent({ type: "control", msg });
				} catch {}
				return;
			}
			const decoded = decode(new Uint8Array(event.data as ArrayBuffer), key);
			if ("frame" in decoded) {
				retryMissing = false;
				attempt = 0;
				onEvent({ type: "frame", frame: decoded.frame, peer: decoded.peer });
			}
		};
		socket.onclose = event => {
			clearInterval(ping);
			if (stopped || ws !== socket) return;
			ws = undefined;
			const final = FINAL[event.code];
			if (final) {
				stopped = true;
				onEvent({ type: "closed", reason: final, retrying: false });
				return;
			}
			let reason: string;
			if (event.code === 4009) {
				retryMissing = true;
				reason = "another host holds the room, trying again";
			} else if (event.code === 1006) {
				reason = "connection lost (can't reach the relay, or it dropped)";
			} else {
				reason = event.reason ? `connection lost (${event.code}: ${event.reason})` : `connection lost (code ${event.code})`;
			}
			onEvent({ type: "closed", reason, retrying: true });
			const base = Math.min(BACKOFF_BASE * 2 ** attempt, BACKOFF_MAX);
			attempt++;
			wait = setTimeout(connect, Math.round(base * (0.75 + Math.random() * 0.5)));
		};
	}

	connect();
	return {
		send(frame, peer = 0) {
			if (ws?.readyState === WebSocket.OPEN) ws.send(encode(frame, key, peer));
		},
		buffered() {
			return ws?.bufferedAmount ?? 0;
		},
		close() {
			stopped = true;
			clearInterval(ping);
			clearTimeout(wait);
			ws?.close(1000);
			ws = undefined;
		},
	};
};
