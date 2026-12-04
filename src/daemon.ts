/**
 * The host daemon: `BUN_BE_BUN=1 omp <plugin>/src/daemon.ts`, run by the
 * LaunchAgent or systemd unit `/portal host install` writes, or by
 * `/portal host start`. Logs go to stdout, never with a secret in them.
 *
 * Exit codes: 0 when it stopped on purpose (a signal, every relay refused the
 * room, the pairing removed), so the service manager leaves it stopped; 1 when
 * it couldn't start (not paired, another host serves the pairing), so the
 * service manager tries again later.
 */
import tls from "node:tls";
import { configPath, besideConfig } from "./config.ts";
import { Host, type Level } from "./host.ts";
import { claim, release } from "./instance.ts";
import { spoolDir } from "./notices.ts";
import { cliOmp } from "./omp.ts";
import { credentialsDir, hasLocalCredentials, pushRelayUrl, shownRelay, tokensPath } from "./push.ts";
import { createRunner } from "./runner.ts";
import { openHostSocket } from "./socket.ts";

export const OVERLAY_FILE = "omp-portal-collab.yml";

function log(level: Level, text: string) {
	process.stdout.write(`${new Date().toISOString()} [${level}] ${text}\n`);
}

// Trust the OS certificate store as well as Bun's bundled one, as the Elixir
// host does: behind TLS inspection (e.g. Cloudflare WARP) only the OS knows the CA.
tls.setDefaultCACertificates([...tls.getCACertificates("bundled"), ...tls.getCACertificates("system")]);

const running = claim();
if (running) {
	const who = running.kind === "elixir" ? `an Elixir mix portal.host (pid ${running.pid})` : `another host (pid ${running.pid})`;
	log("error", `Portal host: ${who} already serves this pairing; stop it first.`);
	process.exit(1);
}

const runner = createRunner({ overlay: besideConfig(OVERLAY_FILE), log, onExit: (sid, code) => host.exited(sid, code) });
const host: Host = new Host(
	{ omp: cliOmp, runner, openSocket: openHostSocket, log },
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
	release();
	process.exit(code);
}

process.on("SIGTERM", () => shutdown("SIGTERM", 0));
process.on("SIGINT", () => shutdown("SIGINT", 0));
process.on("SIGHUP", () => shutdown("SIGHUP", 0));

try {
	const done = host.start();
	log("info", `Portal host: serving ${host.config.name}'s omp sessions to its paired phones`);
	const stop = await done;
	log("info", `Portal host: stopped: ${stop.reason}`);
	shutdown(stop.reason, stop.failed ? 1 : 0);
} catch (e) {
	log("error", `Portal host: didn't start: ${(e as Error).message}`);
	shutdown("error", 1);
}
