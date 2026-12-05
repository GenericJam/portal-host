#!/bin/sh
# Interop check for opencode: Portal's own clients (Elixir: Portal.Collab.MacDirectory
# and Portal.Collab.Session) against a real OpenCode 2 server, through a local relay
# (portal-relay), with the directory host (and its opencode bridge) running on Node.
#
#     test/interop/run-opencode.sh [<portal checkout>] [<portal-relay checkout>]
#
# Defaults: $PORTAL_DIR or ~/code/portal, $PORTAL_RELAY_DIR or ~/code/portal-relay.
# Needs Elixir, Node 22.19 or later, npm and Bun: opencode ($OPENCODE_VERSION, default
# the latest 2.x of @opencode/cli) is installed into a temporary prefix and runs as an
# isolated `opencode serve` (its own password, database and XDG directories), with a
# stand-in model (opencode-fake.ts, an OpenAI-compatible endpoint), so no API key is
# needed. Everything runs with a temporary HOME and directory: no real pairing,
# opencode, omp, pi or push relay is touched.
#
# The phone resumes a saved opencode session, joins it, checks the snapshot, a
# slash command run as one (an unknown /word sent as a prompt), a streamed reply,
# a prompt steered in while a run streams, an abort, a permission answered once, a
# question answered, a question answered on the computer (through opencode's API:
# the phone's goes away), the notices, then starts a new opencode session.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
portal=${1:-${PORTAL_DIR:-$HOME/code/portal}}
relay_dir=${2:-${PORTAL_RELAY_DIR:-$HOME/code/portal-relay}}
bun=${BUN:-$(command -v bun || command -v omp)}

t=$(mktemp -d /tmp/portal-host-opencode.XXXXXX)
pids=""
cleanup() {
	for p in $pids; do kill "$p" 2>/dev/null || true; done
	pkill -f "$t/npm" 2>/dev/null || true
	rm -rf "$t"
}
trap cleanup EXIT INT TERM

free_port() { node -e 'const s = require("node:net").createServer().listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); })'; }
relay_port=$(free_port)
oc_port=$(free_port)

echo "== opencode ${OPENCODE_VERSION:-2} (@opencode/cli) into $t/npm"
npm install --silent --no-audit --no-fund --prefix "$t/npm" "@opencode/cli@${OPENCODE_VERSION:-2}" >"$t/npm.log" 2>&1 || {
	cat "$t/npm.log"
	exit 1
}
oc="$t/npm/node_modules/.bin/opencode"
"$oc" --version

mkdir -p "$t/home" "$t/work/project" "$t/config/opencode" "$t/state" "$t/data" "$t/cache"
# opencode, the CLI and the host run with this HOME and these directories; Elixir keeps the real HOME (Hex).
h="$t/home"
password=$(node -e 'console.log(require("node:crypto").randomBytes(18).toString("base64url"))')
export XDG_CONFIG_HOME="$t/config" XDG_STATE_HOME="$t/state" XDG_DATA_HOME="$t/data" XDG_CACHE_HOME="$t/cache"
export OPENCODE_DB="$t/opencode.db" OPENCODE_PASSWORD="$password"
export PORTAL_HOST_CONFIG="$t/home/.config/portal/mac_host.json"
export PORTAL_NOTIFY_DIR="$t/notify"
export PORTAL_OMP=/nonexistent/omp
export PORTAL_PI=/nonexistent/pi
export PORTAL_OPENCODE="$oc"
export PORTAL_OPENCODE_URL="http://127.0.0.1:$oc_port"
export PORTAL_PI_RELAY="ws://localhost:$relay_port"
export PORTAL_REX=/nonexistent/rex
export PORTAL_PUSH_RELAY=off
export SHELL=/bin/sh
unset BUN_BE_BUN

echo "== stand-in model"
BUN_BE_BUN=1 "$bun" "$here/opencode-fake.ts" "$t/fake.port" >"$t/fake.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 50); do
	test -s "$t/fake.port" && break
	sleep 0.1
