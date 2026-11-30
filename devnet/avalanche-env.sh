#!/usr/bin/env bash
# FM-42 (benchmark A4): shared settings for the local Avalanche network with a Subnet-EVM L1 (docs/benchmark-a.md §9).
# Sourced by avalanche-up.sh, avalanche-bench.sh, avalanche-fault.sh and avalanche-down.sh. Benchmarking only, local
# network only (CLAUDE.md, the workstream A exception, FM-40): L1 chain id 7311020 (`BENCHMARK_LOCAL_CHAIN_IDS` in
# scripts/check_networks.py). Never Fuji 43113 or the C-Chain 43114, never a public Avalanche RPC or API host; the
# local C-Chain (43112) is not used. The only outside hosts are the pinned GitHub release downloads. SIMULATED / PROTOTYPE.

# §9 pinned set (RPCChainVM protocol 44). A different version is a reviewed PR.
AVA_CLI_VERSION="1.9.7"
AVA_CLI_SHA256_LINUX_AMD64="9b839545de73ca672167641115202452b57c92ff2679563b2906961b724d0c0d" # avalanche-cli_1.9.7_checksums.txt
AVA_GO_VERSION="v1.14.0"
AVA_SUBNET_EVM_VERSION="v0.8.0"
AVA_CHAIN_ID=7311020
# The CLI allows letters only in a blockchain name (checked with v1.9.7: "firmamint-bench" is refused).
AVA_CHAIN_NAME="firmamintbench"
AVA_NUM_NODES=5
AVA_WEIGHT=100
# The CLI's well-known local test key "ewoq" (public; the `--test-defaults` genesis prefunds its address). Used as the
# funder of the 8 bench senders, the deployer and the validator manager / proxy owner, inside the local L1 only.
# The address is checked against the genesis allocation at run time; the key is read by avalanche-prep.ts, never printed.
AVA_EWOQ_ADDRESS="0x8db97C7cEcE249c2b98bDC0226Cc4C2A57BF52FC"

DEVNET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$DEVNET_DIR")"
AVA_WORK="${AVA_WORK:-$REPO_DIR/devnet/.work-avalanche}" # git-ignored (.work-*)
AVA_BIN="$AVA_WORK/bin/avalanche"
AVA_STATE="$AVA_WORK/state.json" # written by avalanche-up.sh: blockchain/subnet ids, RPC node, validator nodes

# The CLI, with metrics and update checks off (review note a): `config metrics disable` / `config update disable` are
# run once by avalanche-up.sh, and every call also passes --skip-update-check.
ava() { "$AVA_BIN" "$@" --skip-update-check; }

# The public ewoq test key is not in this repo (CLAUDE.md: no private key in a file in the repo; review of PR #59).
# avalanche-prep.ts reads it at run time (findEwoqKey): the CLI's key file if it wrote one, else the pinned,
# sha256-checked CLI binary, which embeds it; only the key of AVA_EWOQ_ADDRESS is taken. Printed nowhere.
AVA_EWOQ_KEY_FILE="$HOME/.avalanche-cli/key/ewoq.pk"

# JSON-RPC to a 127.0.0.1 node only (fails closed on any other host).
ava_rpc() {
  local url="$1" method="$2" params="${3:-{\}}"
  case "$url" in http://127.0.0.1:*) ;; *) echo "avalanche: $url is not a 127.0.0.1 URL; refusing" >&2; return 1 ;; esac
  curl -sS --max-time 5 -H 'content-type: application/json' \
    --data "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"$method\",\"params\":$params}" "$url"
}

# Refuse anything but the local L1 chain id (fails closed).
ava_require_chain() {
  local rpc="$1" got
  got="$(ava_rpc "$rpc" eth_chainId '[]' | jq -r '.result // empty')" || true
  [ -n "$got" ] || { echo "avalanche: no eth_chainId from $rpc" >&2; return 1; }
  got="$((got))"
  case "$got" in 43113 | 43114 | 43112) echo "avalanche: $rpc is chain $got (Fuji / C-Chain); refusing" >&2; return 1 ;; esac
  [ "$got" = "$AVA_CHAIN_ID" ] || { echo "avalanche: $rpc has chain id $got, expected $AVA_CHAIN_ID; refusing" >&2; return 1; }
}

# The node id behind a 127.0.0.1 HTTP port, or nothing.
ava_node_id() { ava_rpc "http://127.0.0.1:$1/ext/info" info.getNodeID 2>/dev/null | jq -r '.result.nodeID // empty' 2>/dev/null || true; }
