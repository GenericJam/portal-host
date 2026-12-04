/**
 * Setup: pairing, collab.autoStart, notify_phone's gating and the extension's
 * registration, the service files. Every file lives under the test's own HOME.
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type AutoStartStore, ensureAutoStart, rememberedValue, restoreAutoStart, statePath } from "../src/autostart.ts";
import { notifyBlocker, parsePairArgs, portal, splitArgs } from "../src/commands.ts";
import { configPath, loadConfig } from "../src/config.ts";
import { checkWords, readPairing } from "../src/directory.ts";
import { createPortalExtension } from "../src/extension.ts";
import { DAEMON, pidFile } from "../src/instance.ts";
import { NOT_RUNNING, notifyPhone } from "../src/notify.ts";
import type { Context, ExtensionAPI } from "../src/omp-api.ts";
import { addToken, saveTokens, tokensPath } from "../src/push.ts";
import { plist, unit } from "../src/service.ts";

/** omp's settings in memory: `global` is what the user's config.yml sets. */
function memoryStore(global?: string, override?: string) {
	const state: { global?: string; override?: string; sets: string[] } = { global, override, sets: [] };
	const store: AutoStartStore = {
		async get() {
			return state.override ?? state.global ?? "off";
		},
		async globalValue() {
			return state.global;
		},
		async set(value) {
			state.sets.push(value);
			state.global = value;
		},
		async unset() {
			state.sets.push("(unset)");
			state.global = undefined;
		},
	};
	return { store, state };
}

beforeEach(() => {
	rmSync(dirname(configPath()), { recursive: true, force: true });
});

describe("collab.autoStart", () => {
	test("setup turns it on and remembers what it replaced; restore puts that back and opts out", async () => {
		const { store, state } = memoryStore("view");
		expect(await ensureAutoStart(store, true)).toEqual({ changed: true, effective: "control", optedOut: false });
		expect(rememberedValue()).toEqual({ set: true, value: "view" });
		// Already on: nothing changes, the memory stays.
		expect(await ensureAutoStart(store, false)).toEqual({ changed: false, effective: "control", optedOut: false });
		expect(await restoreAutoStart(store)).toBe("view");
		expect(state.global).toBe("view");
		// The extension leaves it alone now; the next setup turns it on again.
		expect((await ensureAutoStart(store, false)).optedOut).toBe(true);
		expect(state.global).toBe("view");
		expect((await ensureAutoStart(store, true)).changed).toBe(true);
	});

	test("a value the user never set is restored by unsetting it", async () => {
		const { store, state } = memoryStore(undefined);
		await ensureAutoStart(store, true);
		expect(rememberedValue()).toEqual({ set: false, value: null });
		expect(await restoreAutoStart(store)).toBe("off");
		expect(state.sets).toEqual(["control", "(unset)"]);
	});

	test("a project config or the environment that overrides it is reported, and the user's config set only once", async () => {
		const { store, state } = memoryStore(undefined, "off");
		expect(await ensureAutoStart(store, true)).toEqual({ changed: true, effective: "off", optedOut: false });
		expect(await ensureAutoStart(store, false)).toEqual({ changed: false, effective: "off", optedOut: false });
		expect(state.sets).toEqual(["control"]);
	});
});

