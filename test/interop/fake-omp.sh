#!/bin/sh
# A stand-in omp for the interop check: answers from $FAKE_OMP_DIR, records sessions it is asked to start.
d="$FAKE_OMP_DIR"
case "$1 $2" in
  "collab list") cat "$d/list.json" ;;
  "collab link") echo "{\"version\":1,\"instanceId\":\"$3\",\"generation\":1,\"access\":\"control\",\"url\":\"$(cat "$d/link.txt")\"}" ;;
  "session lease") echo '{"held":[],"unknown":[]}' ;;
  "config get") echo '{"key":"collab.autoStart","value":"control"}' ;;
  "config list") echo '{"collab.autoStart":{"value":"control"}}' ;;
  "config set"|"config reset") echo ok ;;
  *) echo "$*" >> "$d/started.txt"; exec sleep 60 ;;
esac
