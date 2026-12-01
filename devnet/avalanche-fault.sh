#!/usr/bin/env bash
# FM-42 part 2b: inject a benchmark-A fault on the local Avalanche L1 (docs/benchmark-a.md §9.3), called by the runner.
#   bash devnet/avalanche-fault.sh F5|F5b down|up <faults.jsonl>
# F5 = 1 of the 5 L1 validator nodes stopped, F5b = 2 stopped together (quorum lost). The nodes are the non-RPC L1
# validators from devnet/.work-avalanche/state.json (observed by avalanche-up.sh), lowest node id first; the RPC node is
# never stopped. A node is stopped with SIGTERM to its process and started again with the same command line, from the
# same directory. While it is down a watcher samples every 2 s: is its 127.0.0.1 HTTP port closed, and is it gone from
# the RPC node's `info.peers`. "up" appends the mark {fault, how, start_unix_ms, end_unix_ms, observed_down,
# observed_detail}; `observed_down` is true only if every sample saw the port closed and (after a 5 s grace for the
# disconnect) no peer entry. Last stdout line: what it did. Local only (this runner's processes). F2 is the runner's gate.
# Time caps (FM-42 review): the runner kills this script after 120 s (FAULT_CMD_TIMEOUT_MS), so "down" waits at most
# 30 s for all nodes to stop and "up" at most 75 s for all nodes to answer, together, not per node. Every process this
# script leaves running has stdin, stdout and stderr redirected, so none holds the runner's output open (restart_saved).
# "up" also works after a "down" that was cut short (the runner's restore in its finally): it starts every node it
# saved a command line for; without a start time it writes no mark.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/avalanche-env.sh"

# Start a stopped node again from its saved command line and directory; the bench keys are not passed on.
# The redirects sit on the backgrounded subshell and the subshell `exec`s into setsid, so no bash process is left
# holding the runner's stdout pipe (FM-42 review 2026-11-30 03:10: `(cd X && setsid .. >>log 2>&1 &)` left one, and the
# runner's execFileSync waited for it until its 120 s cap). test/bench-fault-cmd.test.ts runs this through __restart.
restart_saved() { # <state dir> <port>
  local sd="$1" port="$2" args
  mapfile -d '' args <"$sd/$port.cmdline"
  mkdir -p "$AVA_WORK"
  (cd "$(cat "$sd/$port.cwd")" && exec setsid env -u FM_BENCH_KEYS -u FM_AVA_FUNDER_KEY "${args[@]}") \
    </dev/null >>"$AVA_WORK/restart-$port.log" 2>&1 &
}

if [ "${1:-}" = "__restart" ]; then
  # Test hook: __restart <state dir> <port> (no state.json needed).
  restart_saved "$2" "$3"
  echo "restarted $3"
  exit 0
fi

if [ "${1:-}" = "__watch" ]; then
  # Watcher: __watch <samples file> <rpc port> <port:nodeID>...
  out="$2" rpcport="$3"; shift 3
  while :; do
    t="$(date +%s%3N)"
    for pn in "$@"; do
      port="${pn%%:*}" id="${pn#*:}"
      if [ -n "$(ava_node_id "$port")" ]; then up=1; else up=0; fi
      listed="$(ava_rpc "http://127.0.0.1:$rpcport/ext/info" info.peers "{\"nodeIDs\":[\"$id\"]}" 2>/dev/null | jq -r '(.result.peers // []) | length' 2>/dev/null || echo err)"
      echo "$t $id $up $listed" >>"$out"
    done
    sleep 2
  done
fi

fault="$1" dir="$2" marks="$3"
case "$fault" in
  F5) n=1 ;;
  F5b) n=2 ;;
  *) echo "avalanche-fault: unknown fault $fault" >&2; exit 1 ;;
esac
[ -f "$AVA_STATE" ] || { echo "avalanche-fault: no $AVA_STATE (run devnet/avalanche-up.sh first)" >&2; exit 1; }
rpcport="$(jq -r .rpcPort "$AVA_STATE")"
mapfile -t targets < <(jq -r --argjson rp "$rpcport" '[.l1Nodes[] | select(.port != $rp)] | sort_by(.nodeID) | .[] | "\(.port):\(.nodeID)"' "$AVA_STATE" | head -n "$n")
[ "${#targets[@]}" = "$n" ] || { echo "avalanche-fault: fewer than $n non-RPC validator nodes" >&2; exit 1; }
sd="$(dirname "$marks")/.fault-$fault"
now_ms() { date +%s%3N; }
pid_on() { ss -Hltnp "sport = :$1" 2>/dev/null | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2; }
ids="$(printf '%s\n' "${targets[@]}" | cut -d: -f2- | paste -sd' ' -)"

