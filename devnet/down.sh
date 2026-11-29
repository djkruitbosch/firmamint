#!/usr/bin/env bash
# Stop the Firmamint local OP Stack devnet (FM-5) and remove its enclave. Safe to run when it isn't up.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh"

if ! command -v kurtosis >/dev/null; then
  echo "devnet: kurtosis not installed, nothing to stop"
  exit 0
fi
kurtosis enclave rm -f "$ENCLAVE" 2>/dev/null || true
kurtosis engine stop 2>/dev/null || true
echo "devnet down"
