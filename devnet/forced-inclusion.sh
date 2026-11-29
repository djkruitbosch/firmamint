#!/usr/bin/env bash
# FM-35, exit criterion E11 (censorship resistance, forced inclusion) on the local OP Stack devnet: the sequencer (an
# RPC gate in front of the L2) ignores a fresh instance's anchor key, its normal anchor tx does not land, and the same
# AuditAnchor.anchorBatch call goes in as a deposit tx through L1 (OptimismPortal.depositTransaction). It must land on
# L2 within the sequencing window and the batch must verify (theos-is `npm run e11`, src/e11-run.ts).
# SIMULATED / PROTOTYPE, devnet ETH only, no public network: the run refuses any chain pair but L1 3151908 / L2 2151908.
# Usage: bash devnet/forced-inclusion.sh   (after devnet/up.sh and devnet/deploy.sh)
#
# Keys: public devnet test keys only, in env vars, never printed.
#   - L2: dev account 4 from Foundry's public test words (deploy.sh uses 1 and 2, milestone.sh 3).
#   - L1: the first account with devnet L1 ETH among the devnet L1's prefunded accounts (ethereum-package's public
#     genesis words, then Foundry's), high indexes first so it never shares a nonce with the devnet's own setup.
# Writes the result line to $GITHUB_STEP_SUMMARY when set (CI).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

RPC="$(devnet_rpc "$L2_SERVICE")"
devnet_require_chain "$RPC" "$L2_CHAIN_ID"
L1_RPC="$(devnet_rpc "$L1_SERVICE")"
devnet_require_chain "$L1_RPC" "$L1_CHAIN_ID"
OP_NODE="$(devnet_rpc "op-cl-${L2_CHAIN_ID}-node0-op-node")"
[ "$(jq -r .chainId "$REPO_DIR/deploy/devnet.json")" = "$L2_CHAIN_ID" ] || { echo "devnet e11: deploy/devnet.json is not for chain $L2_CHAIN_ID" >&2; exit 1; }
FM_REGISTRY="$(jq -r .contracts.InstanceRegistry "$REPO_DIR/deploy/devnet.json")"
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$REPO_DIR/deploy/devnet.json")"
[ "$(cast code --rpc-url "$RPC" "$FM_ANCHOR")" != "0x" ] || { echo "devnet e11: no AuditAnchor at $FM_ANCHOR (run devnet/deploy.sh first)" >&2; exit 1; }

FOUNDRY_WORDS="test test test test test test test test test test test junk"
GENESIS_WORDS="giant issue aisle success illegal bike spike question tent bar rely arctic volcano long crawl hungry vocal artwork sniff fantasy very lucky have athlete"
FM_FUNDER_KEY="$(cast wallet private-key "$FOUNDRY_WORDS" 4)"
if [ "$(cast balance --rpc-url "$RPC" "$(cast wallet address --private-key "$FM_FUNDER_KEY")")" = "0" ]; then
  echo "devnet e11: L2 dev account 4 has no devnet ETH (fund_dev_accounts off?)" >&2
  exit 1
fi
FM_L1_FUNDER_KEY=""
for words in "$GENESIS_WORDS" "$FOUNDRY_WORDS"; do
  for i in 19 18 17 16 15 14 13 12 11 10 9 8 7 6 5; do
    k="$(cast wallet private-key "$words" "$i")"
    bal="$(cast balance --rpc-url "$L1_RPC" "$(cast wallet address --private-key "$k")" 2>/dev/null || echo 0)"
    # At least 1 devnet ETH (wei, compared as a decimal string length + value).
    if [ "${#bal}" -gt 18 ]; then FM_L1_FUNDER_KEY="$k"; break 2; fi
  done
done
unset k
[ -n "$FM_L1_FUNDER_KEY" ] || { echo "devnet e11: no prefunded devnet L1 account found" >&2; exit 1; }
export FM_RPC="$RPC" FM_L1_RPC="$L1_RPC" FM_OP_NODE_RPC="$OP_NODE" FM_REGISTRY FM_ANCHOR FM_FUNDER_KEY FM_L1_FUNDER_KEY

cd "$REPO_DIR/theos-is"
log="$(mktemp -p "$REPO_DIR/theos-is" .work-e11-log.XXXXXX)"
set +e
timeout 900 npm run --silent e11 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
set -e
unset FM_FUNDER_KEY FM_L1_FUNDER_KEY

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### E11 censorship resistance on the local OP devnet (FM-35, forced inclusion through L1, SIMULATED / PROTOTYPE)"
    echo
    echo "**$(grep -m1 '^e11: ' "$log" | cut -d: -f2 | sed 's/^ */E11: /' || echo "E11: no result line (exit $code)")**"
    echo
    echo '```'
    grep -E '^(e11: |  E11)' "$log" || echo "e11: no result line (exit $code)"
    echo '```'
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
