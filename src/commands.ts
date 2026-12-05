/**
 * The `/portal` commands, shared by the omp and pi extensions and the command
 * line (`cli.ts`): each returns what to show. The pairing code and its QR are
 * secrets: they are returned apart (`secret`), shown only on screen, never
 * logged or written to the session.
 *
 * `store` is omp's `collab.autoStart`: undefined on a computer without omp.
 */
import { type AutoStartStore, type Ensured, WANTED, ensureAutoStart, rememberedValue, restoreAutoStart } from "./autostart.ts";
import { type Config, type EnsureOptions, configPath, ensureConfig, loadConfig } from "./config.ts";
import { checkWords, pairLink } from "./directory.ts";
import { hostOf, linkRelay } from "./link.ts";
import { runningHost } from "./instance.ts";
import { pushPlatforms, pushRelayUrl, shownRelay, tokensPath, loadTokens } from "./push.ts";
import { opencodeInstalled } from "./opencode/api.ts";
import { type Run, qrLines, qrRuns } from "./qr.ts";
import { piExecutable, runJson, sleep, which } from "./proc.ts";
import * as Service from "./service.ts";
import { existsSync } from "node:fs";

export interface Output {
	lines: string[];
	/** The pairing QR (as lines, and as runs of cells) and, with `--text`, the code: shown on screen only. */
	secret?: { qr: string[]; runs: Run[][]; code?: string };
	/** `collab.autoStart` was just turned on: the current session doesn't share itself yet. */
	autoStartChanged?: boolean;
}

export const USAGE = [
	"/portal pair [--new] [--name NAME] [--relay URL] [--fallback URL]... [--no-fallback] [--text]",
	"/portal status",
	"/portal host start | stop | install | uninstall [--restore-autostart | --keep-autostart]",
];

/** Splits a command line into words: double or single quotes group, a backslash escapes. */
export function splitArgs(text: string): string[] {
	const words: string[] = [];
	let word: string | undefined;
	let quote: string | undefined;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote) {
			if (ch === quote) quote = undefined;
			else if (ch === "\\" && quote === '"' && i + 1 < text.length) word += text[++i];
			else word += ch;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
			word ??= "";
		} else if (ch === "\\" && i + 1 < text.length) {
			word = (word ?? "") + text[++i];
		} else if (/\s/.test(ch)) {
			if (word !== undefined) words.push(word);
			word = undefined;
		} else {
			word = (word ?? "") + ch;
		}
	}
	if (word !== undefined) words.push(word);
	return words;
}

export interface PairArgs extends EnsureOptions {
	text?: boolean;
}

/** `mix portal.pair`'s options. Throws the usage on anything else. */
export function parsePairArgs(args: string[]): PairArgs {
	const opts: PairArgs = {};
	const fallbacks: string[] = [];
	let none = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		const value = () => {
			const v = args[++i];
			if (v === undefined) throw new Error(`${a} needs a value.\nUsage: ${USAGE[0]}`);
			return v;
		};
		if (a === "--new") opts.new = true;
		else if (a === "--text") opts.text = true;
		else if (a === "--no-fallback") none = true;
		else if (a === "--name") opts.name = value();
		else if (a === "--relay") opts.relay = value();
		else if (a === "--fallback") fallbacks.push(value());
		else if (a.startsWith("--name=")) opts.name = a.slice(7);
		else if (a.startsWith("--relay=")) opts.relay = a.slice(8);
		else if (a.startsWith("--fallback=")) fallbacks.push(a.slice(11));
		else throw new Error(`Usage: ${USAGE[0]}`);
	}
	if (none && fallbacks.length > 0) throw new Error(`Usage: ${USAGE[0]}`);
	if (none) opts.fallbacks = [];
	else if (fallbacks.length > 0) opts.fallbacks = fallbacks;
	return opts;
}

function relays(config: Config): string {
	const main = hostOf(linkRelay(config.link));
	return config.fallbacks.length === 0 ? main : `${main} (fallback ${config.fallbacks.map(hostOf).join(", ")})`;
}

/** What `ensureAutoStart` did, in words. */
export function autoStartLines(ensured: Ensured): string[] {
	if (ensured.optedOut) {
		return [
			`omp's collab.autoStart is ${ensured.effective}: you restored it, so Portal leaves it alone. Phones open a session only after /collab in it.`,
		];
	}
	const lines: string[] = [];
	if (ensured.changed) {
		lines.push(
			"Turned on omp's collab.autoStart (control): every new interactive omp session now shares itself through collab.relayUrl, so the phone opens it without /collab. Its link goes only to your paired phones, sealed in the directory room.",
			"Sessions already running share themselves once restarted (or after /collab in them).",
		);
	} else if (ensured.effective === WANTED) {
		lines.push("omp's collab.autoStart is on (control): new omp sessions share themselves with your phones.");
	}
	if (ensured.effective !== WANTED) {
		lines.push(
			`collab.autoStart is still ${ensured.effective} here: a project config or the environment sets it. Phones open those sessions only after /collab.`,
		);
	}
	return lines;
}

