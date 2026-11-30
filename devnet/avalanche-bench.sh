#!/usr/bin/env bash
# FM-42 part 2b, workstream A step A4: the FM-37 harness on the local Avalanche L1 (docs/benchmark-a.md §9), profile
# `avalanche-local`: warm-up, steady 1/5/20 op/s, then F2 (RPC gate closed, by the runner), F5 (1 of 5 validators
# stopped) and F5b (2 of 5 stopped), 60 s each. SIMULATED / PROTOTYPE, local test tokens only, local only: the runner
# refuses any chain but 7311020 (and 43113 / 43114 / 43112 by name).
# Usage: bash devnet/avalanche-bench.sh   (after devnet/avalanche-up.sh)
#
# Keys: public test keys only, never printed: the CLI's local test key ewoq (read by avalanche-prep.ts from the CLI,
# not from this repo; prefunded by the `--test-defaults` genesis; funder and deployer) and 8 senders, dev accounts 5-12 of Foundry's public test words (as
# A1), topped up inside the L1 by src/adapter/avalanche-prep.ts, which also deploys the FM-4 contracts.
# Output: theos-is/.work-bench-a/{raw.csv,faults.jsonl,summary.md,summary.json,fundings.json,validators-end.txt}
# (git-ignored; the CI job uploads it as the artifact bench-a-avalanche-local) and summary.md appended to
# $GITHUB_STEP_SUMMARY when set.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/avalanche-env.sh"
[ -f "$AVA_STATE" ] || { echo "avalanche-bench: no $AVA_STATE (run devnet/avalanche-up.sh first)" >&2; exit 1; }
RPC="$(jq -r .rpc "$AVA_STATE")"
RPC_PORT="$(jq -r .rpcPort "$AVA_STATE")"
SUBNET_ID="$(jq -r .subnetID "$AVA_STATE")"
ava_require_chain "$RPC"

DEV_WORDS="test test test test test test test test test test test junk"
FM_BENCH_KEYS=""
for i in 5 6 7 8 9 10 11 12; do
  FM_BENCH_KEYS="${FM_BENCH_KEYS:+$FM_BENCH_KEYS,}$(cast wallet private-key "$DEV_WORDS" "$i")"
done
# avalanche-prep.ts reads the ewoq key itself (the CLI's key file, else the pinned CLI binary) and takes only the key
# of this address (the genesis allocation, checked by avalanche-up.sh). The key is never in this repo or printed.
FM_AVA_FUNDER_ADDRESS="$AVA_EWOQ_ADDRESS"
FM_AVA_KEY_FILE="$AVA_EWOQ_KEY_FILE"
FM_AVA_CLI_BIN="$AVA_BIN"
export FM_BENCH_KEYS FM_AVA_FUNDER_ADDRESS FM_AVA_KEY_FILE FM_AVA_CLI_BIN

(cd "$REPO_DIR/contracts" && forge build -q)
cd "$REPO_DIR/theos-is"
npx tsc -p tsconfig.json
prep="$(FM_RPC="$RPC" timeout 300 node dist/src/adapter/avalanche-prep.js | tail -n 1)"
unset FM_AVA_FUNDER_ADDRESS FM_AVA_KEY_FILE FM_AVA_CLI_BIN
FM_REGISTRY="$(jq -r .registry <<<"$prep")"
FM_ANCHOR="$(jq -r .anchor <<<"$prep")"
echo "avalanche-bench: FM-4 contracts on $AVA_CHAIN_ID: InstanceRegistry $FM_REGISTRY, AuditAnchor $FM_ANCHOR; $(jq '.fundings | length' <<<"$prep") senders topped up with local test tokens"

OUT="$REPO_DIR/theos-is/.work-bench-a"
rm -rf "$OUT"
mkdir -p "$OUT"
jq --argjson c "$AVA_CHAIN_ID" '{chain_id: $c, note: "local test tokens from the CLI test key ewoq, inside the local L1 only (SIMULATED / PROTOTYPE)", fundings}' <<<"$prep" >"$OUT/fundings.json"
FM_AVA_VERSIONS="$(jq -r .versions "$AVA_STATE")"
FM_AVA_SNOW="$(jq -r .snow "$AVA_STATE")"
FM_AVA_VALIDATORS_START="$(jq -r .validatorsStart "$AVA_STATE")"
export FM_RPC="$RPC" FM_REGISTRY FM_ANCHOR FM_BENCH_PROFILE=avalanche-local FM_BENCH_OUT="$OUT" \
  FM_BENCH_FAULT_CMD="$DEVNET_DIR/avalanche-fault.sh" FM_BENCH_IMAGES="$FM_AVA_VERSIONS" \
  FM_AVA_VERSIONS FM_AVA_SNOW FM_AVA_VALIDATORS_START

log="$(mktemp -p "$REPO_DIR/theos-is" .work-bench-log.XXXXXX)"
# No pipe to tee (FM-42 review): a process the run or the fault script leaves behind could hold a pipe open and hang
# the step. The run writes to the log file; `tail --pid` shows it live and ends when the run's process ends.
set +e
timeout --kill-after=30 5220 node dist/src/bench-run.js </dev/null >"$log" 2>&1 &
bench_pid=$!
tail -n +1 --pid="$bench_pid" -f "$log"
wait "$bench_pid"
code=$?
set -e
unset FM_BENCH_KEYS

# The validator set again at the end (review note b): a validator at balance 0 must not look like an F5b halt.
# Bounded (FM-42 review): 60 s for the process, 20 s per P-Chain call inside it (PCHAIN_TIMEOUT_MS).
if end_line="$(timeout --kill-after=10 60 node dist/src/adapter/avalanche-prep.js validators "http://127.0.0.1:$RPC_PORT" "$SUBNET_ID" </dev/null 2>&1 | tail -n 1)"; then
  end_ok=yes
else
  end_ok=no
fi
printf 'start: %s\nend (%s): %s\n' "$FM_AVA_VALIDATORS_START" "$end_ok" "$end_line" >"$OUT/validators-end.txt"
echo "avalanche-bench: validators at the end ($end_ok): $end_line"

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "**$(grep -m1 '^bench-a: ' "$log" || echo "bench-a: no result line (exit $code)")**"
    echo
    if [ -f "$OUT/summary.md" ]; then cat "$OUT/summary.md"; fi
    echo
    echo "### Validator set (platform.getCurrentValidators, §9.1)"
    echo
    echo "- start: $FM_AVA_VALIDATORS_START"
    echo "- end ($end_ok): $end_line"
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
[ "$end_ok" = yes ] || { echo "avalanche-bench: the validator set at the end is not 5 × 100 with balance > 0" >&2; [ "$code" != 0 ] || code=1; }
exit "$code"
