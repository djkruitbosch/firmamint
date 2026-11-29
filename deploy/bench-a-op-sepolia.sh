#!/usr/bin/env bash
# FM-38 (workstream A step A2): run the FM-37 benchmark harness (`npm run bench-a`, profile `op-sepolia`) once on OP
# Sepolia (11155420) with Sepolia (11155111) as L1, against the FM-5 contracts in deploy/op-sepolia.json.
# SIMULATED / PROTOTYPE, testnet ETH only, no value. Run by .github/workflows/milestone-op-sepolia.yml (job `bench-a`)
# after a merge into dev that changes deploy/bench-a-op-sepolia.run; never by hand from a routine (CLAUDE.md).
#
#   FM_RPC=<OP Sepolia RPC> FM_L1_RPC=<Sepolia RPC> FM_FUNDER_KEY=<testnet-only deployer key, env only> \
#     bash deploy/bench-a-op-sepolia.sh
#
# Fails closed: both RPCs must answer their chain id and the contracts must be live. The runner makes 8 fresh keys in
# memory, checks the worst case of the whole plan (Σ gas × fee ceiling + 3 × L1 fee estimate) against what a key gets,
# then funds each with 0.001 OP Sepolia ETH through the capped funder (≤ 0.002 per key, ≤ 0.01 per run, DJ
# D-20261125-26). FM-36 profile: 1 op/s, 100 valid ops per class, no faults (shared public network). The RPC URLs and
# the key are never printed or written (rpc_label only). Results: theos-is/.work-bench-a-op-sepolia/ (raw.csv,
# summary.md, summary.json, fundings.json) for the artifact `bench-a-op-sepolia`, and summary.md in the job summary.
set -euo pipefail

OP_SEPOLIA=11155420
SEPOLIA=11155111
EXPLORER="https://sepolia-optimism.etherscan.io"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JSON="$REPO_DIR/deploy/op-sepolia.json"
OUT="$REPO_DIR/theos-is/.work-bench-a-op-sepolia"
RPC="${FM_RPC:-}"
L1_RPC="${FM_L1_RPC:-}"

[ -n "$RPC" ] || { echo "bench-a op-sepolia: FM_RPC is not set" >&2; exit 1; }
[ -n "$L1_RPC" ] || { echo "bench-a op-sepolia: FM_L1_RPC is not set" >&2; exit 1; }
[ -n "${FM_FUNDER_KEY:-}" ] || { echo "bench-a op-sepolia: FM_FUNDER_KEY is not set (GitHub environment testnet)" >&2; exit 1; }
got="$(cast chain-id --rpc-url "$RPC")" || { echo "bench-a op-sepolia: no answer from the L2 RPC" >&2; exit 1; }
[ "$got" = "$OP_SEPOLIA" ] || { echo "bench-a op-sepolia: L2 RPC has chain id $got, expected $OP_SEPOLIA; refusing" >&2; exit 1; }
got="$(cast chain-id --rpc-url "$L1_RPC")" || { echo "bench-a op-sepolia: no answer from the L1 RPC" >&2; exit 1; }
[ "$got" = "$SEPOLIA" ] || { echo "bench-a op-sepolia: L1 RPC has chain id $got, expected $SEPOLIA; refusing" >&2; exit 1; }
[ "$(jq -r .chainId "$JSON")" = "$OP_SEPOLIA" ] || { echo "bench-a op-sepolia: deploy/op-sepolia.json is not for $OP_SEPOLIA" >&2; exit 1; }
FM_REGISTRY="$(jq -r .contracts.InstanceRegistry "$JSON")"
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$JSON")"
for a in "$FM_REGISTRY" "$FM_ANCHOR"; do
  [ "$(cast code --rpc-url "$RPC" "$a")" != "0x" ] || { echo "bench-a op-sepolia: no contract at $a on $OP_SEPOLIA" >&2; exit 1; }
done
FUNDER="$(jq -r .deployer "$JSON")"
balance="$(cast balance --rpc-url "$RPC" "$FUNDER")"
# The run sends at most 0.01 (0.008 planned); ask for 0.011 so the funding txs' own fees fit too.
python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= 11 * 10**15 else 1)' "$balance" || { echo "bench-a op-sepolia: deployer $FUNDER has less than 0.011 OP Sepolia ETH" >&2; exit 1; }
echo "funder $FUNDER (testnet deployer), balance $(cast from-wei "$balance") ETH on chain $OP_SEPOLIA"

rm -rf "$OUT"
export FM_RPC="$RPC" FM_L1_RPC="$L1_RPC" FM_REGISTRY FM_ANCHOR FM_FUNDER_KEY FM_BENCH_PROFILE=op-sepolia FM_BENCH_OUT="$OUT" \
  FM_BENCH_RPC_LABEL="${FM_BENCH_RPC_LABEL:-op-sepolia-provider}" FM_COMMIT="$(git -C "$REPO_DIR" rev-parse HEAD)"
cd "$REPO_DIR/theos-is"
set +e
npm run --silent bench-a 2>&1 | tee "$OUT.log"
code="${PIPESTATUS[0]}"
set -e
unset FM_FUNDER_KEY

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Benchmark A2 on OP Sepolia (chain $OP_SEPOLIA, L1 $SEPOLIA, SIMULATED / PROTOTYPE)"
    echo
    echo "**$(grep -m1 '^bench-a: ' "$OUT.log" || echo "bench-a: no result line (exit $code)")**"
    echo
    if [ -f "$OUT/fundings.json" ]; then
      echo "**Fundings** (testnet deployer, DJ's caps 0.002 per key / 0.01 per run), total $(jq -r .total_wei "$OUT/fundings.json") wei:"
      jq -r --arg x "$EXPLORER" '.fundings[] | "- \(.address): \(.wei) wei, [tx](\($x)/tx/\(.tx))"' "$OUT/fundings.json"
      echo
    fi
    [ -f "$OUT/summary.md" ] && cat "$OUT/summary.md"
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$OUT.log"
exit "$code"