function hostLine(): string {
	const running = runningHost();
	if (running?.kind === "elixir") return `Host: an Elixir mix portal.host (pid ${running.pid}) serves this pairing.`;
	const service = Service.installed() ? `, at login (${Service.servicePath()})` : "";
	const gone = Service.goneDaemon();
	const stale = gone ? ` The login service runs ${gone}, which an update removed: run /portal host install.` : "";
	return running
		? `Host: running (pid ${running.pid})${service}.${stale}`
		: `Host: not running${service}. Start it with /portal host start (or /portal host install).${stale}`;
}

export async function pair(opts: PairArgs, store: AutoStartStore | undefined): Promise<Output> {
	const before = loadConfig();
	const ensured = ensureConfig(opts);
	if (!ensured.ok) return { lines: [ensured.error === "missing" ? "No pairing." : ensured.error] };
	const config = ensured.value;
	const code = pairLink(config.link, config.name, config.publicKey, config.fallbacks);
	const lines: string[] = [];
	if (opts.new) {
		lines.push(
			"This is a new pairing code. Phones paired with this computer before no longer see it: pair them again with this code. Links to sessions they already got still work: if the old code leaked, stop and start sharing in each omp session too (/collab).",
		);
	} else if (before.ok && before.value.link.roomId !== config.link.roomId) {
		lines.push(
			`This computer moved to the relay ${hostOf(linkRelay(config.link))}, in a new room. Phones paired with it before no longer see it: pair them again with this code.`,
		);
	} else if (before.ok && JSON.stringify(before.value.fallbacks) !== JSON.stringify(config.fallbacks)) {
		lines.push(
			`The fallback relays changed. Phones paired before still reach this computer on ${hostOf(linkRelay(config.link))}: pair them again so they know the fallbacks too.`,
		);
	}
	lines.push(`Pair the phone with ${config.name}: scan the code in Portal with [pair] (or with the phone's camera).`);
	lines.push(`Relay: ${relays(config)}`);
	lines.push(`Check words: ${checkWords(config.link, config.publicKey).join(" · ")} (the phone shows them before it pairs).`);
	lines.push("Keep the code secret: it gives full control of this computer's shared omp, pi and opencode sessions.");
	const auto = store ? await ensureAutoStart(store, true) : undefined;
	if (auto) lines.push(...autoStartLines(auto));
	if (piExecutable()) lines.push(PI_SHARES);
	if (opencodeInstalled()) lines.push(OPENCODE_SHARES);
	lines.push(
		runningHost()
			? "The host is running: it moves to a changed pairing within seconds."
			: "Next: /portal host install (runs the host now and at every login), or /portal host start.",
	);
	const runs = qrRuns(code);
	return {
		lines,
		secret: { qr: qrLines(runs), runs, code: opts.text ? code : undefined },
		autoStartChanged: auto !== undefined && auto.changed && auto.effective === WANTED,
	};
}

const PI_SHARES =
	"pi sessions share themselves with your phones while this computer is paired (Portal's pi extension: pi install git:github.com/GenericJam/portal-host).";

const OPENCODE_SHARES =
	"opencode's sessions are shared with your phones by the host, from opencode's background server (Portal's opencode plugin, for /portal and notify_phone: opencode plugin add github:GenericJam/portal-host#main).";

async function rexRunning(): Promise<boolean> {
	const rex = which(process.env.PORTAL_REX || "rex");
	return rex ? (await runJson(rex, ["--autostart=false", "ls", "--json"], "rex ls", true)).ok : false;
}

/** Why `notify_phone` isn't offered, or undefined when it is: a pairing and a phone registered for pushes. */
export function notifyBlocker(): string | undefined {
	const loaded = loadConfig();
	if (!loaded.ok) return "this computer isn't paired with a phone (/portal pair)";
	const platforms = pushPlatforms();
	if (platforms.length === 0) return "the push relay is off (PORTAL_PUSH_RELAY=off)";
	const tokens = loadTokens(tokensPath(configPath())).get(loaded.value.link.roomId) ?? [];
	return tokens.some(t => platforms.includes(t.platform))
		? undefined
		: "no phone registered for push notifications yet (open Portal on the phone)";
}

