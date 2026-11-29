#!/usr/bin/env bash
# FM-37: inject a benchmark-A fault on the local OP devnet (docs/benchmark-a.md §6), called by the bench runner.
#   bash devnet/bench-fault.sh F1|F3 down|up <faults.jsonl>
# F1 = the sequencer's op-node (node0) stopped; F3 = the op-batcher stopped. Service names come from
# `kurtosis enclave inspect`, never guessed. "up" appends the mark line {fault, how, start_unix_ms, end_unix_ms}.
# Last stdout line: the service it acted on. Local devnet only (the enclave is this runner's).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"
fault="$1" dir="$2" marks="$3"
services="$(kurtosis enclave inspect "$ENCLAVE" 2>/dev/null | awk 'NF>1 {print $2}')"
case "$fault" in
  F1) svc="$(grep -E "^op-cl-${L2_CHAIN_ID}-node0-op-node$" <<<"$services" | head -1)" ;;
  F3) svc="$(grep -E "op-batcher" <<<"$services" | grep -E "$L2_CHAIN_ID" | head -1)" ;;
  *) echo "bench-fault: unknown fault $fault" >&2; exit 1 ;;
esac
[ -n "$svc" ] || { echo "bench-fault: no service for $fault in enclave $ENCLAVE" >&2; exit 1; }
state="$(dirname "$marks")/.fault-$fault.start"
now_ms() { date +%s%3N; }
if [ "$dir" = "down" ]; then
  kurtosis service stop "$ENCLAVE" "$svc" >/dev/null
  now_ms >"$state"
else
  [ -f "$state" ] || { echo "bench-fault: $fault was never stopped" >&2; exit 1; }
  end="$(now_ms)"
  kurtosis service start "$ENCLAVE" "$svc" >/dev/null
  printf '{"fault":"%s","how":"kurtosis service stop %s","start_unix_ms":%s,"end_unix_ms":%s}\n' "$fault" "$svc" "$(cat "$state")" "$end" >>"$marks"
  rm -f "$state"
fi
echo "kurtosis service stop $svc"
