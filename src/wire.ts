/**
 * The bytes of omp's Collab protocol, as Portal uses them (`Portal.Collab.Wire`).
 *
 * A binary WebSocket message is a 4-byte big-endian peer id, then a sealed
 * frame: a random 12-byte IV, the AES-256-GCM ciphertext and its 16-byte
 * tag. The plaintext is one JSON object. The relay never sees the key.
 */
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

const IV_BYTES = 12;
const TAG_BYTES = 16;

export function seal(key: Uint8Array, plaintext: string | Uint8Array, iv: Uint8Array = randomBytes(IV_BYTES)): Buffer {
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	const ct = Buffer.concat([cipher.update(plaintext), cipher.final()]);
	return Buffer.concat([iv, ct, cipher.getAuthTag()]);
}

/** The plaintext, or undefined when the key is wrong, the frame was altered or it is too short. */
export function open(key: Uint8Array, sealed: Uint8Array): Buffer | undefined {
	if (sealed.length <= IV_BYTES + TAG_BYTES) return undefined;
	const iv = sealed.subarray(0, IV_BYTES);
	const tag = sealed.subarray(sealed.length - TAG_BYTES);
	const ct = sealed.subarray(IV_BYTES, sealed.length - TAG_BYTES);
	try {
		const decipher = createDecipheriv("aes-256-gcm", key, iv);
		decipher.setAuthTag(tag);
		return Buffer.concat([decipher.update(ct), decipher.final()]);
	} catch {
		return undefined;
	}
}

/** Seals `frame` for the relay: peer 0 goes to every guest. */
export function encode(frame: object, key: Uint8Array, peer = 0): Buffer {
	const head = Buffer.alloc(4);
	head.writeUInt32BE(peer);
	return Buffer.concat([head, seal(key, JSON.stringify(frame))]);
}

export type Decoded = { peer: number; frame: Record<string, unknown> } | { error: "truncated" | "bad_key" | "bad_json" };

export function decode(data: Uint8Array, key: Uint8Array): Decoded {
	if (data.length < 4) return { error: "truncated" };
	const peer = Buffer.from(data.buffer, data.byteOffset, data.length).readUInt32BE(0);
	const sealed = data.subarray(4);
	if (sealed.length <= IV_BYTES + TAG_BYTES) return { error: "truncated" };
	const plain = open(key, sealed);
	if (!plain) return { error: "bad_key" };
	try {
		const frame = JSON.parse(plain.toString("utf8"));
		if (frame && typeof frame === "object" && !Array.isArray(frame)) return { peer, frame };
	} catch {}
	return { error: "bad_json" };
}
