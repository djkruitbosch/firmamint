#!/usr/bin/env bash
# FM-24: run the milestone "two instances, one exit" (FM-22's `npm run milestone`, steps 1-5, E3 through an RPC gate,
# E6 scan, E10 against LocalAdapter) on OP Sepolia (11155420) against the FM-5 contracts in deploy/op-sepolia.json.
# SIMULATED / PROTOTYPE, testnet ETH only, no value. Run by .github/workflows/milestone-op-sepolia.yml after a merge
# into dev; never by hand from a routine (CLAUDE.md).
#
#   FM_RPC=<OP Sepolia RPC> FM_FUNDER_KEY=<testnet-only deployer key, env only> bash deploy/milestone-op-sepolia.sh
#
# Fails closed: the RPC must answer 11155420 and the contracts must be live there. The fresh throwaway keys (owner and
# anchor key for A, B and C, and operator 2's keys) are made in memory by the run and discarded with it; each gets
# 0.001 OP Sepolia ETH from the deployer, and the funder refuses more than 0.002 per key or 0.01 per run, or any other
# chain, before it signs (DJ 2026-11-25, D-20261125-26). The key is read from the env var only and is never printed,
# written to a file or put on a command line. Writes the result lines (public values: ids, hashes, addresses, tx
# links) to $GITHUB_STEP_SUMMARY when set, and keeps theos-is/.work-milestone-results/ (hashes / ids / tx refs only)
# for the workflow's artifact.
#
# FM-33 (E9 level 2): the run also pauses the shared AuditAnchor as its owner (the deployer key, env only), shows
# restored B's anchorBatch refused with IsPaused and queued, unpauses, and lands the queued batch. The milestone
# unpauses in a `finally`; this script checks `paused()` on-chain afterwards and fails the run loudly if it is true.
#
# FM-31 part 6 (E5 publication on OP Sepolia): with FM_L1_RPC (Sepolia, 11155111) and FM_BEACON (a Sepolia beacon API),
# step 5 also proves each of B's anchors published on L1 (batch inclusion), without op-node: the pinned OP Sepolia
# rollup config is checked on the chain first. Reads only. The proofs (public L1 data, incl. the blobs, which are
# pruned after ~18 days) are kept in the artifact as l1-inclusion-11155420.json for the OP Sepolia fixture.
set -euo pipefail

OP_SEPOLIA=11155420
EXPLORER="https://sepolia-optimism.etherscan.io"
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JSON="$REPO_DIR/deploy/op-sepolia.json"
RPC="${FM_RPC:-}"

[ -n "$RPC" ] || { echo "op-sepolia milestone: FM_RPC is not set" >&2; exit 1; }
[ -n "${FM_FUNDER_KEY:-}" ] || { echo "op-sepolia milestone: FM_FUNDER_KEY is not set (GitHub environment testnet)" >&2; exit 1; }
got="$(cast chain-id --rpc-url "$RPC")" || { echo "op-sepolia milestone: no answer from the RPC" >&2; exit 1; }
[ "$got" = "$OP_SEPOLIA" ] || { echo "op-sepolia milestone: RPC has chain id $got, expected $OP_SEPOLIA; refusing" >&2; exit 1; }
[ "$(jq -r .chainId "$JSON")" = "$OP_SEPOLIA" ] || { echo "op-sepolia milestone: deploy/op-sepolia.json is not for $OP_SEPOLIA" >&2; exit 1; }
FM_REGISTRY="$(jq -r .contracts.InstanceRegistry "$JSON")"
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$JSON")"
for a in "$FM_REGISTRY" "$FM_ANCHOR"; do
  [ "$(cast code --rpc-url "$RPC" "$a")" != "0x" ] || { echo "op-sepolia milestone: no contract at $a on $OP_SEPOLIA" >&2; exit 1; }
done
if [ -n "${FM_L1_RPC:-}" ]; then
  l1got="$(cast chain-id --rpc-url "$FM_L1_RPC")" || { echo "op-sepolia milestone: no answer from the L1 RPC" >&2; exit 1; }
  [ "$l1got" = "11155111" ] || { echo "op-sepolia milestone: L1 RPC has chain id $l1got, expected 11155111 (Sepolia); refusing" >&2; exit 1; }
  export FM_L1_RPC
  [ -z "${FM_BEACON:-}" ] || export FM_BEACON
