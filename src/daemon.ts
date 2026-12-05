/**
 * The host daemon: `BUN_BE_BUN=1 omp <package>/src/daemon.ts`, or
 * `node <package>/src/daemon.ts` (Node 22.19 or later) on a computer without
 * omp, run by the LaunchAgent or systemd unit `/portal host install` writes,
 * or by `/portal host start`. Logs go to stdout, never with a secret in them.
 *
 * Exit codes: 0 when it stopped on purpose (a signal, every relay refused the
 * room, the pairing removed), so the service manager leaves it stopped; 1 when
 * it couldn't start (not paired, another host serves the pairing), so the
 * service manager tries again later.
 */
import tls from "node:tls";
import { ompAgent, opencodeAgent, piAgent } from "./agents.ts";
import { configPath, besideConfig } from "./config.ts";
import { Host, type Level } from "./host.ts";
import { claim, release } from "./instance.ts";
import { spoolDir } from "./notices.ts";
import { credentialsDir, hasLocalCredentials, pushRelayUrl, shownRelay, tokensPath } from "./push.ts";
import { OpencodeBridge } from "./opencode/bridge.ts";
import { createRunner, ompLaunch, opencodeLaunch, piLaunch } from "./runner.ts";
import { openHostSocket } from "./socket.ts";

export const OVERLAY_FILE = "omp-portal-collab.yml";

function log(level: Level, text: string) {
	process.stdout.write(`${new Date().toISOString()} [${level}] ${text}\n`);
}

// Trust the OS certificate store as well as the bundled one, as the Elixir
// host does: behind TLS inspection (e.g. Cloudflare WARP) only the OS knows the
// CA. A Node without this call reads NODE_USE_SYSTEM_CA, which the service sets.
if (typeof tls.setDefaultCACertificates === "function") {
	tls.setDefaultCACertificates([...tls.getCACertificates("bundled"), ...tls.getCACertificates("system")]);
}

const running = claim();
if (running) {
	const who = running.kind === "elixir" ? `an Elixir mix portal.host (pid ${running.pid})` : `another host (pid ${running.pid})`;
	log("error", `Portal host: ${who} already serves this pairing; stop it first.`);
	process.exit(1);
}

// opencode's sessions run in its server: the bridge hosts their rooms, and starts them there.
const opencode = new OpencodeBridge({ log });
const runner = createRunner({
	launches: {
		omp: ompLaunch(besideConfig(OVERLAY_FILE)),
		pi: piLaunch,
		opencode: opencodeLaunch(req =>
			req.text === undefined ? opencode.open(req.sid) : opencode.create(req.sid, req.cwd, req.text),
		),
	},
	log,
	onExit: (sid, code) => host.exited(sid, code),
});
const host: Host = new Host(
	{ agents: [ompAgent, piAgent, opencodeAgent(opencode)], runner, openSocket: openHostSocket, log },
	{ configPath: configPath(), tokensPath: tokensPath(configPath()), spool: spoolDir() },
);

const relay = pushRelayUrl();
log(
	"info",
	relay
		? `Push: notifying Android phones and iPhones through the push relay ${shownRelay(relay)}`
		: "Push: the push relay is off (PORTAL_PUSH_RELAY=off), so phones are notified only while Portal is open",
);
if (hasLocalCredentials()) {
	log(
		"info",
		`Push: this host doesn't use the FCM/APNs credentials in ${credentialsDir()} (only the Elixir dev host does); it pushes through the relay`,
	);
}

function shutdown(reason: string, code: number) {
	host.stop(reason);
	runner.stopAll();
	opencode.stop();
	release();
	process.exit(code);
}

process.on("SIGTERM", () => shutdown("SIGTERM", 0));
process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGHUP", () => shutdown("SIGHUP", 0));

try {
	const done = host.start();
	log("info", `Portal host: serving ${host.config.name}'s omp, pi and opencode sessions to its paired phones`);
	const stop = await done;
	log("info", `Portal host: stopped: ${stop.reason}`);
	shutdown(stop.reason, stop.failed ? 1 : 0);
} catch (e) {
	log("error", `Portal host: didn't start: ${(e as Error).message}`);
	shutdown("error", 1);
}
