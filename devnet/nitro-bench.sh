#!/usr/bin/env bash
# FM-41 part 3, workstream A step A3: the FM-37 harness on the local Arbitrum Nitro testnode (docs/benchmark-a.md §8),
# profile `arbitrum-local`: warm-up, steady 1/5/20 op/s, then F1 (sequencer stopped), F2 (RPC gate closed, by the
# runner) and F3 (batch poster stopped), 60 s each. SIMULATED / PROTOTYPE, devnet ETH only, local only: the runner
# refuses any chain pair but L2 412346 / L1 1337 (and 421614 / 42161 / 42170 by name).
# Usage: bash devnet/nitro-bench.sh   (after devnet/nitro-up.sh)
#
# Keys: the testnode's own public dev keys only, in env vars, never printed: its funnel (prefunded on the L2 by
# test-node.bash) and 8 senders `user_fm-bench-<i>` (its own naming scheme), topped up with devnet ETH from the funnel
# by src/adapter/nitro-prep.ts, which also deploys the FM-4 contracts. No faucet, no outside key, no public network.
# Output: theos-is/.work-bench-a/{raw.csv,faults.jsonl,summary.md,summary.json,f1b.json,fundings.json} (git-ignored; the CI job uploads it as
# the artifact bench-a-arbitrum-local) and summary.md appended to $GITHUB_STEP_SUMMARY when set.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/nitro-env.sh"

nitro_require_chain "$NITRO_L2_RPC" "$NITRO_L2_CHAIN_ID"
nitro_require_chain "$NITRO_L1_RPC" "$NITRO_L1_CHAIN_ID"
FM_ARB_SEQUENCER_INBOX="$(nitro_sequencer_inbox)"
[[ "$FM_ARB_SEQUENCER_INBOX" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "nitro-bench: no SequencerInbox address from the testnode" >&2; exit 1; }

FM_BENCH_KEYS=""
for i in 1 2 3 4 5 6 7 8; do
  FM_BENCH_KEYS="${FM_BENCH_KEYS:+$FM_BENCH_KEYS,}$(nitro_user_key "fm-bench-$i")"
done
FM_NITRO_FUNNEL_KEY="$(nitro_funnel_key)"
export FM_BENCH_KEYS FM_NITRO_FUNNEL_KEY

(cd "$REPO_DIR/contracts" && forge build -q)
cd "$REPO_DIR/theos-is"
prep="$(FM_RPC="$NITRO_L2_RPC" timeout 300 npm run --silent nitro-prep | tail -n 1)"
unset FM_NITRO_FUNNEL_KEY
FM_REGISTRY="$(jq -r .registry <<<"$prep")"
FM_ANCHOR="$(jq -r .anchor <<<"$prep")"
echo "nitro-bench: FM-4 contracts on 412346: InstanceRegistry $FM_REGISTRY, AuditAnchor $FM_ANCHOR; $(jq '.fundings | length' <<<"$prep") senders topped up with devnet ETH"

OUT="$REPO_DIR/theos-is/.work-bench-a"
rm -rf "$OUT"
mkdir -p "$OUT"
jq '{chain_id: 412346, note: "devnet ETH from the testnode funnel, local only (SIMULATED / PROTOTYPE)", fundings}' <<<"$prep" >"$OUT/fundings.json"
# The image tags the testnode actually ran (§8: recorded; a different tag is a reviewed PR).
FM_BENCH_IMAGES="nitro-testnode@${NITRO_TESTNODE_COMMIT:0:7} $(nitro_compose images --format json 2>/dev/null | jq -r '[.[] | "\(.Repository):\(.Tag)"] | unique | join(" ")' 2>/dev/null || echo unknown)"
export FM_RPC="$NITRO_L2_RPC" FM_L1_RPC="$NITRO_L1_RPC" FM_REGISTRY FM_ANCHOR FM_ARB_SEQUENCER_INBOX \
  FM_BENCH_PROFILE=arbitrum-local FM_BENCH_OUT="$OUT" FM_BENCH_FAULT_CMD="$DEVNET_DIR/nitro-fault.sh" FM_BENCH_IMAGES

log="$(mktemp -p "$REPO_DIR/theos-is" .work-bench-log.XXXXXX)"
FM_ARB_INBOX="$(nitro_inbox)"
[[ "$FM_ARB_INBOX" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "nitro-bench: no Inbox address from the testnode" >&2; exit 1; }
export FM_ARB_INBOX
set +e
timeout 5220 npm run --silent bench-a 2>&1 | tee "$log"
code="${PIPESTATUS[0]}"
set -e
unset FM_BENCH_KEYS

# F1b (§8.3, timing only): was the delayed-inbox tx included after the sequencer came back, and when (up to 10 min).
f1b_md=""
if [ -f "$OUT/f1b-state.json" ]; then
  back="$(cat "$OUT/f1b-sequencer-back.ms" 2>/dev/null || true)"
  f1b_md="$(FM_NITRO_FUNNEL_KEY="" FM_RPC="$NITRO_L2_RPC" FM_L1_RPC="$NITRO_L1_RPC" FM_F1B_SEQUENCER_BACK_MS="$back" \
    timeout 660 node dist/src/adapter/nitro-f1b.js check "$OUT/f1b-state.json" "$OUT/f1b.json" 600 || echo "F1b: check failed")"
  echo "$f1b_md"
else
  f1b_md="### F1b: not run (no F1 state file)"
fi

if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  {
    echo "**$(grep -m1 '^bench-a: ' "$log" || echo "bench-a: no result line (exit $code)")**"
    echo
    if [ -f "$OUT/summary.md" ]; then cat "$OUT/summary.md"; fi
    echo
    echo "$f1b_md"
  } >>"$GITHUB_STEP_SUMMARY"
fi
rm -f "$log"
exit "$code"
