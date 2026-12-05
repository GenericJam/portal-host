#!/bin/sh
# Interop check for pi: Portal's own clients (Elixir: Portal.Collab.MacDirectory
# and Portal.Collab.Session) against a real pi with this package's pi
# extension, through a local relay (portal-relay), with the directory host
# running on Node.
#
#     test/interop/run-pi.sh [<portal checkout>] [<portal-relay checkout>]
#
# Defaults: $PORTAL_DIR or ~/code/portal, $PORTAL_RELAY_DIR or ~/code/portal-relay.
# Needs Elixir, Node 22.19 or later and npm: pi ($PI_VERSION, default the
# latest) is installed into a temporary prefix, and answers with a stand-in
# model (pi-fake.ts), so no API key is needed. Everything runs with a
# temporary HOME and directory: no real pairing, pi, omp or push relay is
# touched. pi downloads fd and ripgrep on its first start.
#
# The phone resumes a saved pi session (the host starts pi headless, in a
# pseudo-terminal), joins it, checks the snapshot, prompts, runs a slash
# command (an extension's; pi's own /model is refused), aborts a run (a slash
# command sent while it streamed is dropped with it), answers a confirm, then starts a
# new pi session.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
portal=${1:-${PORTAL_DIR:-$HOME/code/portal}}
relay_dir=${2:-${PORTAL_RELAY_DIR:-$HOME/code/portal-relay}}

t=$(mktemp -d /tmp/portal-host-pi.XXXXXX)
pids=""
cleanup() {
	for p in $pids; do kill "$p" 2>/dev/null || true; done
	pkill -f "$t/npm" 2>/dev/null || true
	rm -rf "$t"
}
trap cleanup EXIT INT TERM

free_port() { node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })'; }
relay_port=$(free_port)

echo "== pi ${PI_VERSION:-latest} into $t/npm"
npm install --silent --no-audit --no-fund --prefix "$t/npm" "@earendil-works/pi-coding-agent@${PI_VERSION:-latest}" >"$t/npm.log" 2>&1 || {
	cat "$t/npm.log"
	exit 1
}
pi="$t/npm/node_modules/.bin/pi"

mkdir -p "$t/home" "$t/work" "$t/run"
# pi, the CLI and the host run with this HOME; Elixir keeps the real one (Hex).
h="$t/home"
export PORTAL_HOST_CONFIG="$t/home/.config/portal/mac_host.json"
export PORTAL_NOTIFY_DIR="$t/notify"
export PORTAL_OMP=/nonexistent/omp
export PORTAL_PI="$pi"
export PORTAL_PI_RUN="$t/run"
export PORTAL_PI_RELAY="ws://localhost:$relay_port"
export PORTAL_REX=/nonexistent/rex
export PORTAL_PUSH_RELAY=off
export SHELL=/bin/sh
export PORTAL_OPENCODE=/nonexistent/opencode
unset PI_CODING_AGENT_DIR PI_CODING_AGENT_SESSION_DIR PORTAL_PI_SESSIONS BUN_BE_BUN PORTAL_OPENCODE_URL XDG_STATE_HOME

echo "== pi install (this package and the stand-in model)"
HOME="$h" "$pi" install "$root" >"$t/install.log" 2>&1 || { cat "$t/install.log"; exit 1; }
HOME="$h" "$pi" install "$here/pi-fake.ts" >>"$t/install.log" 2>&1 || { cat "$t/install.log"; exit 1; }
settings="$h/.pi/agent/settings.json"
node -e '
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
fs.writeFileSync(process.argv[1], JSON.stringify({ ...s, defaultProvider: "portal-test", defaultModel: "scripted" }));
' "$settings"

echo "== a saved pi session (pi --print, before pairing: it isn't shared)"
(cd "$t/work" && HOME="$h" "$pi" -p "Saved pi question" >"$t/print.out" 2>&1) || { cat "$t/print.out"; exit 1; }

echo "== relay (portal-relay) on $relay_port"
(cd "$relay_dir" && PORT=$relay_port BIND_ADDRESS=127.0.0.1 LOG_LEVEL=warning MIX_ENV=dev exec mix run --no-halt) >"$t/relay.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 150); do
	nc -z 127.0.0.1 "$relay_port" 2>/dev/null && break
	sleep 0.2
done

echo "== pair (Node)"
HOME="$h" node "$root/src/cli.ts" pair --relay "ws://localhost:$relay_port" --no-fallback --name PiInterop --text >"$t/pair.out" 2>&1
sed -n 's/^Code: //p' "$t/pair.out" >"$t/code.txt"
test -s "$t/code.txt" || { cat "$t/pair.out"; exit 1; }

echo "== host (Node daemon)"
HOME="$h" NODE_USE_SYSTEM_CA=1 node "$root/src/daemon.ts" >"$t/host.log" 2>&1 &
pids="$pids $!"

# What the phone client may write into the portal checkout (its secure store): nothing, checked after.
portal_state() { (cd "$portal" && find tmp/secure_store -newer "$t/started" -print 2>/dev/null; ls -la tmp/secure_store 2>/dev/null) | cksum; }
touch "$t/started"
before=$(portal_state)
echo "== phone (Elixir, Portal.Collab.MacDirectory + Portal.Collab.Session)"
if (cd "$portal" && MIX_ENV=test mix run --no-start "$here/pi-phone.exs" "$t"); then
	status=0
else
	status=1
	echo "--- host log"
	cat "$t/host.log"
fi
code=$(cat "$t/code.txt")
for f in "$t/host.log" "$settings"; do
	if grep -q -F "$code" "$f"; then
		echo "FAIL: the pairing code reached $f"
		status=1
	fi
done
if ! [ -d "$t/secure_store" ]; then
	echo "FAIL: the phone client didn't use the isolated secure store"
	status=1
fi
if grep -rqs "/r/" "$t/run"; then
	echo "FAIL: a session link reached the registry directory"
	status=1
fi
if [ "$(portal_state)" != "$before" ]; then
	echo "FAIL: the phone client wrote into $portal/tmp/secure_store"
	status=1
fi
exit $status
