#!/usr/bin/env bash
# FM-42 part 2b (benchmark A4): start the local Avalanche network and a sovereign Subnet-EVM L1 with 5 validators of
# equal weight (docs/benchmark-a.md §9.1) at the pinned versions, set the chain config of §9.2 (C2), and stop on any
# chain id but 7311020 or a validator set that isn't 5 × weight 100 with balance > 0 (review note c). Writes
# devnet/.work-avalanche/state.json (ids, the RPC node, the validator nodes, versions, consensus parameters).
# Local only: every RPC is 127.0.0.1; the only outside hosts are the pinned GitHub release downloads (the CLI here,
# avalanchego and subnet-evm by the CLI at the versions below). SIMULATED / PROTOTYPE. Stop with devnet/avalanche-down.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/avalanche-env.sh"
mkdir -p "$AVA_WORK/bin"

# 1. The CLI: pinned release binary, checksum checked.
if [ ! -x "$AVA_BIN" ] || [ "$("$AVA_BIN" --version 2>/dev/null | awk '{print $3}')" != "$AVA_CLI_VERSION" ]; then
  tgz="$AVA_WORK/avalanche-cli_${AVA_CLI_VERSION}_linux_amd64.tar.gz"
  curl -sSfL -o "$tgz" "https://github.com/ava-labs/avalanche-cli/releases/download/v${AVA_CLI_VERSION}/avalanche-cli_${AVA_CLI_VERSION}_linux_amd64.tar.gz"
  echo "$AVA_CLI_SHA256_LINUX_AMD64  $tgz" | sha256sum -c --quiet - || { echo "avalanche-up: CLI checksum mismatch; refusing" >&2; exit 1; }
  tar -xzf "$tgz" -C "$AVA_WORK/bin" avalanche
  rm -f "$tgz"
fi
echo "avalanche-up: $("$AVA_BIN" --version)"

# 2. Metrics and update checks off (review note a). The CLI needs its config file to exist first (seen with v1.9.7).
mkdir -p "$HOME/.avalanche-cli"
[ -f "$HOME/.avalanche-cli/config.json" ] || echo '{}' >"$HOME/.avalanche-cli/config.json"
ava config metrics disable </dev/null >/dev/null
ava config update disable </dev/null >/dev/null
jq -e '.metricsenabled == false and .updatesdisabled == true' "$HOME/.avalanche-cli/config.json" >/dev/null \
  || { echo "avalanche-up: CLI metrics / update checks not off; refusing" >&2; exit 1; }

# 3. The local primary network (P-, X-, C-Chain; the C-Chain is not used), then the L1. stdin is closed: any prompt
# fails the step instead of hanging.
ava network start --avalanchego-version "$AVA_GO_VERSION" </dev/null
ava blockchain create "$AVA_CHAIN_NAME" --evm --proof-of-authority --evm-chain-id "$AVA_CHAIN_ID" --test-defaults \
  --vm-version "$AVA_SUBNET_EVM_VERSION" --evm-token FMB \
  --validator-manager-owner "$AVA_EWOQ_ADDRESS" --proxy-contract-owner "$AVA_EWOQ_ADDRESS" </dev/null
