#!/usr/bin/env bash
# FM-42 part 2b: stop the local Avalanche network and the L1 cluster (devnet/avalanche-up.sh), and any node a fault
# restart started, plus a fault watcher left running. This runner's processes only. SIMULATED / PROTOTYPE.
set -uo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/avalanche-env.sh"
pkill -f "avalanche-fault.sh __watch" 2>/dev/null || true
if [ -x "$AVA_BIN" ]; then
  ava network stop </dev/null >/dev/null 2>&1 || true
  ava network clean </dev/null >/dev/null 2>&1 || true
fi
pkill -TERM -x avalanchego 2>/dev/null || true
sleep 2
pkill -KILL -x avalanchego 2>/dev/null || true
echo "avalanche network stopped"
