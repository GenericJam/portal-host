/**
 * Every test runs against a throwaway home: no test reads or writes the real
 * ~/.config/portal, ~/.omp, ~/.pi, opencode's server, the push relay or a
 * public Collab relay.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "omp-portal-test-"));
process.env.HOME = home;
process.env.PORTAL_HOST_CONFIG = join(home, ".config", "portal", "mac_host.json");
process.env.PORTAL_NOTIFY_DIR = join(home, ".config", "portal", "notify");
process.env.PORTAL_PUSH_RELAY = "http://127.0.0.1:9/never";
process.env.PORTAL_OMP = "/nonexistent/omp";
process.env.PORTAL_REX = "/nonexistent/rex";
process.env.PORTAL_OMP_SESSIONS = join(home, "sessions");
process.env.PORTAL_PI = "/nonexistent/pi";
process.env.PORTAL_PI_SESSIONS = join(home, "pi-sessions");
// A Unix socket's path is short (104 bytes on macOS): the registry gets a short directory of its own.
process.env.PORTAL_PI_RUN = mkdtempSync("/tmp/ph-");
process.env.PORTAL_PI_RELAY = "ws://127.0.0.1:9";
process.env.PORTAL_OPENCODE = "/nonexistent/opencode";
process.env.XDG_STATE_HOME = join(home, "state");
delete process.env.PORTAL_OPENCODE_URL;
delete process.env.PI_CODING_AGENT_DIR;
delete process.env.PI_CODING_AGENT_SESSION_DIR;
delete process.env.PORTAL_RELAY;
delete process.env.PORTAL_RELAY_FALLBACK;
delete process.env.PORTAL_PUSH_DIR;
