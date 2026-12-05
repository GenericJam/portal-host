#!/bin/sh
# Interop check: Portal's own phone client (Elixir, Portal.Collab.MacDirectory)
# pairs with this plugin's TS host through a local relay (portal-relay), lists,
# registers a push token, gets a notice pushed, resumes and starts sessions,
# then moves to the fallback relay when the main one stops.
#
#     test/interop/run.sh [<portal checkout>] [<portal-relay checkout>]
#
# Defaults: $PORTAL_DIR or ~/code/portal, $PORTAL_RELAY_DIR or ~/code/portal-relay.
# Needs Elixir, and omp (or Bun) to run the TS side. The TS side runs with a
# temporary HOME and directory: no real pairing, omp or push relay is touched.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
portal=${1:-${PORTAL_DIR:-$HOME/code/portal}}
relay_dir=${2:-${PORTAL_RELAY_DIR:-$HOME/code/portal-relay}}
bun=${BUN:-$(command -v omp || command -v bun)}

t=$(mktemp -d /tmp/omp-portal-interop.XXXXXX)
pids=""
cleanup() {
	for p in $pids; do kill "$p" 2>/dev/null || true; done
	pkill -f "$t/fake-omp" 2>/dev/null || true
	rm -rf "$t"
}
trap cleanup EXIT INT TERM

free_port() { BUN_BE_BUN=1 "$bun" -e 'const s = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } }); console.log(s.port); s.stop()'; }
relay_port=$(free_port)
fallback_port=$(free_port)
push_port=$(free_port)

cp "$here/fake-omp.sh" "$t/fake-omp"
mkdir -p "$t/sessions/project" "$t/work/folder" "$t/home"
saved_sid="11111111-2222-4333-8444-$(date +%s)00"
printf '%s\n' "{\"type\":\"title\",\"title\":\"Saved interop work\"}" \
	"{\"type\":\"session\",\"id\":\"$saved_sid\",\"cwd\":\"$t/work/folder\"}" >"$t/sessions/project/2026_$saved_sid.jsonl"
cat >"$t/list.json" <<EOF
{"version":1,"hosts":[{"instanceId":"interop-1","generation":1,"pid":1,"sessionId":"01a18de2-53c8-72f6-ab5a-bc6ec2b558cb","sessionName":"Interop session","cwd":"$t/work/folder","model":{"provider":"x","id":"y"},"startedAt":1,"participants":0,"relayConnected":true,"inputRequired":false,"busy":true,"access":"control"}]}
EOF
key=$(BUN_BE_BUN=1 "$bun" -e 'console.log(require("node:crypto").randomBytes(48).toString("base64url"))')
echo "ws://localhost:$relay_port/r/InteropSession01.$key" >"$t/link.txt"

export FAKE_OMP_DIR="$t"
export PORTAL_HOST_CONFIG="$t/config/mac_host.json"
export PORTAL_NOTIFY_DIR="$t/notify"
export PORTAL_OMP="$t/fake-omp"
export PORTAL_REX=/nonexistent/rex
export PORTAL_OMP_SESSIONS="$t/sessions"
export PORTAL_PI=/nonexistent/pi
export PORTAL_OPENCODE=/nonexistent/opencode
unset PORTAL_OPENCODE_URL XDG_STATE_HOME
export PORTAL_PI_RUN="$t/pi-run"
export PORTAL_PUSH_RELAY="http://127.0.0.1:$push_port/portal/push"
export SHELL=/bin/sh

echo "== relays (portal-relay) on $relay_port and $fallback_port (fallback), push relay on $push_port"
(cd "$relay_dir" && PORT=$relay_port BIND_ADDRESS=127.0.0.1 LOG_LEVEL=warning MIX_ENV=dev exec mix run --no-halt) >"$t/relay.log" 2>&1 &
echo $! >"$t/relay.pid"
pids="$pids $!"
(cd "$relay_dir" && PORT=$fallback_port BIND_ADDRESS=127.0.0.1 LOG_LEVEL=warning MIX_ENV=dev exec mix run --no-halt) >"$t/fallback.log" 2>&1 &
pids="$pids $!"
BUN_BE_BUN=1 "$bun" "$here/push-relay.ts" "$push_port" "$t/pushes.jsonl" >"$t/push.log" 2>&1 &
pids="$pids $!"
for port in $relay_port $fallback_port; do
	for _ in $(seq 1 100); do
		nc -z 127.0.0.1 "$port" 2>/dev/null && break
		sleep 0.2
	done
done

echo "== pair (TS)"
HOME="$t/home" BUN_BE_BUN=1 "$bun" "$root/src/cli.ts" pair --relay "ws://localhost:$relay_port" --fallback "ws://127.0.0.1:$fallback_port" --name Interop --text >"$t/pair.out"
sed -n 's/^Code: //p' "$t/pair.out" >"$t/code.txt"
sed -n 's/^Check words: \(.*\) (the phone.*/\1/p' "$t/pair.out" >"$t/words.txt"
test -s "$t/code.txt" || { cat "$t/pair.out"; exit 1; }

echo "== host (TS daemon)"
HOME="$t/home" BUN_BE_BUN=1 NODE_USE_SYSTEM_CA=1 "$bun" "$root/src/daemon.ts" >"$t/host.log" 2>&1 &
pids="$pids $!"

# What the phone client may write into the portal checkout (its secure store): nothing, checked after.
portal_state() { (cd "$portal" && find tmp/secure_store -newer "$t/started" -print 2>/dev/null; ls -la tmp/secure_store 2>/dev/null) | cksum; }
touch "$t/started"
before=$(portal_state)
echo "== phone (Elixir, Portal.Collab.MacDirectory)"
if (cd "$portal" && MIX_ENV=test mix run --no-start "$here/phone.exs" "$t"); then
	status=0
else
	status=1
	echo "--- host log"; cat "$t/host.log"
fi
if grep -q "interop-token-1\|$key" "$t/host.log"; then
	echo "FAIL: a secret reached the host's log"
	status=1
fi
if [ "$(portal_state)" != "$before" ]; then
	echo "FAIL: the phone client wrote into $portal/tmp/secure_store"
	status=1
fi
exit $status
