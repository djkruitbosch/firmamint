#!/usr/bin/env bash
# FM-41 (benchmark A3): shared settings for the local Arbitrum Nitro testnode (docs/benchmark-a.md §8). Sourced by
# nitro-up.sh, nitro-bench.sh, nitro-fault.sh and nitro-down.sh. Benchmarking only, local devnet only (CLAUDE.md, the
# workstream A exception, FM-40): L1 1337 / L2 412346 (`BENCHMARK_LOCAL_CHAIN_IDS` in scripts/check_networks.py).
# Never Arbitrum Sepolia 421614, One 42161 or Nova 42170, never a public Arbitrum RPC. SIMULATED / PROTOTYPE.

NITRO_TESTNODE_REPO="https://github.com/OffchainLabs/nitro-testnode.git"
NITRO_TESTNODE_COMMIT="3e2bbc2fae7cb4772ed3ad0ca872a5310511f28e" # §8, pinned; a different commit is a reviewed PR
NITRO_L1_CHAIN_ID=1337
NITRO_L2_CHAIN_ID=412346
# The testnode's own ports, bound to 127.0.0.1 by its docker-compose.yaml (geth 8545, sequencer 8547). No other host.
NITRO_L1_RPC="http://127.0.0.1:8545"
NITRO_L2_RPC="http://127.0.0.1:8547"

DEVNET_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$DEVNET_DIR")"
# Clone outside the repo tree's tracked files; git-ignored (.work-*).
NITRO_DIR="${NITRO_DIR:-$REPO_DIR/devnet/.work-nitro-testnode}"

# Refuse anything but the expected local chain id (fails closed).
nitro_require_chain() {
  local rpc="$1" want="$2" got
  case "$rpc" in http://127.0.0.1:*) ;; *) echo "nitro: $rpc is not a 127.0.0.1 RPC; refusing" >&2; return 1 ;; esac
  got="$(cast chain-id --rpc-url "$rpc")" || { echo "nitro: no answer from $rpc" >&2; return 1; }
  if [ "$got" != "$want" ]; then
    echo "nitro: $rpc has chain id $got, expected $want; refusing" >&2
    return 1
  fi
}

# The testnode's named dev keys, by its own scheme (nitro-testnode scripts/accounts.ts at the pinned commit):
# "funnel" is index 0 of its public test mnemonic; "user_<name>" is sha256(<name>). Public test keys, devnet ETH only.
# Printed nowhere: callers keep them in variables / env vars.
NITRO_DEV_WORDS="indoor dish desk flag debris potato excuse depart ticket judge file exit"
nitro_funnel_key() { cast wallet private-key "$NITRO_DEV_WORDS" 0; }
nitro_user_key() { printf '0x%s' "$(printf '%s' "user_$1" | sha256sum | cut -c1-64)"; }

# docker compose in the testnode checkout (service names come from `docker compose ps`, never guessed).
nitro_compose() { (cd "$NITRO_DIR" && docker compose "$@"); }

# The SequencerInbox address from the testnode's own deployment output (the config volume).
nitro_sequencer_inbox() {
  nitro_compose run --rm --no-deps --entrypoint sh poster -c "jq -r '.[0].rollup[\"sequencer-inbox\"]' /config/deployed_chain_info.json" | tail -n 1 | tr -d '\r\n'
}

# The delayed Inbox address (L1), same source. F1b only (src/adapter/nitro-f1b.ts).
nitro_inbox() {
  nitro_compose run --rm --no-deps --entrypoint sh poster -c "jq -r '.[0].rollup.inbox' /config/deployed_chain_info.json" | tail -n 1 | tr -d '\r\n'
}

# FM-48: the images that ran, for §8.6 provenance: every tag of every running container's image, unique, one line.
# Not `docker compose images --format json` (its JSON shape differs between Compose versions and printed `unknown`
# in the FM-47 run), and the image ids rather than the compose `image:` names, because the testnode re-tags the
# pulled `offchainlabs/nitro-node:<tag>` as `nitro-node-dev-testnode`: both tags are listed. Fails (non-zero, reason
# on stderr) when no container runs or docker fails, so the callers' `unknown` fallback stays for a real failure.
nitro_images() {
  local cids iids tags
  cids="$(nitro_compose ps -q)" || return 1
  [ -n "$cids" ] || { echo "nitro: no running testnode containers" >&2; return 1; }
  # shellcheck disable=SC2086 # word splitting of the id lists is intended
  iids="$(docker inspect --format '{{.Image}}' $cids | sort -u)" || return 1
  # shellcheck disable=SC2086
  tags="$(docker image inspect --format '{{range .RepoTags}}{{println .}}{{end}}' $iids | grep -v '^$' | sort -u | paste -sd' ' -)" || return 1
  [ -n "$tags" ] || { echo "nitro: running images have no tags" >&2; return 1; }
  printf '%s\n' "$tags"
}