describe("/portal pair", () => {
	test("arguments as mix portal.pair takes them", () => {
		expect(splitArgs(`pair --name "Kevin's Mac" --fallback wss://a.example`)).toEqual([
			"pair",
			"--name",
			"Kevin's Mac",
			"--fallback",
			"wss://a.example",
		]);
		expect(parsePairArgs(["--new", "--relay", "wss://r.example", "--fallback", "wss://f.example", "--text"])).toEqual({
			new: true,
			relay: "wss://r.example",
			fallbacks: ["wss://f.example"],
			text: true,
		});
		expect(parsePairArgs(["--no-fallback"])).toEqual({ fallbacks: [] });
		expect(() => parsePairArgs(["--no-fallback", "--fallback", "wss://f.example"])).toThrow("Usage");
		expect(() => parsePairArgs(["--bogus"])).toThrow("Usage");
	});

	test("makes the pairing once, shows its QR and check words, turns on auto-start; the code only with --text", async () => {
		const { store } = memoryStore(undefined);
		const first = await portal("pair --name Studio", store);
		const config = loadConfig();
		if (!config.ok) throw new Error(String(config.error));
		expect(config.value.name).toBe("Studio");
		expect(first.secret?.qr.length).toBeGreaterThan(10);
		expect(first.secret?.code).toBeUndefined();
		expect(first.autoStartChanged).toBe(true);
		const words = checkWords(config.value.link, config.value.publicKey).join(" · ");
		expect(first.lines).toContain(`Check words: ${words} (the phone shows them before it pairs).`);
		expect(first.lines.join("\n")).toContain("Turned on omp's collab.autoStart (control)");
		expect(first.lines.join("\n")).not.toContain("portal://");

		const again = await portal("pair --text", store);
		const read = readPairing(again.secret?.code ?? "");
		if (!read.ok) throw new Error(read.error);
		expect(read.value.link.roomId).toBe(config.value.link.roomId);
		expect(again.autoStartChanged).toBe(false);

		const moved = await portal("pair --new", store);
		expect(moved.lines[0]).toContain("This is a new pairing code");
		const after = loadConfig();
		expect(after.ok && after.value.link.roomId).not.toBe(config.value.link.roomId);
	});

	test("a bad relay is refused with the reason", async () => {
		const { store } = memoryStore(undefined);
		const out = await portal("pair --relay ws://relay.example.com", store);
		expect(out.lines).toEqual(['A relay must be wss:// (plain ws:// only for localhost): "ws://relay.example.com".']);
		expect(existsSync(configPath())).toBe(false);
	});
});

async function pairWithToken() {
	const { store } = memoryStore("control");
	await portal("pair", store);
	const config = loadConfig();
	if (!config.ok) throw new Error("not paired");
	saveTokens(tokensPath(configPath()), addToken(new Map(), config.value.link.roomId, "ios", "apns-1", 1));
}

/** A process whose command line names this plugin's daemon.ts, as a running host's does. */
function fakeHost() {
	const proc = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)", DAEMON], {
		env: { ...process.env, BUN_BE_BUN: "1" },
		stdout: "ignore",
		stderr: "ignore",
	});
	writeFileSync(pidFile(), `${proc.pid}\n`);
	return proc;
}

describe("notify_phone", () => {
	test("offered only with a pairing and a phone registered for pushes", async () => {
		expect(notifyBlocker()).toContain("isn't paired");
		const { store } = memoryStore("control");
		await portal("pair", store);
		expect(notifyBlocker()).toContain("no phone registered");
		await pairWithToken();
		expect(notifyBlocker()).toBeUndefined();
		const relay = process.env.PORTAL_PUSH_RELAY;
		process.env.PORTAL_PUSH_RELAY = "off";
		try {
			expect(notifyBlocker()).toContain("push relay is off");
		} finally {
			process.env.PORTAL_PUSH_RELAY = relay;
		}
	});

	test("without a running host it says the note won't go out, and spools nothing", async () => {
		await pairWithToken();
		const dir = process.env.PORTAL_NOTIFY_DIR!;
		const out = await notifyPhone({ message: "Done." }, { sid: "s", cwd: "/x" });
		expect(out).toEqual({ text: NOT_RUNNING, sent: false });
		expect(existsSync(dir) ? readdirSync(dir) : []).toEqual([]);
	});

	test("with a running host it spools one note the host reads", async () => {
		await pairWithToken();
		const host = fakeHost();
		try {
			const out = await notifyPhone({ message: "  Tests pass.  ", title: "CI" }, { sid: "s-1", cwd: "/x" });
			expect(out.sent).toBe(true);
			const dir = process.env.PORTAL_NOTIFY_DIR!;
			const files = readdirSync(dir);
			expect(files).toHaveLength(1);
			const note = JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
			expect(note).toEqual({ v: 1, sid: "s-1", cwd: "/x", title: "CI", message: "Tests pass.", at: expect.any(Number) });
			rmSync(dir, { recursive: true });
		} finally {
			host.kill();
		}
	});
});

/** A stand-in omp extension API that records what the extension registers. */
function fakePi() {
	const tools: string[] = [];
	const commands: string[] = [];
	const handlers: Array<(e: unknown, ctx: Context) => Promise<void>> = [];
	const pi = {
		zod: {
			object: (shape: unknown) => shape,
			string: () => ({ describe: (d: string) => d, optional: () => ({ describe: (d: string) => d }) }),
		},
		pi: { settings: {} },
		setLabel() {},
		registerCommand: (name: string) => commands.push(name),
		registerTool: (tool: { name: string }) => tools.push(tool.name),
		on: (_event: string, handler: (e: unknown, ctx: Context) => Promise<void>) => handlers.push(handler),
		sendMessage() {},
	} as unknown as ExtensionAPI;
	return { pi, tools, commands, handlers };
}