if [ "$dir" = "down" ]; then
  mkdir -p "$sd"
  for pn in "${targets[@]}"; do
    port="${pn%%:*}"
    pid="$(pid_on "$port")"
    [ -n "$pid" ] || { echo "avalanche-fault: no process on port $port" >&2; exit 1; }
    cp "/proc/$pid/cmdline" "$sd/$port.cmdline"
    readlink "/proc/$pid/cwd" >"$sd/$port.cwd"
    kill -TERM "$pid"
  done
  deadline=$(($(now_ms) + 30000))
  while :; do
    left=()
    for pn in "${targets[@]}"; do port="${pn%%:*}"; [ -z "$(pid_on "$port")" ] || left+=("$port"); done
    [ "${#left[@]}" = 0 ] && break
    [ "$(now_ms)" -lt "$deadline" ] || { echo "avalanche-fault: node(s) on port ${left[*]} did not stop within 30 s" >&2; exit 1; }
    sleep 0.5
  done
  now_ms >"$sd/start"
  setsid bash "${BASH_SOURCE[0]}" __watch "$sd/samples" "$rpcport" "${targets[@]}" </dev/null >/dev/null 2>&1 &
  echo $! >"$sd/watcher.pid"
else
  # Exit 3: no saved state, so nothing to start (never stopped, or an earlier "up" already restarted the nodes and
  # cleared it). The runner's restore in its finally reads exit 3 as "nothing to restore" (restoreLine).
  ls "$sd"/*.cmdline >/dev/null 2>&1 || { echo "avalanche-fault: no saved state for $fault (never stopped, or already restarted)" >&2; exit 3; }
  end="$(now_ms)"
  [ -f "$sd/watcher.pid" ] && kill "$(cat "$sd/watcher.pid")" 2>/dev/null || true
  if [ ! -f "$sd/start" ]; then
    # A "down" cut short: start what was stopped, no mark (the run already failed on the cut).
    for f in "$sd"/*.cmdline; do
      port="$(basename "$f" .cmdline)"
      [ -n "$(pid_on "$port")" ] && continue
      restart_saved "$sd" "$port"
    done
    rm -rf "$sd"
    echo "restarted after a cut-short down"
    exit 0
  fi
  # The observation (§9.3: from what was seen, never assumed).
  start="$(cat "$sd/start")"
  total=0 port_open=0 listed=0 errs=0
  if [ -f "$sd/samples" ]; then
    while read -r t _ up l; do
      total=$((total + 1))
      [ "$up" = 1 ] && port_open=$((port_open + 1))
      if [ "$l" = err ]; then errs=$((errs + 1)); elif [ "$t" -gt $((start + 5000)) ] && [ "$l" != 0 ]; then listed=$((listed + 1)); fi
    done <"$sd/samples"
  fi
  if [ "$total" -gt 0 ] && [ "$port_open" = 0 ] && [ "$listed" = 0 ]; then observed=true; else observed=false; fi
  detail="$n of 5 validators ($ids) stopped for $(((end - start) / 1000)) s: $total samples (every 2 s), HTTP port answered in $port_open, listed in the RPC node's info.peers after 5 s in $listed, peers query failed in $errs"
  # Start the same nodes again, same command line and directory; the bench keys are not passed on.
  for pn in "${targets[@]}"; do
    port="${pn%%:*}"
    restart_saved "$sd" "$port"
  done
  jq -nc --arg f "$fault" --arg how "SIGTERM to the avalanchego process of $ids (restart with the same command line)" \
    --argjson s "$start" --argjson e "$end" --argjson o "$observed" --arg d "$detail" \
    '{fault: $f, how: $how, start_unix_ms: $s, end_unix_ms: $e, observed_down: $o, observed_detail: $d}' >>"$marks"
  # Wait for all restarted nodes together, 75 s in all (each probe is capped at 5 s by ava_rpc).
  deadline=$(($(now_ms) + 75000))
  left=("${targets[@]}")
  while [ "${#left[@]}" -gt 0 ] && [ "$(now_ms)" -lt "$deadline" ]; do
    still=()
    for pn in "${left[@]}"; do port="${pn%%:*}"; [ -n "$(ava_node_id "$port")" ] || still+=("$pn"); done
    left=("${still[@]}")
    [ "${#left[@]}" = 0 ] || sleep 1
  done
  for pn in "${left[@]}"; do
    echo "avalanche-fault: node on port ${pn%%:*} not answering 75 s after the restart (see $AVA_WORK/restart-${pn%%:*}.log)" >&2
  done
  rm -rf "$sd"
fi
echo "SIGTERM $ids"
