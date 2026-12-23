#!/usr/bin/env bash
# Deploy the FM-4 contracts (InstanceRegistry + AuditAnchor) to OP Sepolia (FM-5 part b), with FM_CHAIN_ID=421614
# to Arbitrum Sepolia (FM-51), or with FM_CHAIN_ID=43113 to Avalanche Fuji (FM-52). Testnet only, no value. Run by
# .github/workflows/deploy-testnet.yml (OP Sepolia), milestone-arbitrum-sepolia.yml (Arbitrum Sepolia) and
# milestone-fuji.yml (Fuji) after a merge into dev; never by hand from a routine (CLAUDE.md).
#
#   FM_RPC=<OP Sepolia RPC> FM_DEPLOYER=<its public address> FM_DEPLOYER_KEY=<testnet-only key, env only> \
#     bash deploy/testnet.sh
#   Dry run on a local Anvil (public dev account 1):  anvil &  then  FM_RPC=http://127.0.0.1:8545 FM_CHAIN_ID=31337 \
#     FM_DEPLOYER=<Anvil account 1> FM_DEPLOYER_KEY=<its public dev key> bash deploy/testnet.sh
#
# Fails closed: only OP Sepolia (11155420), Arbitrum Sepolia (421614) and Avalanche Fuji (43113) are deploy targets;
# 31337 (Anvil) is allowed as a dry run and writes nothing. The RPC's own chain id must match. The key is read from the
# env var only; it is never printed, written to a file or put on a command line. Writes deploy/op-sepolia.json,
# deploy/arbitrum-sepolia.json or deploy/fuji.json (addresses, deployer address, tx hashes: public). Skips (exit 0,
# nothing deployed) when the pair recorded in that file is live with this build's exact runtime bytecode, so a change
# to this script or the workflow alone does not deploy a second pair (FM-5 follow-up).
set -euo pipefail

OP_SEPOLIA=11155420
ARB_SEPOLIA=421614
FUJI=43113
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RPC="${FM_RPC:-}"
WANT="${FM_CHAIN_ID:-$OP_SEPOLIA}"

case "$WANT" in
  "$OP_SEPOLIA") NAME="OP Sepolia"; JSON="$REPO_DIR/deploy/op-sepolia.json"; EXPLORER="https://sepolia-optimism.etherscan.io/address/"
    NOTE="OP Sepolia testnet (FM-5 part b), SIMULATED / PROTOTYPE, no value. Written by deploy/testnet.sh in .github/workflows/deploy-testnet.yml; a dev PR records it in git." ;;
  "$ARB_SEPOLIA") NAME="Arbitrum Sepolia"; JSON="$REPO_DIR/deploy/arbitrum-sepolia.json"; EXPLORER="https://sepolia.arbiscan.io/address/"
    NOTE="Arbitrum Sepolia testnet (FM-51), SIMULATED / PROTOTYPE, no value. Written by deploy/testnet.sh in .github/workflows/milestone-arbitrum-sepolia.yml; a dev PR records it in git." ;;
  "$FUJI") NAME="Avalanche Fuji"; JSON="$REPO_DIR/deploy/fuji.json"; EXPLORER="https://testnet.snowtrace.io/address/"
    NOTE="Avalanche Fuji testnet (FM-52), SIMULATED / PROTOTYPE, no value. Written by deploy/testnet.sh in .github/workflows/milestone-fuji.yml; a dev PR records it in git." ;;
  31337) NAME="Anvil (dry run)"; JSON="" ;;
  *) echo "testnet deploy: chain $WANT is not OP Sepolia, Arbitrum Sepolia or Avalanche Fuji; refusing" >&2; exit 1 ;;
esac
[ -n "$RPC" ] || { echo "testnet deploy: FM_RPC is not set" >&2; exit 1; }
[ -n "${FM_DEPLOYER_KEY:-}" ] || { echo "testnet deploy: FM_DEPLOYER_KEY is not set (GitHub environment testnet)" >&2; exit 1; }
got="$(cast chain-id --rpc-url "$RPC")" || { echo "testnet deploy: no answer from the RPC" >&2; exit 1; }
[ "$got" = "$WANT" ] || { echo "testnet deploy: RPC has chain id $got, expected $WANT; refusing" >&2; exit 1; }