done
fake_port=$(cat "$t/fake.port")
# The stand-in model, a shell that asks first, a slash command, and this package as a plugin (it loads; notify_phone
# stays off: no push).
cat >"$t/config/opencode/opencode.json" <<EOF
{
  "model": "portal-test/scripted",
  "providers": {
    "portal-test": {
      "name": "Portal test",
      "package": "@opencode/ai/providers/openai-compatible",
      "settings": { "baseURL": "http://127.0.0.1:$fake_port/v1", "apiKey": "x" },
      "models": { "scripted": { "name": "Scripted" } }
    }
  },
  "permissions": [{ "action": "shell", "resource": "*", "effect": "ask" }],
  "commands": { "portal-test-cmd": { "description": "Interop: a command the phone runs", "template": "Command said \$ARGUMENTS" } },
  "plugins": ["$root"]
}
EOF

echo "== opencode serve on $oc_port"
(cd "$t/work/project" && HOME="$h" exec "$oc" serve --hostname 127.0.0.1 --port "$oc_port") >"$t/serve.log" 2>&1 &
pids="$pids $!"
api() { curl -s -u "opencode:$password" -H 'content-type: application/json' "$@"; }
for _ in $(seq 1 100); do
	api "$PORTAL_OPENCODE_URL/api/info" >/dev/null 2>&1 && break
	sleep 0.2
done

echo "== a saved opencode session (before pairing: no host runs)"
saved=$(api -X POST "$PORTAL_OPENCODE_URL/api/session" -d "{\"location\":{\"directory\":\"$t/work/project\"}}" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).data.id))')
api -X POST "$PORTAL_OPENCODE_URL/api/session/$saved/prompt" -d '{"text":"Saved opencode question"}' >/dev/null
for _ in $(seq 1 100); do
	api "$PORTAL_OPENCODE_URL/api/session/active" | grep -q "$saved" || break
	sleep 0.2
done
printf '%s\n%s\n' "$PORTAL_OPENCODE_URL" "$password" >"$t/opencode.txt"

echo "== relay (portal-relay) on $relay_port"
(cd "$relay_dir" && PORT=$relay_port BIND_ADDRESS=127.0.0.1 LOG_LEVEL=warning MIX_ENV=dev exec mix run --no-halt) >"$t/relay.log" 2>&1 &
pids="$pids $!"
for _ in $(seq 1 150); do
	nc -z 127.0.0.1 "$relay_port" 2>/dev/null && break
	sleep 0.2
done

echo "== pair (Node)"
HOME="$h" node "$root/src/cli.ts" pair --relay "ws://localhost:$relay_port" --no-fallback --name OpencodeInterop --text >"$t/pair.out" 2>&1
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
if (cd "$portal" && env -u XDG_CONFIG_HOME -u XDG_STATE_HOME -u XDG_DATA_HOME -u XDG_CACHE_HOME MIX_ENV=test mix run --no-start "$here/opencode-phone.exs" "$t" "$saved"); then
	status=0
else
	status=1
	echo "--- host log"
	cat "$t/host.log"
fi
code=$(cat "$t/code.txt")
for f in "$t/host.log" "$t/serve.log" "$t/data" "$t/opencode.db"; do
	if grep -rqs -F "$code" "$f"; then
		echo "FAIL: the pairing code reached $f"
		status=1
	fi
done
for f in "$t/host.log" "$t/pair.out"; do
	if grep -q -F "$password" "$f"; then
		echo "FAIL: opencode's password reached $f"
		status=1
	fi
done
if grep -qs "/r/" "$t/host.log"; then
	echo "FAIL: a session link reached the host's log"
	status=1
fi
if ! [ -d "$t/secure_store" ]; then
	echo "FAIL: the phone client didn't use the isolated secure store"
	status=1
fi
if [ "$(portal_state)" != "$before" ]; then
	echo "FAIL: the phone client wrote into $portal/tmp/secure_store"
	status=1
fi
exit $status
