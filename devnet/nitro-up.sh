#!/usr/bin/env bash
# FM-41 (benchmark A3): start the local Arbitrum Nitro testnode in Rollup mode with Ethereum DA (docs/benchmark-a.md
# §8.1): `test-node.bash --init-force --pos --no-simple --detach` at the pinned commit. No AnyTrust, no ReferenceDA,
# no L3, no timeboost, no tokenbridge. Prints both local RPCs (127.0.0.1 only) and stops on any chain id but
# L1 1337 / L2 412346. Needs Docker. SIMULATED / PROTOTYPE, devnet ETH only. Stop with: bash devnet/nitro-down.sh
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/nitro-env.sh"

if [ ! -d "$NITRO_DIR/.git" ]; then
  git clone -q "$NITRO_TESTNODE_REPO" "$NITRO_DIR"
fi
git -C "$NITRO_DIR" fetch -q origin "$NITRO_TESTNODE_COMMIT" 2>/dev/null || true
git -C "$NITRO_DIR" checkout -q --detach "$NITRO_TESTNODE_COMMIT"
[ "$(git -C "$NITRO_DIR" rev-parse HEAD)" = "$NITRO_TESTNODE_COMMIT" ] || { echo "nitro-up: testnode is not at $NITRO_TESTNODE_COMMIT" >&2; exit 1; }

# The flags of §8.1, nothing else. The testnode's defaults pin its images (node v3.12.2-5f02f3f, contracts v3.2.0).
(cd "$NITRO_DIR" && ./test-node.bash --init-force --pos --no-simple --detach)

nitro_require_chain "$NITRO_L1_RPC" "$NITRO_L1_CHAIN_ID"
nitro_require_chain "$NITRO_L2_RPC" "$NITRO_L2_CHAIN_ID"

# The services §8.3 acts on must exist under these names (from docker compose, not assumed). Without `--validate`
# (heavy WASM validation of every block, not in §8.1) the pinned test-node.bash runs its staker as `staker-unsafe`.
running="$(nitro_compose ps --services --status running)"
for svc in geth sequencer poster staker-unsafe; do
  grep -qx "$svc" <<<"$running" || { echo "nitro-up: service $svc is not running (got: $(paste -sd' ' <<<"$running"))" >&2; exit 1; }
done
for svc in $running; do
  case "$svc" in *anytrust* | das-* | referenceda* | timeboost* | sequencer_[bcd] | l3*) echo "nitro-up: unexpected service $svc (not Rollup + Ethereum DA); refusing" >&2; exit 1 ;; esac
done

inbox="$(nitro_sequencer_inbox)"
[[ "$inbox" =~ ^0x[0-9a-fA-F]{40}$ ]] && [ "$(cast code --rpc-url "$NITRO_L1_RPC" "$inbox")" != "0x" ] \
  || { echo "nitro-up: no SequencerInbox code at '$inbox' on L1" >&2; exit 1; }

echo "nitro testnode up (SIMULATED / PROTOTYPE, local only, Rollup + Ethereum DA)"
echo "L1 chain id: $NITRO_L1_CHAIN_ID  rpc: $NITRO_L1_RPC  block: $(cast block-number --rpc-url "$NITRO_L1_RPC")"
echo "L2 chain id: $NITRO_L2_CHAIN_ID  rpc: $NITRO_L2_RPC  block: $(cast block-number --rpc-url "$NITRO_L2_RPC")"
echo "SequencerInbox (L1): $inbox"
echo "images: $(nitro_compose images --format json 2>/dev/null | jq -r '[.[] | "\(.Repository):\(.Tag)"] | unique | join(" ")' 2>/dev/null || echo unknown)"
