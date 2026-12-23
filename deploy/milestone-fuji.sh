#!/usr/bin/env bash
# FM-52: run the milestone "two instances, one exit" (the same `npm run milestone` as FM-24 on OP Sepolia: steps 1-5,
# E3 through an RPC gate, E6 scan, E9 level 2, E10 against LocalAdapter) on Avalanche Fuji (43113) against the
# contracts in deploy/fuji.json (written by deploy/testnet.sh with FM_CHAIN_ID=43113 in the same job).
# SIMULATED / PROTOTYPE, Fuji test AVAX only, no value. Run by .github/workflows/milestone-fuji.yml after a
# merge into dev; never by hand from a routine (CLAUDE.md).
#
#   FM_RPC=<Fuji C-Chain RPC> FM_FUNDER_KEY=<testnet-only deployer key, env only> bash deploy/milestone-fuji.sh
#
# Fails closed: the RPC must answer 43113 and the contracts must be live there. The fresh throwaway keys are made in
# memory by the run and discarded with it; each gets 0.001 Fuji test AVAX from the deployer, within the same
# caps as OP Sepolia (0.002 per key, 0.01 per run), checked before anything is signed. The key is read from the env
# var only and is never printed, written to a file or put on a command line. E5 publication (L1 batch inclusion) is
# OP Stack only and is not measured here: FM_L1_RPC / FM_OP_NODE_RPC are refused. Writes the result lines (public
# values: ids, hashes, addresses, tx links) to $GITHUB_STEP_SUMMARY when set, and keeps
# theos-is/.work-milestone-results/ (hashes / ids / tx refs only) for the workflow's artifact.
set -euo pipefail

FUJI=43113
EXPLORER="https://testnet.snowtrace.io"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JSON="$REPO_DIR/deploy/fuji.json"
RPC="${FM_RPC:-}"

[ -n "$RPC" ] || { echo "fuji milestone: FM_RPC is not set" >&2; exit 1; }
[ -n "${FM_FUNDER_KEY:-}" ] || { echo "fuji milestone: FM_FUNDER_KEY is not set (GitHub environment testnet)" >&2; exit 1; }
[ -z "${FM_L1_RPC:-}${FM_OP_NODE_RPC:-}" ] || { echo "fuji milestone: E5 publication is OP Stack only; unset FM_L1_RPC / FM_OP_NODE_RPC" >&2; exit 1; }
got="$(cast chain-id --rpc-url "$RPC")" || { echo "fuji milestone: no answer from the RPC" >&2; exit 1; }
[ "$got" = "$FUJI" ] || { echo "fuji milestone: RPC has chain id $got, expected $FUJI; refusing" >&2; exit 1; }
[ -f "$JSON" ] || { echo "fuji milestone: deploy/fuji.json is missing (the deploy step writes it)" >&2; exit 1; }
[ "$(jq -r .chainId "$JSON")" = "$FUJI" ] || { echo "fuji milestone: deploy/fuji.json is not for $FUJI" >&2; exit 1; }
FM_REGISTRY="$(jq -r .contracts.InstanceRegistry "$JSON")"
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$JSON")"
for a in "$FM_REGISTRY" "$FM_ANCHOR"; do
  [ "$(cast code --rpc-url "$RPC" "$a")" != "0x" ] || { echo "fuji milestone: no contract at $a on $FUJI" >&2; exit 1; }
done
FUNDER="$(jq -r .deployer "$JSON")"
balance="$(cast balance --rpc-url "$RPC" "$FUNDER")"
# The run sends at most 0.01; ask for 0.011 so the funding txs' own fees fit too.
python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= 11 * 10**15 else 1)' "$balance" || { echo "fuji milestone: deployer $FUNDER has less than 0.011 Fuji test AVAX" >&2; exit 1; }
echo "funder $FUNDER (testnet deployer), balance $(cast from-wei "$balance") test AVAX on chain $FUJI"
COMMIT="$(git -C "$REPO_DIR" rev-parse HEAD)"
export FM_RPC="$RPC" FM_REGISTRY FM_ANCHOR FM_FUNDER_KEY

cd "$REPO_DIR/theos-is"
log="$(mktemp -p "$REPO_DIR/theos-is" .work-milestone-log.XXXXXX)"
set +e
npm run --silent milestone 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
set -e
unset FM_FUNDER_KEY

# FM-33: our shared testnet contract must never be left paused. Read it on-chain, whatever the run's exit code.
still="$(cast call --rpc-url "$RPC" "$FM_ANCHOR" 'paused()(bool)' 2>/dev/null || echo unknown)"
if [ "$still" != "false" ]; then
  echo "::error::fuji milestone: AuditAnchor $FM_ANCHOR paused() = $still after the run; it must be unpaused by its owner (the testnet deployer)" >&2
  code=1
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  results="$REPO_DIR/theos-is/.work-milestone-results/results-evm-$FUJI.json"
  chain="$REPO_DIR/theos-is/.work-milestone-results/chain-$FUJI.json"
  {
    echo "### Milestone on Avalanche Fuji (chain $FUJI, SIMULATED / PROTOTYPE)"
    echo
    echo "**$(grep -m1 '^milestone: ' "$log" || echo "milestone: no result line (exit $code)")**"
    echo
    echo "Date $(date -u +%F), commit \`$COMMIT\`, InstanceRegistry [\`$FM_REGISTRY\`]($EXPLORER/address/$FM_REGISTRY), AuditAnchor [\`$FM_ANCHOR\`]($EXPLORER/address/$FM_ANCHOR)."
    echo
    echo '```'
    grep -E '^(milestone|\[|  (step|E[0-9]+|fingerprint|funding|funded|events))' "$log" || true
    echo '```'
    if [ -f "$chain" ]; then
      echo
      echo "**Fundings (from the testnet deployer, caps 0.002 per key / 0.01 per run):**"
      jq -r --arg x "$EXPLORER" '.fundings[] | "- \(.address): \(.wei) wei, [tx](\($x)/tx/\(.tx))"' "$chain"
      echo
      echo "**Events of this run** (blocks $(jq -r '.scan.from_block' "$chain")-$(jq -r '.scan.to_block' "$chain")):"
      jq -r --arg x "$EXPLORER" '.scan.events[] | "- \(.contract).\(.name), block \(.block), [tx](\($x)/tx/\(.tx))"' "$chain"
    fi
    echo
    echo "**AuditAnchor at the end of the run:** paused() = \`$still\`$([ "$still" = "false" ] && echo " (unpaused, as it must be)" || echo " — **LEFT PAUSED, fix it**")"
    if [ -f "$results" ] && [ "$(jq -r '.[0].e9_pause != null' "$results")" = "true" ]; then
      echo
      echo "**E9 level 2 (contract pause): $(jq -r '.[0].e9_pause.status' "$results")** (batch \`$(jq -r '.[0].e9_pause.batch_id' "$results")\` of restored B)"
    fi
    echo
    echo "E5 publication (L1 batch inclusion) is OP Stack only and is not measured on Avalanche Fuji."
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