# The ewoq address must be the genesis allocation (the funder of the bench senders), read, not assumed.
# `describe --genesis` prints the raw genesis (v1.9.7); alloc keys are lowercase hex, so both sides are lowercased.
ewoq_lc="$(tr 'A-F' 'a-f' <<<"${AVA_EWOQ_ADDRESS#0x}")"
ava blockchain describe "$AVA_CHAIN_NAME" --genesis </dev/null | tr 'A-F' 'a-f' | grep -q "$ewoq_lc" \
  || { echo "avalanche-up: $AVA_EWOQ_ADDRESS is not in the L1 genesis allocation" >&2; exit 1; }
# §9.2 C2: the preferred (verified, not yet accepted) head through `latest`.
echo '{"allow-unfinalized-queries": true}' >"$AVA_WORK/chain-config.json"
ava blockchain configure "$AVA_CHAIN_NAME" --chain-config "$AVA_WORK/chain-config.json" </dev/null
# 5 bootstrap validators of weight 100 on this machine (a new local cluster; `--num-nodes` would only size the primary
# network, deploy.go#L169 at the pinned commit).
ava blockchain deploy "$AVA_CHAIN_NAME" --local --num-bootstrap-validators "$AVA_NUM_NODES" --weight "$AVA_WEIGHT" \
  --avalanchego-version "$AVA_GO_VERSION" </dev/null

# 4. Ids from the CLI's sidecar for the local network.
sidecar="$HOME/.avalanche-cli/subnets/$AVA_CHAIN_NAME/sidecar.json"
[ -f "$sidecar" ] || { echo "avalanche-up: no sidecar at $sidecar" >&2; exit 1; }
net="$(jq -c '[.Networks | to_entries[] | select(.key | test("local"; "i")) | .value][0] // empty' "$sidecar")"
SUBNET_ID="$(jq -r '.SubnetID // empty' <<<"$net")"
BLOCKCHAIN_ID="$(jq -r '.BlockchainID // empty' <<<"$net")"
[ -n "$SUBNET_ID" ] && [ -n "$BLOCKCHAIN_ID" ] || { echo "avalanche-up: no local SubnetID / BlockchainID in the sidecar" >&2; exit 1; }

# 5. The nodes, observed: every avalanchego process on this runner, its 127.0.0.1 HTTP port, its node id. The L1
# validators are the ones in the P-Chain's current validator set for SUBNET_ID.
nodes="[]"
for pid in $(pgrep -x avalanchego || true); do
  for port in $(ss -Hltnp 2>/dev/null | grep "pid=$pid," | awk '{print $4}' | sed -E 's/.*:([0-9]+)$/\1/' | sort -un); do
    id="$(ava_node_id "$port")"
    if [ -n "$id" ]; then nodes="$(jq -c --arg id "$id" --argjson port "$port" --argjson pid "$pid" '. + [{nodeID: $id, port: $port, pid: $pid}]' <<<"$nodes")"; break; fi
  done
done
[ "$(jq length <<<"$nodes")" -gt 0 ] || { echo "avalanche-up: no avalanchego node answers on 127.0.0.1" >&2; exit 1; }
pport="$(jq -r '.[0].port' <<<"$nodes")"
vals="$(ava_rpc "http://127.0.0.1:$pport/ext/bc/P" platform.getCurrentValidators "{\"subnetID\":\"$SUBNET_ID\"}" | jq -c '[.result.validators[].nodeID]')"
l1nodes="$(jq -c --argjson v "$vals" '[.[] | select(.nodeID as $n | $v | index($n))] | sort_by(.port)' <<<"$nodes")"
[ "$(jq length <<<"$l1nodes")" = "$AVA_NUM_NODES" ] || { echo "avalanche-up: $(jq length <<<"$l1nodes") L1 validator nodes found on this runner, expected $AVA_NUM_NODES" >&2; exit 1; }
RPC_PORT="$(jq -r '.[0].port' <<<"$l1nodes")"
RPC="http://127.0.0.1:$RPC_PORT/ext/bc/$BLOCKCHAIN_ID/rpc"
ava_require_chain "$RPC"

# 6. The validator check of §9.1 (notes b, c) through checkValidatorSet(); the line is printed and kept.
(cd "$REPO_DIR/theos-is" && npx tsc -p tsconfig.json)
VALIDATORS_START="$(node "$REPO_DIR/theos-is/dist/src/adapter/avalanche-prep.js" validators "http://127.0.0.1:$RPC_PORT" "$SUBNET_ID" | tail -n 1)"

# 7. Versions that ran (note d) and the consensus parameters (§9.1: printed, not tuned).
nv="$(ava_rpc "http://127.0.0.1:$RPC_PORT/ext/info" info.getNodeVersion | jq -c '.result')"
VERSIONS="$("$AVA_BIN" --version | awk '{print "avalanche-cli " $3}'), node $(jq -r '.version' <<<"$nv"), vms $(jq -r '.vmVersions | to_entries | map("\(.key) \(.value)") | join(" / ")' <<<"$nv")"
snow=""
for pid in $(jq -r '.[].pid' <<<"$l1nodes"); do
  args="$(tr '\0' '\n' <"/proc/$pid/cmdline")"
  cfg="$(grep -oE -- '--config-file=?.*' <<<"$args" | sed -E 's/--config-file=?//' | head -1 || true)"
  snow+="$(grep -oE -- '--snow-[a-z-]+=?[0-9]*' <<<"$args" || true)"
  [ -n "$cfg" ] && [ -f "$cfg" ] && snow+="$(jq -r 'to_entries[] | select(.key | startswith("snow-")) | "\(.key)=\(.value)"' "$cfg" 2>/dev/null || true)"
done
if [ -z "$snow" ]; then
  SNOW="no snow-* flag on the 5 L1 nodes (command line and config file): node defaults K 20, alpha 15, beta 20"
else
  SNOW="snow flags set on the L1 nodes: $(sort -u <<<"$snow" | paste -sd' ' -)"
fi

jq -n --arg subnet "$SUBNET_ID" --arg chain "$BLOCKCHAIN_ID" --arg rpc "$RPC" --argjson rpcPort "$RPC_PORT" \
  --argjson nodes "$l1nodes" --arg versions "$VERSIONS" --arg snow "$SNOW" --arg validators "$VALIDATORS_START" \
  '{subnetID: $subnet, blockchainID: $chain, rpc: $rpc, rpcPort: $rpcPort, l1Nodes: $nodes, versions: $versions, snow: $snow, validatorsStart: $validators}' >"$AVA_STATE"

echo "avalanche L1 up (SIMULATED / PROTOTYPE, local only, sovereign PoA L1, 5 validators)"
echo "chain id: $AVA_CHAIN_ID  rpc: $RPC  block: $(($(ava_rpc "$RPC" eth_blockNumber '[]' | jq -r .result)))"
echo "subnet: $SUBNET_ID  blockchain: $BLOCKCHAIN_ID"
echo "validators: $VALIDATORS_START"
echo "versions: $VERSIONS"
echo "consensus: $SNOW"
