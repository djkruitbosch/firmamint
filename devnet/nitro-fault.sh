#!/usr/bin/env bash
# FM-41 part 3: inject a benchmark-A fault on the local Nitro testnode (docs/benchmark-a.md §8.3), called by the runner.
#   bash devnet/nitro-fault.sh F1|F3 down|up <faults.jsonl>
# F1 = the sequencer stopped; F3 = the batch poster (`poster`) stopped. Service names come from `docker compose ps`
# in the testnode checkout, never guessed. "up" appends the mark line {fault, how, start_unix_ms, end_unix_ms}.
# Last stdout line: what it did. Local testnode only (this runner's containers). F2 is the runner's own RPC gate.
# F1b (§8.3, timing only) rides on F1: before the stop one 0-value L2 tx is signed from the testnode funnel; during the
# outage it goes into the L1 Inbox (`sendL2Message`); devnet/nitro-bench.sh checks after the run whether and when the
# sequencer included it. An F1b error is recorded in its state file and never fails F1. The funnel key is the
# testnode's public dev key, derived here into an env var for node, never printed, sent to the local L1 RPC only.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/nitro-env.sh"
fault="$1" dir="$2" marks="$3"
case "$fault" in
  F1) want="sequencer" ;;
  F3) want="poster" ;;
  *) echo "nitro-fault: unknown fault $fault" >&2; exit 1 ;;
esac
# `config --services` lists every service of the compose project, stopped ones too (`ps --services` lists running
# ones only, so "up" never found the service "down" had stopped).
svc="$(nitro_compose config --services | grep -x "$want" | head -1 || true)"
[ -n "$svc" ] || { echo "nitro-fault: no service $want for $fault in the testnode" >&2; exit 1; }
state="$(dirname "$marks")/.fault-$fault.start"
now_ms() { date +%s%3N; }
f1b_state="$(dirname "$marks")/f1b-state.json"
f1b() {
  FM_NITRO_FUNNEL_KEY="$(nitro_funnel_key)" FM_RPC="$NITRO_L2_RPC" FM_L1_RPC="$NITRO_L1_RPC" \
    node "$REPO_DIR/theos-is/dist/src/adapter/nitro-f1b.js" "$1" "$f1b_state" >&2 || echo "nitro-fault: F1b $1 failed (F1 goes on)" >&2
}
if [ "$dir" = "down" ]; then
  if [ "$fault" = "F1" ]; then
    export FM_ARB_INBOX="${FM_ARB_INBOX:-$(nitro_inbox)}"
    f1b prepare
  fi
  nitro_compose stop "$svc" >/dev/null 2>&1
  now_ms >"$state"
  if [ "$fault" = "F1" ] && [ -f "$f1b_state" ]; then f1b send; fi
else
  [ -f "$state" ] || { echo "nitro-fault: $fault was never stopped" >&2; exit 1; }
  end="$(now_ms)"
  nitro_compose start "$svc" >/dev/null 2>&1
  if [ "$fault" = "F1" ]; then now_ms >"$(dirname "$marks")/f1b-sequencer-back.ms"; fi
  printf '{"fault":"%s","how":"docker compose stop %s","start_unix_ms":%s,"end_unix_ms":%s}\n' "$fault" "$svc" "$(cat "$state")" "$end" >>"$marks"
  rm -f "$state"
fi
echo "docker compose stop $svc"
