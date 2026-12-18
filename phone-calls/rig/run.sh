#!/usr/bin/env bash
# rig/run.sh — ring each number with the scripted test caller and print how each voice did.
#
#   rig/run.sh [script.json] <number>...       e.g. rig/run.sh 447441108465 447441112465
#
# Each call is free (Andrews & Arnold's internet route into the number) and is picked up only by a
# bridge that admits this caller: PHONE_CALLS_TEST_FROM="?<name>", the name being
# PHONE_DIAL_FROM, read from ~/.config/iterate-mind-iterate/phone-rig-from unless set (a secret:
# anyone who calls with it gets a test call). Results go to rig/out/<time>-<number>/: call.wav
# (stereo, this caller left, the line right) and report.json (converse.go says what each timing is).
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
script="$here/standard/script.json"
if [[ "${1:-}" == *.json ]]; then script=$1; shift; fi
[[ $# -gt 0 ]] || { echo "usage: rig/run.sh [script.json] <number>..." >&2; exit 2; }
export PHONE_DIAL_FROM=${PHONE_DIAL_FROM:-$(cat ~/.config/iterate-mind-iterate/phone-rig-from)}
# the lines' own bridges hold 5062 upwards, one port each
export PHONE_DIAL_PORT=${PHONE_DIAL_PORT:-5090}
bin=${PHONE_RIG_BIN:-$here/../jeeves-phone}
for number in "$@"; do
  digits=${number//[^0-9]/}
  out="$here/out/$(date -u +%Y%m%dT%H%M%SZ)-$digits"
  mkdir -p "$here/out"
  echo "== +$digits → $out" >&2
  "$bin" converse "sip:+$digits@aa.org.uk" "$script" "$out" >/dev/null 2>"$out.log" || { echo "   failed: $(tail -1 "$out.log")" >&2; continue; }
  python3 - "$out/report.json" <<'PY'
import json, sys
r = json.load(open(sys.argv[1]))
f = lambda v: "-" if v is None else f"{v} ms"
print(f"   opening starts {f(r['openingStartMs'])}, runs {f(r['openingMs'])}")
for t in r["turns"]:
    line = f"   {t['say']:<14} reply after {f(t.get('replyLatencyMs'))}, runs {f(t.get('replyMs'))}"
    if t.get("interrupt"): line += f"; talked over at {t['interrupt']['atMs']} ms, stopped {f(t['interrupt'].get('stopMs'))} later"
    if "hangupMs" in t or t.get("note") == "not hung up on": line += f"; hung up {f(t.get('hangupMs'))} after"
    if t.get("note"): line += f"  ({t['note']})"
    print(line)
print(f"   ended by {r['endedBy']} after {r['seconds']:.1f} s")
PY
  sleep 3
done