fi
FUNDER="$(jq -r .deployer "$JSON")"
balance="$(cast balance --rpc-url "$RPC" "$FUNDER")"
# The run sends at most 0.01; ask for 0.011 so the funding txs' own fees fit too.
python3 -c 'import sys; sys.exit(0 if int(sys.argv[1]) >= 11 * 10**15 else 1)' "$balance" || { echo "op-sepolia milestone: deployer $FUNDER has less than 0.011 OP Sepolia ETH" >&2; exit 1; }
echo "funder $FUNDER (testnet deployer), balance $(cast from-wei "$balance") ETH on chain $OP_SEPOLIA"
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
  echo "::error::op-sepolia milestone: AuditAnchor $FM_ANCHOR paused() = $still after the run; it must be unpaused by its owner (the testnet deployer)" >&2
  code=1
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  results="$REPO_DIR/theos-is/.work-milestone-results/results-evm-$OP_SEPOLIA.json"
  chain="$REPO_DIR/theos-is/.work-milestone-results/chain-$OP_SEPOLIA.json"
  {
    echo "### Milestone on OP Sepolia (chain $OP_SEPOLIA, SIMULATED / PROTOTYPE)"
    echo
    echo "**$(grep -m1 '^milestone: ' "$log" || echo "milestone: no result line (exit $code)")**"
    echo
    echo "Date $(date -u +%F), commit \`$COMMIT\`, InstanceRegistry [\`$FM_REGISTRY\`]($EXPLORER/address/$FM_REGISTRY), AuditAnchor [\`$FM_ANCHOR\`]($EXPLORER/address/$FM_ANCHOR)."
    echo
    echo '```'
    # Two blocks (FM-32): "[OP Sepolia (EvmAdapter)]" is the run on chain $OP_SEPOLIA; "[E10 reference (LocalAdapter,
    # in memory)]" is the same steps in memory, only there to compare against (E10). The headline above is OP Sepolia's.
    grep -E '^(milestone|\[|  (step|E[0-9]+|fingerprint|funding|funded|events))' "$log" || true
    echo '```'
    if [ -f "$chain" ]; then
      echo
      echo "**Fundings (from the testnet deployer, DJ's caps 0.002 per key / 0.01 per run):**"
      jq -r --arg x "$EXPLORER" '.fundings[] | "- \(.address): \(.wei) wei, [tx](\($x)/tx/\(.tx))"' "$chain"
      echo
      echo "**Events of this run** (blocks $(jq -r '.scan.from_block' "$chain")-$(jq -r '.scan.to_block' "$chain")):"
      jq -r --arg x "$EXPLORER" '.scan.events[] | "- \(.contract).\(.name), block \(.block), [tx](\($x)/tx/\(.tx))"' "$chain"
    fi
    echo
    echo "**AuditAnchor at the end of the run:** paused() = \`$still\`$([ "$still" = "false" ] && echo " (unpaused, as it must be)" || echo " — **LEFT PAUSED, fix it**")"
    if [ -f "$results" ] && [ "$(jq -r '.[0].e9_pause != null' "$results")" = "true" ]; then
      echo
      echo "**E9 level 2 (contract pause): $(jq -r '.[0].e9_pause.status' "$results")** (FM-33; batch \`$(jq -r '.[0].e9_pause.batch_id' "$results")\` of restored B):"
      jq -r --arg x "$EXPLORER" '.[0].e9_pause | [
        "- Paused: " + (if .txs.paused then "[tx](\($x)/tx/\(.txs.paused))" else "none" end),
        "- Refused attempt: anchorBatch reverted with `\(.refused_with // "nothing")` in the simulation before signing (no tx sent)",
        "- Unpaused: " + (if .txs.unpaused then "[tx](\($x)/tx/\(.txs.unpaused))" else "none" end),
        "- Late BatchAnchored (the queued batch, after the unpause): " + (if .txs.late_anchor then "[tx](\($x)/tx/\(.txs.late_anchor))" else "none" end)
      ] | .[]' "$results"
    fi
    if [ -f "$results" ]; then
      echo
      echo "**B's anchors (E5 ordering: L1 reference = the L2 block's L1 origin):**"
      jq -r --arg x "$EXPLORER" '.[0].refs.b_anchors[] | "- \(.batch_id): L2 block \(.l2_block), L1 origin \(.l1.number // "none"), [tx](\($x)/tx/\(.tx))"' "$results"
      if [ "$(jq -r '.[0].e5_publication != null' "$results")" = "true" ]; then
        echo
        echo "**E5 publication (L1 batch inclusion, FM-31): $(jq -r '.[0].e5_publication.status' "$results")**"
        jq -r '.[0].e5_publication.checks[] | "- \(if .ok then "✅" else "❌" end) \(.name)\(if .detail then " (\(.detail))" else "" end)"' "$results"
        jq -r --arg l1x "https://sepolia.etherscan.io" '.[0].e5_publication.batches[] | "- \(.batch_id): L2 block \(.l2_block) published in Sepolia block \(.l1_block) (\(.kinds)), [batcher tx](\($l1x)/tx/\(.l1_tx))"' "$results"
      fi
    fi
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
