/**
 * Every test runs against a throwaway home: no test reads or writes the real
 * ~/.config/portal, ~/.omp or the push relay.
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
delete process.env.PORTAL_RELAY;
delete process.env.PORTAL_RELAY_FALLBACK;
delete process.env.PORTAL_PUSH_DIR;
