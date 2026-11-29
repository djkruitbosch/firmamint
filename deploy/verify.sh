#!/usr/bin/env bash
# Verify the OP Sepolia pair recorded in deploy/op-sepolia.json on the public explorers (FM-28). Testnet only, no value.
# Run by .github/workflows/deploy-testnet.yml right after deploy/testnet.sh (also when that run skipped as unchanged);
# never by hand from a routine (CLAUDE.md).
#
#   bash deploy/verify.sh                       verify on Sourcify + Blockscout, and on Etherscan if FM_ETHERSCAN_KEY is set
#   FM_VERIFY_DRY_RUN=1 bash deploy/verify.sh   print the commands only (no network, no key needed)
#
# Rules (ticket FM-28):
#   - chain 11155420 (OP Sepolia) only; anything else is refused before any call.
#   - forge publishes only the compiled sources of contracts/src (with forge-std, if imported), never other files.
#   - a failed verification never fails the deploy: this script always exits 0 once the inputs are valid; failures are
#     warnings in the summary (and a ticket if they keep failing).
#   - the Etherscan key comes from env FM_ETHERSCAN_KEY only (GitHub environment secret FM_ETHERSCAN_API_KEY, FM-29).
#     It is handed to the Etherscan call alone, as forge's env ETHERSCAN_API_KEY, never on a command line, never to
#     Sourcify or Blockscout, never printed. Empty or missing = "skipped (no key)".
# Writes `verified: {sourcify, blockscout, etherscan}` into deploy/op-sepolia.json and a Markdown table to
# $GITHUB_STEP_SUMMARY (stdout if unset).
set -uo pipefail

OP_SEPOLIA=11155420
REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
JSON="$REPO_DIR/deploy/op-sepolia.json"
DRY="${FM_VERIFY_DRY_RUN:-}"
ETHERSCAN_KEY="${FM_ETHERSCAN_KEY:-}"
unset FM_ETHERSCAN_KEY ETHERSCAN_API_KEY # only the Etherscan call below gets the key
BLOCKSCOUT_API="https://optimism-sepolia.blockscout.com/api/"
SOURCIFY_SERVER="https://sourcify.dev/server"
PAUSE="${FM_VERIFY_PAUSE:-5}" # seconds between explorer calls (Blockscout rate-limits)

[ -f "$JSON" ] || { echo "verify: deploy/op-sepolia.json not found; nothing to verify" >&2; exit 1; }
chain="$(jq -r '.chainId' "$JSON")"
[ "$chain" = "$OP_SEPOLIA" ] || { echo "verify: chain $chain is not OP Sepolia; refusing" >&2; exit 1; }
REGISTRY="$(jq -r '.contracts.InstanceRegistry // empty' "$JSON")"
AUDIT="$(jq -r '.contracts.AuditAnchor // empty' "$JSON")"
[[ "$REGISTRY" =~ ^0x[0-9a-fA-F]{40}$ && "$AUDIT" =~ ^0x[0-9a-fA-F]{40}$ ]] ||
  { echo "verify: no valid addresses in deploy/op-sepolia.json" >&2; exit 1; }