export async function status(store: AutoStartStore | undefined): Promise<Output> {
	const lines: string[] = [];
	const loaded = loadConfig();
	if (!loaded.ok) {
		lines.push(loaded.error === "missing" ? "Not paired: run /portal pair." : loaded.error);
	} else {
		const config = loaded.value;
		lines.push(`Paired as ${config.name}, relay ${relays(config)}.`);
		const tokens = loadTokens(tokensPath(configPath())).get(config.link.roomId) ?? [];
		const count = (p: string) => tokens.filter(t => t.platform === p).length;
		lines.push(`Phones registered for pushes: ${count("android")} Android, ${count("ios")} iPhone.`);
	}
	lines.push(hostLine());
	const relay = pushRelayUrl();
	lines.push(
		relay
			? `Push: through the push relay ${shownRelay(relay)}.`
			: "Push: off (PORTAL_PUSH_RELAY=off): phones hear only while Portal is open.",
	);
	if (!store) lines.push("omp: not installed here.");
	else
		try {
			const value = await store.get();
			const previous = rememberedValue();
			const restore = previous
				? ` (Portal turned it on; /portal host uninstall --restore-autostart puts back ${previous.set ? previous.value : "the default"})`
				: "";
			lines.push(
				value === WANTED
					? `omp's collab.autoStart: control: new sessions share themselves${restore}.`
					: `omp's collab.autoStart: ${value}: phones open a session only after /collab in it. /portal pair turns it on.`,
			);
		} catch (e) {
			lines.push(`omp's collab.autoStart: can't tell (${(e as Error).message}).`);
		}
	lines.push(piExecutable() ? PI_SHARES : "pi: not installed here.");
	lines.push(opencodeInstalled() ? OPENCODE_SHARES : "opencode: not installed here.");
	lines.push(
		(await rexRunning())
			? "Sessions a phone starts open in Rex."
			: "Sessions a phone starts run headless (no Rex server answers).",
	);
	const blocker = notifyBlocker();
	lines.push(blocker ? `notify_phone: not offered to agents: ${blocker}.` : "notify_phone: offered to agents.");
	return { lines };
}

export async function hostCommand(
	args: string[],
	store: AutoStartStore | undefined,
	confirmRestore?: (previous: string) => Promise<boolean>,
): Promise<Output> {
	const [action, ...rest] = args;
	const lines: string[] = [];
	switch (action) {
		case "install": {
			if (rest.length > 0) throw new Error(`Usage: ${USAGE[2]}`);
			if (!loadConfig().ok) return { lines: ["This computer isn't paired yet: run /portal pair first."] };
			if (existsSync(Service.ELIXIR_PLIST)) {
				lines.push(
					`The Elixir host's LaunchAgent is installed too (${Service.ELIXIR_PLIST}): remove it with mix portal.host --uninstall, or both serve the room in turn.`,
				);
			}
			const log = await Service.install();
			lines.push(`Installed: the host runs now and at every login. Its log: ${log}`);
			const auto = store ? await ensureAutoStart(store, true) : undefined;
			if (auto) lines.push(...autoStartLines(auto));
			return { lines, autoStartChanged: auto !== undefined && auto.changed && auto.effective === WANTED };
		}
		case "uninstall": {
			const flag = rest[0];
			if (rest.length > 1 || (flag !== undefined && flag !== "--restore-autostart" && flag !== "--keep-autostart")) {
				throw new Error(`Usage: ${USAGE[2]}`);
			}
			const loaded = Service.uninstall();
			lines.push(`Uninstalled: the host doesn't run at login any more.${loaded ? " Stopped it." : ""}`);
			const previous = rememberedValue();
			if (previous && store) {
				const shown = previous.set ? String(previous.value) : "the default (off)";
				const restore =
					flag === "--restore-autostart" ? true : flag === "--keep-autostart" ? false : await (confirmRestore?.(shown) ?? false);
				if (restore) {
					const now = await restoreAutoStart(store);
					lines.push(
						`Restored omp's collab.autoStart to ${shown} (now ${now}). New sessions no longer share themselves; running ones keep sharing until restarted.`,
					);
				} else {
					lines.push(`omp's collab.autoStart stays control. /portal host uninstall --restore-autostart puts back ${shown}.`);
				}
			}
			return { lines };
		}
		case "start": {
			if (rest.length > 0) throw new Error(`Usage: ${USAGE[2]}`);
			if (!loadConfig().ok) return { lines: ["This computer isn't paired yet: run /portal pair first."] };
			const running = runningHost();
			if (running) return { lines: [hostLine()] };
			const how = await Service.start();
			await sleep(1500);
			const now = runningHost();
			lines.push(
				now
					? `Started the host as ${how} (pid ${now.pid}).`
					: `Started the host as ${how}, but it isn't running: look at ${Service.logPath()}.`,
			);
			return { lines };
		}
		case "stop":
			if (rest.length > 0) throw new Error(`Usage: ${USAGE[2]}`);
			return { lines: [Service.stop()] };
		default:
			throw new Error(`Usage: ${USAGE[2]}`);
	}
}

/** Routes `/portal <args>`. */
export async function portal(
	text: string,
	store: AutoStartStore | undefined,
	confirmRestore?: (previous: string) => Promise<boolean>,
): Promise<Output> {
	const [sub, ...args] = splitArgs(text);
	try {
		if (sub === "pair") return await pair(parsePairArgs(args), store);
		if ((sub === undefined || sub === "status") && args.length === 0) return await status(store);
		if (sub === "host") return await hostCommand(args, store, confirmRestore);
		return { lines: ["Usage:", ...USAGE] };
	} catch (e) {
		return { lines: [(e as Error).message] };
	}
}
