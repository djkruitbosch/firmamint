#!/usr/bin/env bash
# Start the Firmamint local OP Stack devnet (FM-5): L1 + L2 in a kurtosis enclave, then print both chain ids.
# Needs Docker. Testnet only, no value. Usage: bash devnet/up.sh   (stop with: bash devnet/down.sh)
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

if ! command -v kurtosis >/dev/null || ! kurtosis version 2>/dev/null | grep -q "CLI Version:.*${KURTOSIS_VERSION}"; then
  echo "devnet: installing kurtosis CLI ${KURTOSIS_VERSION}"
  tmp="$(mktemp -d)"
  curl -fsSL -o "$tmp/k.tgz" \
    "https://github.com/kurtosis-tech/kurtosis-cli-release-artifacts/releases/download/${KURTOSIS_VERSION}/kurtosis-cli_${KURTOSIS_VERSION}_linux_amd64.tar.gz"
  tar -xzf "$tmp/k.tgz" -C "$tmp" kurtosis
  mkdir -p "${KURTOSIS_BIN_DIR:-$HOME/.local/bin}"
  install -m 0755 "$tmp/kurtosis" "${KURTOSIS_BIN_DIR:-$HOME/.local/bin}/kurtosis"
  export PATH="${KURTOSIS_BIN_DIR:-$HOME/.local/bin}:$PATH"
  rm -rf "$tmp"
fi
kurtosis analytics disable >/dev/null 2>&1 || true
kurtosis engine start

kurtosis run --enclave "$ENCLAVE" "$OP_PACKAGE" --args-file "$DEVNET_DIR/network_params.yaml"

L1_RPC="$(devnet_rpc "$L1_SERVICE")"
L2_RPC="$(devnet_rpc "$L2_SERVICE")"
devnet_require_chain "$L1_RPC" "$L1_CHAIN_ID"
devnet_require_chain "$L2_RPC" "$L2_CHAIN_ID"

# Wait until the L2 makes blocks.
for _ in $(seq 1 60); do
  [ "$(cast block-number --rpc-url "$L2_RPC" 2>/dev/null || echo 0)" -gt 2 ] && break
  sleep 2
done

echo "devnet up (SIMULATED / PROTOTYPE, testnet only)"
echo "L1 chain id: $L1_CHAIN_ID  rpc: $L1_RPC"
echo "L2 chain id: $L2_CHAIN_ID  rpc: $L2_RPC  block: $(cast block-number --rpc-url "$L2_RPC")"
