#!/usr/bin/env bash
# FM-37, workstream A step A1: benchmark harness + OP Stack baseline on the local OP devnet (method:
# docs/benchmark-a.md). Runs the `devnet` profile (warm-up, steady 1/5/20 op/s) and then the faults F1 (sequencer's
# op-node stopped), F2 (RPC gate closed, by the runner) and F3 (op-batcher stopped), 60 s each.
# SIMULATED / PROTOTYPE, devnet ETH only, no public network: the runner refuses any chain pair but L1 3151908 / L2 2151908.
# Usage: bash devnet/bench-a.sh   (after devnet/up.sh and devnet/deploy.sh)
#
# Keys: public devnet test keys only, in one env var, never printed: dev accounts 5-12 of Foundry's public test words
# (deploy.sh uses 1 and 2, milestone.sh 3, forced-inclusion.sh 4).
# Output: theos-is/.work-bench-a/{raw.csv,faults.jsonl,summary.md,summary.json} (git-ignored; the CI job uploads it as
# the artifact bench-a-devnet) and summary.md appended to $GITHUB_STEP_SUMMARY when set.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

RPC="$(devnet_rpc "$L2_SERVICE")"
devnet_require_chain "$RPC" "$L2_CHAIN_ID"
L1_RPC="$(devnet_rpc "$L1_SERVICE")"
devnet_require_chain "$L1_RPC" "$L1_CHAIN_ID"
[ "$(jq -r .chainId "$REPO_DIR/deploy/devnet.json")" = "$L2_CHAIN_ID" ] || { echo "devnet bench-a: deploy/devnet.json is not for chain $L2_CHAIN_ID" >&2; exit 1; }
FM_REGISTRY="$(jq -r .contracts.InstanceRegistry "$REPO_DIR/deploy/devnet.json")"
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$REPO_DIR/deploy/devnet.json")"
[ "$(cast code --rpc-url "$RPC" "$FM_ANCHOR")" != "0x" ] || { echo "devnet bench-a: no AuditAnchor at $FM_ANCHOR (run devnet/deploy.sh first)" >&2; exit 1; }

DEV_WORDS="test test test test test test test test test test test junk"
FM_BENCH_KEYS=""
for i in 5 6 7 8 9 10 11 12; do
  k="$(cast wallet private-key "$DEV_WORDS" "$i")"
  if [ "$(cast balance --rpc-url "$RPC" "$(cast wallet address --private-key "$k")")" = "0" ]; then
    echo "devnet bench-a: dev account $i has no devnet ETH (fund_dev_accounts off?)" >&2
    exit 1
  fi
  FM_BENCH_KEYS="${FM_BENCH_KEYS:+$FM_BENCH_KEYS,}$k"
done
unset k
OUT="$REPO_DIR/theos-is/.work-bench-a"
rm -rf "$OUT"
FM_BENCH_IMAGES="$(grep -oE '(image|el_image|cl_image): *"[^"]+"' "$DEVNET_DIR/network_params.yaml" | sed -E 's/.*"([^"]+)"/\1/' | sed -E 's#.*/##' | paste -sd' ' -)"
export FM_RPC="$RPC" FM_L1_RPC="$L1_RPC" FM_REGISTRY FM_ANCHOR FM_BENCH_KEYS FM_BENCH_PROFILE=devnet FM_BENCH_OUT="$OUT" \
  FM_BENCH_FAULT_CMD="$DEVNET_DIR/bench-fault.sh" FM_BENCH_IMAGES

cd "$REPO_DIR/theos-is"
log="$(mktemp -p "$REPO_DIR/theos-is" .work-bench-log.XXXXXX)"
set +e
timeout 5220 npm run --silent bench-a 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
set -e
unset FM_BENCH_KEYS

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "**$(grep -m1 '^bench-a: ' "$log" || echo "bench-a: no result line (exit $code)")**"
    echo
    if [ -f "$OUT/summary.md" ]; then cat "$OUT/summary.md"; fi
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