cd "$REPO_DIR/contracts"
# AuditAnchor's constructor takes the registry address: one 32-byte word, left-padded (same as cast abi-encode).
REG_LOWER="$(echo "${REGISTRY#0x}" | tr 'A-F' 'a-f')"
AUDIT_ARGS="000000000000000000000000${REG_LOWER}"

# run <verifier> <name> <addr> <source:Contract> [extra forge args...]: up to 3 tries, a pause before each call.
# Prints "verified" or "failed"; forge's output goes to stderr with the key (if any) masked.
run() {
  local verifier="$1" name="$2" addr="$3" target="$4" i out rc
  shift 4
  local cmd=(forge verify-contract --chain "$OP_SEPOLIA" --verifier "$verifier" --watch "$@" "$addr" "$target")
  if [ -n "$DRY" ]; then
    echo "dry run: ${cmd[*]}" >&2
    echo "dry-run"
    return
  fi
  for i in 1 2 3; do
    sleep "$PAUSE"
    if [ "$verifier" = etherscan ]; then
      out="$(ETHERSCAN_API_KEY="$ETHERSCAN_KEY" "${cmd[@]}" 2>&1)"
    else
      out="$("${cmd[@]}" 2>&1)"
    fi
    rc=$?
    [ -n "$ETHERSCAN_KEY" ] && out="${out//"$ETHERSCAN_KEY"/***}"
    echo "--- $verifier $name (try $i, exit $rc)" >&2
    echo "$out" | tail -n 15 >&2
    if [ "$rc" = 0 ] || echo "$out" | grep -qi "already verified"; then
      echo "verified"
      return
    fi
  done
  echo "failed"
}

# Sourcify's own record ("exact_match" / "match"), so the summary says which; falls back to forge's result.
sourcify_match() {
  local m
  [ -n "$DRY" ] && { echo "$2"; return; }
  m="$(curl -fsS --max-time 20 "$SOURCIFY_SERVER/v2/contract/$OP_SEPOLIA/$1" 2>/dev/null | jq -r '.match // empty' 2>/dev/null)"
  if [ -n "$m" ] && [ "$m" != null ]; then echo "$m"; else echo "$2"; fi
}

declare -A STATUS URL
for c in InstanceRegistry AuditAnchor; do
  if [ "$c" = InstanceRegistry ]; then addr="$REGISTRY" extra=(); else addr="$AUDIT" extra=(--constructor-args "$AUDIT_ARGS"); fi
  target="src/$c.sol:$c"

  r="$(run sourcify "$c" "$addr" "$target" "${extra[@]}")"
  STATUS[sourcify.$c]="$(sourcify_match "$addr" "$r")"
  URL[sourcify.$c]="https://repo.sourcify.dev/$OP_SEPOLIA/$addr"

  r="$(run blockscout "$c" "$addr" "$target" --verifier-url "$BLOCKSCOUT_API" "${extra[@]}")"
  STATUS[blockscout.$c]="$r"
  URL[blockscout.$c]="https://optimism-sepolia.blockscout.com/address/$addr?tab=contract"

  if [ -n "$ETHERSCAN_KEY" ] || [ -n "$DRY" ]; then
    r="$(run etherscan "$c" "$addr" "$target" "${extra[@]}")"
    STATUS[etherscan.$c]="$r"
  else
    STATUS[etherscan.$c]="skipped (no key)"
  fi
  URL[etherscan.$c]="https://sepolia-optimism.etherscan.io/address/$addr#code"
done
ETHERSCAN_KEY=""

# Record in deploy/op-sepolia.json (public data only: statuses and explorer links).
verified="{}"
for v in sourcify blockscout etherscan; do
  for c in InstanceRegistry AuditAnchor; do
    verified="$(jq -c --arg v "$v" --arg c "$c" --arg s "${STATUS[$v.$c]}" --arg u "${URL[$v.$c]}" \
      '.[$v][$c] = {status: $s, url: $u}' <<<"$verified")"
  done
done
if [ -z "$DRY" ]; then
  tmp="$(mktemp)"
  jq --argjson v "$verified" '.verified = $v' "$JSON" >"$tmp" && mv "$tmp" "$JSON"
  echo "verify: wrote verified{} into deploy/op-sepolia.json" >&2
fi

warn=0
{
  echo "### Verification (OP Sepolia, SIMULATED / PROTOTYPE)"
  echo
  echo "| Explorer | InstanceRegistry | AuditAnchor |"
  echo "|---|---|---|"
  for v in sourcify blockscout etherscan; do
    row="| $v"
    for c in InstanceRegistry AuditAnchor; do
      s="${STATUS[$v.$c]}"
      case "$s" in failed) warn=1; s="⚠️ failed" ;; esac
      row="$row | [$s](${URL[$v.$c]})"
    done
    echo "$row |"
  done
  [ "$warn" = 0 ] || { echo; echo "⚠️ A verification failed. The deploy stands; if it keeps failing, it becomes a ticket."; }
} >>"${GITHUB_STEP_SUMMARY:-/dev/stdout}"
[ "$warn" = 0 ] || echo "::warning::verification failed on at least one explorer (see summary)"
exit 0
