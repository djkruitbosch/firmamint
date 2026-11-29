#!/usr/bin/env bash
# Shared settings for the Firmamint local OP Stack devnet (FM-5). Sourced by up.sh, deploy.sh and down.sh.
# Testnet only: the chain ids below are local kurtosis devnet ids (scripts/check_networks.py allow-list).

KURTOSIS_VERSION="1.8.1"           # the version optimism-package 1.4.0 pins in its mise.toml
OP_PACKAGE="github.com/ethpandaops/optimism-package@1.4.0"
ENCLAVE="firmamint-devnet"
L1_CHAIN_ID=3151908
L2_CHAIN_ID=2151908
L1_SERVICE="el-1-geth-lighthouse"
L2_SERVICE="op-el-${L2_CHAIN_ID}-node0-op-geth"

DEVNET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$DEVNET_DIR")"

# RPC URL of a service's "rpc" port, as kurtosis maps it to localhost.
devnet_rpc() {
  local url
  url="$(kurtosis port print "$ENCLAVE" "$1" rpc)" || return 1
  case "$url" in http://*) echo "$url" ;; *) echo "http://$url" ;; esac
}

# Refuse anything but the expected devnet chain id (fails closed).
devnet_require_chain() {
  local rpc="$1" want="$2" got
  got="$(cast chain-id --rpc-url "$rpc")" || { echo "devnet: no answer from $rpc" >&2; return 1; }
  if [ "$got" != "$want" ]; then
    echo "devnet: $rpc has chain id $got, expected $want; refusing" >&2
    return 1
  fi
}
