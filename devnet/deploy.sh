#!/usr/bin/env bash
# Deploy the FM-4 contracts to the local OP Stack devnet's L2 (FM-5), run the smoke test (one SIMULATED instance,
# one SIMULATED anchor) and check its events. Records the addresses in deploy/devnet.json.
# Usage: bash devnet/deploy.sh             (devnet from devnet/up.sh)
#        FM_RPC=http://127.0.0.1:8545 FM_CHAIN_ID=31337 bash devnet/deploy.sh   (dry run on a local Anvil)
#
# Keys: the devnet's prefunded dev accounts 1 (deployer, instance owner) and 2 (anchor key), derived from Foundry's
# public test words (the same accounts Anvil prefunds). They hold devnet ETH only, never anything of value, and are
# never used on a public network. They live in env vars only and are never printed.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

RPC="${FM_RPC:-}"
WANT="${FM_CHAIN_ID:-$L2_CHAIN_ID}"
case "$WANT" in 31337 | "$L2_CHAIN_ID") ;; *) echo "devnet deploy: chain $WANT is not a local devnet; refusing" >&2; exit 1 ;; esac
[ -n "$RPC" ] || RPC="$(devnet_rpc "$L2_SERVICE")"
devnet_require_chain "$RPC" "$WANT"

DEV_WORDS="test test test test test test test test test test test junk"
FM_DEPLOYER_KEY="$(cast wallet private-key "$DEV_WORDS" 1)"
FM_ANCHOR_KEY="$(cast wallet private-key "$DEV_WORDS" 2)"
export FM_DEPLOYER_KEY FM_ANCHOR_KEY
DEPLOYER="$(cast wallet address --mnemonic "$DEV_WORDS" --mnemonic-index 1)"
ANCHOR_KEY_ADDR="$(cast wallet address --mnemonic "$DEV_WORDS" --mnemonic-index 2)"
for a in "$DEPLOYER" "$ANCHOR_KEY_ADDR"; do
  if [ "$(cast balance --rpc-url "$RPC" "$a")" = "0" ]; then
    echo "devnet deploy: dev account $a has no devnet ETH (fund_dev_accounts off?)" >&2
    exit 1
  fi
done

cd "$REPO_DIR/contracts"
out="$(forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --broadcast --slow 2>&1)" || { echo "$out" >&2; exit 1; }
REGISTRY="$(echo "$out" | awk '$1=="InstanceRegistry" && $2 ~ /^0x/ {print $2; exit}')"
AUDIT="$(echo "$out" | awk '$1=="AuditAnchor" && $2 ~ /^0x/ {print $2; exit}')"
[ -n "$REGISTRY" ] && [ -n "$AUDIT" ] || { echo "$out" >&2; echo "devnet deploy: no addresses in forge output" >&2; exit 1; }
[ "$(cast code --rpc-url "$RPC" "$REGISTRY")" != "0x" ] || { echo "devnet deploy: no code at $REGISTRY" >&2; exit 1; }
[ "$(cast code --rpc-url "$RPC" "$AUDIT")" != "0x" ] || { echo "devnet deploy: no code at $AUDIT" >&2; exit 1; }
echo "deployed InstanceRegistry $REGISTRY, AuditAnchor $AUDIT (chain $WANT)"

export FM_REGISTRY="$REGISTRY" FM_AUDIT_ANCHOR="$AUDIT"
from_block="$(cast block-number --rpc-url "$RPC")"
out="$(forge script script/Deploy.s.sol:Smoke --rpc-url "$RPC" --broadcast --slow 2>&1)" || { echo "$out" >&2; exit 1; }

# The smoke test must have emitted InstanceRegistered (registry) and BatchAnchored (anchor) for the SIMULATED id.
# Since FM-11 the id is bound to its registrant: instanceIdFor(owner = dev account 1, salt), salt as in Smoke.
SALT="$(cast keccak "SIMULATED / PROTOTYPE: firmamint devnet smoke instance")"
INSTANCE_ID="$(cast call --rpc-url "$RPC" "$REGISTRY" "instanceIdFor(address,bytes32)(bytes32)" "$DEPLOYER" "$SALT")"
[ -n "$INSTANCE_ID" ] || { echo "devnet deploy: instanceIdFor returned nothing" >&2; exit 1; }
reg_logs="$(cast logs --rpc-url "$RPC" --from-block "$from_block" --address "$REGISTRY" \
  "InstanceRegistered(bytes32 indexed,address indexed,address indexed)" "$INSTANCE_ID" --json)"
anc_logs="$(cast logs --rpc-url "$RPC" --from-block "$from_block" --address "$AUDIT" \
  "BatchAnchored(bytes32 indexed,bytes32 indexed,bytes32,uint32,address)" "$INSTANCE_ID" --json)"
[ "$(echo "$reg_logs" | jq length)" -ge 1 ] || { echo "devnet deploy: no InstanceRegistered event" >&2; exit 1; }
[ "$(echo "$anc_logs" | jq length)" -ge 1 ] || { echo "devnet deploy: no BatchAnchored event" >&2; exit 1; }
echo "smoke ok: InstanceRegistered and BatchAnchored emitted for $INSTANCE_ID"

if [ "$WANT" = "$L2_CHAIN_ID" ]; then
  cat >"$REPO_DIR/deploy/devnet.json" <<EOF
{
  "_note": "Local OP Stack devnet (FM-5), SIMULATED / PROTOTYPE, no value. Written by devnet/deploy.sh; a fresh devnet gives the same addresses (dev account 1, nonces 0 and 1).",
  "chainId": $L2_CHAIN_ID,
  "l1ChainId": $L1_CHAIN_ID,
  "deployer": "$DEPLOYER",
  "contracts": {
    "InstanceRegistry": "$REGISTRY",
    "AuditAnchor": "$AUDIT"
  }
}
EOF
  echo "wrote deploy/devnet.json"
fi
