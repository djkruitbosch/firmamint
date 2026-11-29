#!/usr/bin/env bash
# FM-31 part 2: on the local OP devnet, find the L1 block whose batcher data published the newest anchor tx's L2 block
# (E5 publication: the batch inclusion block, not only the L1 origin), with the op-node, the L1 RPC and the L1 beacon
# API from the kurtosis enclave. SIMULATED / PROTOTYPE, reads only: no key, no send, no public network.
# Usage: bash devnet/l1-inclusion.sh   (after devnet/up.sh, devnet/deploy.sh and an anchor, e.g. devnet/milestone.sh)
# Writes the result line to $GITHUB_STEP_SUMMARY when set (CI). A standalone look-up tool since FM-31 part 4: the gate
# is devnet/milestone.sh, whose run puts every batch's L1 inclusion proof in B's export and checks it (E5 publication).
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

L1_RPC="$(devnet_rpc "$L1_SERVICE")"
L2_RPC="$(devnet_rpc "$L2_SERVICE")"
devnet_require_chain "$L1_RPC" "$L1_CHAIN_ID"
devnet_require_chain "$L2_RPC" "$L2_CHAIN_ID"
OP_NODE="$(devnet_rpc "op-cl-${L2_CHAIN_ID}-node0-op-node")"
BEACON="$(kurtosis port print "$ENCLAVE" cl-1-lighthouse-geth http)"
case "$BEACON" in http://*) ;; *) BEACON="http://$BEACON" ;; esac
FM_ANCHOR="$(jq -r .contracts.AuditAnchor "$REPO_DIR/deploy/devnet.json")"

cd "$REPO_DIR/theos-is"
log="$(mktemp -p "$REPO_DIR/theos-is" .work-l1-inclusion-log.XXXXXX)"
set +e
FM_L1_RPC="$L1_RPC" FM_RPC="$L2_RPC" FM_OP_NODE_RPC="$OP_NODE" FM_BEACON="$BEACON" FM_ANCHOR="$FM_ANCHOR" \
  timeout 420 npm run --silent l1-inclusion 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
set -e

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "### E5 publication on the local OP devnet (FM-31 part 2, informational, SIMULATED / PROTOTYPE)"
    echo
    echo '```'
    grep -m1 '^l1-inclusion: ' "$log" || echo "l1-inclusion: no result line (exit $code)"
    echo '```'
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