# The deployer's public address is pinned (FM_DEPLOYER), so the key never goes on a command line to derive it;
# Deploy.s.sol checks that the key in FM_DEPLOYER_KEY belongs to this address before it broadcasts anything.
DEPLOYER="${FM_DEPLOYER:-}"
[[ "$DEPLOYER" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "testnet deploy: FM_DEPLOYER (public address) is not set" >&2; exit 1; }
export FM_DEPLOYER="$DEPLOYER"
balance="$(cast balance --rpc-url "$RPC" "$DEPLOYER")"
[ "$balance" != "0" ] || { echo "testnet deploy: deployer $DEPLOYER has no testnet funds on chain $WANT" >&2; exit 1; }
echo "deployer $DEPLOYER, balance $(cast from-wei "$balance") (native testnet coin, chain $WANT)"

cd "$REPO_DIR/contracts"
lower() { tr 'A-F' 'a-f'; }

# The code at an address, waiting for the RPC to serve it: a public RPC can lag the block that holds the deploy tx
# (run 45497443857 failed its check in the very second the block came in). 10 tries, 3 s apart; prints "0x" if none.
code_at() {
  local code="0x" i
  for i in 1 2 3 4 5 6 7 8 9 10; do
    code="$(cast code --rpc-url "$RPC" "$1" 2>/dev/null || echo 0x)"
    [ "$code" != "0x" ] && break
    [ "$i" = 10 ] || sleep 3
  done
  echo "$code"
}

# True if the contracts recorded in $JSON (deploy/op-sepolia.json, arbitrum-sepolia.json or fuji.json) are live and their
# runtime code equals this build's (AuditAnchor's one immutable, `registry`, is masked back to zeros, as in forge's
# deployedBytecode). Then nothing changed and a new pair would only burn testnet ETH, so the run skips and keeps the
# recorded json.
recorded_matches_build() {
  local json="$JSON" reg aud want have word
  [ -n "$json" ] && [ -f "$json" ] || return 1
  [ "$(jq -r '.chainId' "$json")" = "$WANT" ] || return 1
  reg="$(jq -r '.contracts.InstanceRegistry // empty' "$json" | lower)"
  aud="$(jq -r '.contracts.AuditAnchor // empty' "$json" | lower)"
  [[ "$reg" =~ ^0x[0-9a-f]{40}$ && "$aud" =~ ^0x[0-9a-f]{40}$ ]] || return 1
  forge build -q >/dev/null
  want="$(forge inspect InstanceRegistry deployedBytecode | lower)"
  have="$(cast code --rpc-url "$RPC" "$reg" | lower)"
  [ "$have" != "0x" ] && [ "$have" = "$want" ] || return 1
  word="000000000000000000000000${reg#0x}"
  want="$(forge inspect AuditAnchor deployedBytecode | lower)"
  have="$(cast code --rpc-url "$RPC" "$aud" | lower)"
  [ "$have" != "0x" ] || return 1
  [ "${have//$word/0000000000000000000000000000000000000000000000000000000000000000}" = "$want" ] || return 1
  [ "$(cast call --rpc-url "$RPC" "$aud" "registry()(address)" | lower)" = "$reg" ]
}

if [ -n "$JSON" ] && recorded_matches_build; then
  echo "testnet deploy: deploy/$(basename "$JSON") already matches this build's bytecode on chain $WANT; nothing deployed"
  exit 0
fi

out="$(forge script script/Deploy.s.sol:Deploy --rpc-url "$RPC" --broadcast --slow 2>&1)" || { echo "$out" >&2; exit 1; }
REGISTRY="$(echo "$out" | awk '$1=="InstanceRegistry" && $2 ~ /^0x/ {print $2; exit}')"
AUDIT="$(echo "$out" | awk '$1=="AuditAnchor" && $2 ~ /^0x/ {print $2; exit}')"
[ -n "$REGISTRY" ] && [ -n "$AUDIT" ] || { echo "$out" >&2; echo "testnet deploy: no addresses in forge output" >&2; exit 1; }
[ "$(code_at "$REGISTRY")" != "0x" ] || { echo "testnet deploy: no code at $REGISTRY after 30 s" >&2; exit 1; }
[ "$(code_at "$AUDIT")" != "0x" ] || { echo "testnet deploy: no code at $AUDIT after 30 s" >&2; exit 1; }
linked="$(cast call --rpc-url "$RPC" "$AUDIT" "registry()(address)")"
[ "$(echo "$linked" | lower)" = "$(echo "$REGISTRY" | lower)" ] ||
  { echo "testnet deploy: AuditAnchor.registry() is $linked, expected $REGISTRY" >&2; exit 1; }
echo "deployed InstanceRegistry $REGISTRY, AuditAnchor $AUDIT (chain $WANT); AuditAnchor.registry() matches"

run_json="broadcast/Deploy.s.sol/$WANT/run-latest.json"
txs="[]"
[ -f "$run_json" ] && txs="$(jq -c '[.receipts[] | .transactionHash]' "$run_json")"
block="$(cast block-number --rpc-url "$RPC")"

if [ -n "$JSON" ]; then
  out_file="$JSON"
  jq -n --arg note "$NOTE" \
    --argjson chainId "$WANT" --arg deployer "$DEPLOYER" --arg registry "$REGISTRY" --arg audit "$AUDIT" \
    --argjson txs "$txs" --argjson block "$block" --arg commit "${GITHUB_SHA:-$(git -C "$REPO_DIR" rev-parse HEAD)}" \
    --arg explorer "$EXPLORER" \
    '{_note: $note, chainId: $chainId, deployer: $deployer, commit: $commit, blockNumber: $block,
      contracts: {InstanceRegistry: $registry, AuditAnchor: $audit}, transactions: $txs,
      explorer: {InstanceRegistry: ($explorer + $registry), AuditAnchor: ($explorer + $audit)}}' >"$out_file"
  echo "wrote deploy/$(basename "$JSON") ($NAME)"
else
  echo "dry run on chain $WANT: no deploy json written"
fi
