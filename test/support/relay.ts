/**
 * A Collab relay on localhost for tests, after the relay contract
 * (portal-relay's README): `/r/<room>?role=host|guest`, peer ids from 1,
 * host frames to peer 0 broadcast, guest frames rewritten with their peer id,
 * `peer-joined`/`peer-left` to the host, 4009/4004 refusals, 4001 when the
 * host leaves.
 */
import type { ServerWebSocket } from "bun";

interface Data {
	room: string;
	role: "host" | "guest";
	peer: number;
}

interface Room {
	host: ServerWebSocket<Data>;
	guests: Map<number, ServerWebSocket<Data>>;
	next: number;
}

export function startRelay() {
	const rooms = new Map<string, Room>();
	const server = Bun.serve<Data>({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, srv) {
			const url = new URL(req.url);
			const m = /^\/r\/([A-Za-z0-9_-]{10,64})$/.exec(url.pathname);
			const role = url.searchParams.get("role");
			if (!m || (role !== "host" && role !== "guest")) return new Response("not found", { status: 404 });
			if (srv.upgrade(req, { data: { room: m[1], role, peer: 0 } })) return undefined;
			return new Response("upgrade failed", { status: 400 });
		},
		websocket: {
			open(ws) {
				const { room: id, role } = ws.data;
				const room = rooms.get(id);
				if (role === "host") {
					if (room) return ws.close(4009, "room has a host");
					rooms.set(id, { host: ws, guests: new Map(), next: 1 });
					return;
				}
				if (!room) return ws.close(4004, "no such room");
				ws.data.peer = room.next++;
				room.guests.set(ws.data.peer, ws);
				room.host.send(JSON.stringify({ t: "peer-joined", peer: ws.data.peer }));
			},
			message(ws, message) {
				if (typeof message === "string") return;
				const room = rooms.get(ws.data.room);
				if (!room || message.length < 4) return;
				if (ws.data.role === "host") {
					const peer = message.readUInt32BE(0);
					if (peer === 0) for (const g of room.guests.values()) g.send(message);
					else room.guests.get(peer)?.send(message);
				} else {
					const out = Buffer.from(message);
					out.writeUInt32BE(ws.data.peer, 0);
					room.host.send(out);
				}
			},
			close(ws) {
				const room = rooms.get(ws.data.room);
				if (!room) return;
				if (ws.data.role === "host" && room.host === ws) {
					rooms.delete(ws.data.room);
					for (const g of room.guests.values()) {
						g.send(JSON.stringify({ t: "room-closed" }));
						g.close(4001, "host left");
					}
				} else if (ws.data.role === "guest" && room.guests.get(ws.data.peer) === ws) {
					room.guests.delete(ws.data.peer);
					room.host.send(JSON.stringify({ t: "peer-left", peer: ws.data.peer }));
				}
			},
		},
	});
	return { url: `ws://localhost:${server.port}`, rooms, stop: () => server.stop(true) };
}