function fakeCtx() {
	const seen = { notes: [] as string[], editor: "" };
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: "/x",
		agent: { kind: "main" },
		sessionManager: { getSessionId: () => "0b6f5d1e-1111-4222-8333-444455556666" },
		ui: {
			notify: (m: string) => seen.notes.push(m),
			confirm: async () => false,
			setEditorText: (t: string) => (seen.editor = t),
			getEditorText: () => seen.editor,
		},
	} as unknown as Context;
	return { ctx, seen };
}

describe("the extension", () => {
	test("registers /portal always, notify_phone only on a computer that can reach a phone", async () => {
		const a = fakePi();
		await createPortalExtension({ store: async () => memoryStore("control").store })(a.pi);
		expect(a.commands).toEqual(["portal"]);
		expect(a.tools).toEqual([]);

		await pairWithToken();
		const b = fakePi();
		await createPortalExtension({ store: async () => memoryStore("control").store })(b.pi);
		expect(b.tools).toEqual(["notify_phone"]);
	});

	test("on a paired computer it turns auto-start on once, and offers /collab for the session that predates it", async () => {
		await pairWithToken();
		const { store, state } = memoryStore(undefined);
		const { pi, handlers } = fakePi();
		await createPortalExtension({ store: async () => store, listHosts: async () => ({ ok: true, value: [] }) })(pi);
		const { ctx, seen } = fakeCtx();
		// pairWithToken turned it on through its own store; this omp's settings say off.
		rmSync(statePath(), { force: true });
		await handlers[0](undefined, ctx);
		expect(state.global).toBe("control");
		expect(seen.editor).toBe("/collab");
		expect(seen.notes.join("\n")).toContain("Turned on omp's collab.autoStart");

		const again = fakeCtx();
		await handlers[0](undefined, again.ctx);
		expect(again.seen.notes).toEqual([]);
		expect(again.seen.editor).toBe("");
	});

	test("a session that already shares itself gets no /collab; an unpaired computer is left alone", async () => {
		const unpaired = memoryStore(undefined);
		const a = fakePi();
		await createPortalExtension({ store: async () => unpaired.store })(a.pi);
		await a.handlers[0](undefined, fakeCtx().ctx);
		expect(unpaired.state.sets).toEqual([]);

		await pairWithToken();
		rmSync(statePath(), { force: true });
		const { store } = memoryStore(undefined);
		const b = fakePi();
		await createPortalExtension({
			store: async () => store,
			listHosts: async () => ({ ok: true, value: [{ sessionId: "0b6f5d1e-1111-4222-8333-444455556666" }] }),
		})(b.pi);
		const { ctx, seen } = fakeCtx();
		await b.handlers[0](undefined, ctx);
		expect(seen.editor).toBe("");
	});
});

describe("service files", () => {
	const argv = ["/opt/omp & co/omp", "/plugins/omp-portal/src/daemon.ts"];
	const env = { BUN_BE_BUN: "1", PATH: "/usr/bin", PORTAL_HOST_CONFIG: "/h/100%/mac_host.json" };

	test("the LaunchAgent runs the daemon with omp's Bun, restarts it only after a failure", () => {
		const text = plist(argv, env, "/h/Library/Logs/omp-portal-host.log");
		expect(text).toContain("<string>/opt/omp &amp; co/omp</string>");
		expect(text).toContain("<key>BUN_BE_BUN</key>\n    <string>1</string>");
		expect(text).toContain("<key>SuccessfulExit</key>\n    <false/>");
	});

	test("the systemd unit quotes words and escapes specifiers", () => {
		const text = unit(argv, env, "/h/.local/state/omp-portal/host.log");
		expect(text).toContain('ExecStart="/opt/omp & co/omp" "/plugins/omp-portal/src/daemon.ts"');
		expect(text).toContain('Environment="PORTAL_HOST_CONFIG=/h/100%%/mac_host.json"');
		expect(text).toContain("Restart=on-failure");
	});
});
