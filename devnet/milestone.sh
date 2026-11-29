#!/usr/bin/env bash
# FM-23: run the milestone "two instances, one exit" (FM-22's `npm run milestone`, steps 1-5 plus E3) with EvmAdapter
# against the local OP Stack devnet's L2 (from devnet/up.sh, contracts from devnet/deploy.sh / deploy/devnet.json),
# then the same run on LocalAdapter (E10). SIMULATED / PROTOTYPE, devnet ETH only, no public network.
# Usage: bash devnet/milestone.sh        (after devnet/up.sh and devnet/deploy.sh)
#
# The fresh milestone keys get devnet ETH from the devnet's prefunded dev account 3, derived from Foundry's public test
# words (accounts 1 and 2 are deploy.sh's). It lives in an env var only and is never printed. The chain id must be the
# devnet L2's (2151908): the script and the milestone both refuse anything else, so this never touches OP Sepolia.
# FM-31 part 4: the run also gets the devnet's L1 RPC, op-node RPC and L1 beacon API (reads only), so step 5's export
# of B carries each batch's L1 inclusion proof and the run measures "E5 publication" (a gate: the run fails without it).
# Writes the result lines to $GITHUB_STEP_SUMMARY when set (CI).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

RPC="$(devnet_rpc "$L2_SERVICE")"
devnet_require_chain "$RPC" "$L2_CHAIN_ID"
[ "$(jq -r .chainId "$REPO_DIR/deploy/devnet.json")" = "$L2_CHAIN_ID" ] || { echo "devnet milestone: deploy/devnet.json is not for chain $L2_CHAIN_ID" >&2; exit 1; }
FM_REGISTRY="$(jq -r .contracts.InstanceRegistry "$REPO_DIR/deploy/devnet.json")"
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$REPO_DIR/deploy/devnet.json")"
[ "$(cast code --rpc-url "$RPC" "$FM_REGISTRY")" != "0x" ] || { echo "devnet milestone: no InstanceRegistry at $FM_REGISTRY (run devnet/deploy.sh first)" >&2; exit 1; }

DEV_WORDS="test test test test test test test test test test test junk"
FUNDER="$(cast wallet address --mnemonic "$DEV_WORDS" --mnemonic-index 3)"
if [ "$(cast balance --rpc-url "$RPC" "$FUNDER")" = "0" ]; then
  echo "devnet milestone: dev account $FUNDER has no devnet ETH (fund_dev_accounts off?)" >&2
  exit 1
fi
FM_FUNDER_KEY="$(cast wallet private-key "$DEV_WORDS" 3)"
export FM_RPC="$RPC" FM_REGISTRY FM_ANCHOR FM_FUNDER_KEY

# FM-31 part 4: E5 publication endpoints (same as devnet/l1-inclusion.sh). The milestone refuses a chain pair that is
# not the devnet's (L1 3151908 / L2 2151908) or OP Sepolia's before any read.
FM_L1_RPC="$(devnet_rpc "$L1_SERVICE")"
devnet_require_chain "$FM_L1_RPC" "$L1_CHAIN_ID"
FM_OP_NODE_RPC="$(devnet_rpc "op-cl-${L2_CHAIN_ID}-node0-op-node")"
FM_BEACON="$(kurtosis port print "$ENCLAVE" cl-1-lighthouse-geth http)"
case "$FM_BEACON" in http://*) ;; *) FM_BEACON="http://$FM_BEACON" ;; esac
export FM_L1_RPC FM_OP_NODE_RPC FM_BEACON

cd "$REPO_DIR/theos-is"
log="$(mktemp -p "$REPO_DIR/theos-is" .work-milestone-log.XXXXXX)"
set +e
npm run --silent milestone 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
set -e
unset FM_FUNDER_KEY

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### Milestone on the local OP devnet (chain $L2_CHAIN_ID, SIMULATED / PROTOTYPE)"
    echo
    echo "**$(grep -m1 '^milestone: ' "$log" || echo "milestone: no result line (exit $code)")**"
    echo
    echo '```'
    grep -E '^(milestone|  (step|E[0-9]+|fingerprint))' "$log" || true
    echo '```'
    echo
    echo "### E5 publication on the local OP devnet (FM-31 part 4, gate, SIMULATED / PROTOTYPE)"
    echo
    echo '```'
    grep -E '^  E5 publication' "$log" || echo "E5 publication: no result line (exit $code)"
    echo '```'
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
