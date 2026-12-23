#!/usr/bin/env python3
"""Testnets-only guard (Firmamint build ground, D-20261123-71). Runs in pr-check; stdlib only.

Fails when:
  1. deploy/networks.json lists a chain id that is not in ALLOWED_CHAIN_IDS, unless it is a workstream A local
     benchmark id (BENCHMARK_LOCAL_CHAIN_IDS) on an entry marked `"benchmarkOnly": true` with a `local:` rpc;
  2. any tracked file under contracts/, deploy/, devnet/, theos-is/ or .github/ names a known mainnet RPC host,
     or a known mainnet chain id in a chain-id setting;
  3. its own self-test fails (fixtures with mainnet ids such as 1, 10, 42161, 42170 and 43114 must stay refused;
     the public testnets 421614 and 43113 must pass; FM-40, FM-49).

Arbitrum Sepolia (421614) and Avalanche Fuji (43113) are allowed testnets since FM-49 (DJ 2026-12-23, D-20261223-10,
which lifts "OP Stack only", D-20261124-93). Before that they were refused as PUBLIC_TESTNET_REFUSED (FM-40).

`--networks FILE` checks another networks.json (a fixture) instead of deploy/networks.json and skips the file scan.

Adding to ALLOWED_CHAIN_IDS or BENCHMARK_LOCAL_CHAIN_IDS, or removing from MAINNET_CHAIN_IDS, MAINNET_HOSTS,
PUBLIC_TESTNET_REFUSED or PUBLIC_TESTNET_HOSTS, loosens a hard limit: the reviewer never merges such a PR without
DJ's recorded yes (REVIEWER.md step 4).
"""
import json
import os
import re
import subprocess
import sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

ALLOWED_CHAIN_IDS = {
    31337: "Anvil (local)",
    11155111: "Sepolia",
    11155420: "OP Sepolia",
    # Local OP Stack devnet (FM-5, devnet/env.sh): kurtosis devnet ids, private to the enclave, never public.
    3151908: "local OP devnet L1 (kurtosis)",
    2151908: "local OP devnet L2 (kurtosis)",
    # Public testnets of Arbitrum and Avalanche (FM-49; DJ 2026-12-23, D-20261223-10). Testnet faucets only, no value.
    421614: "Arbitrum Sepolia",
    43113: "Avalanche Fuji",
}

# Workstream A benchmarking only, local devnets only (FM-40; DJ 2026-11-28 via Noor, pm/orders/2026-11-29-QA1-QA2.md
# on ops: Q-A1 yes, Q-A2 (a)). Never a deploy target: deploy/testnet.sh stays OP Sepolia / Anvil only. Allowed in
# deploy/networks.json only on an entry with "benchmarkOnly": true and a "local: ..." rpc.
BENCHMARK_LOCAL_CHAIN_IDS = {
    1337: "Arbitrum Nitro testnode L1 (local only, workstream A, DJ 2026-11-28)",
    412346: "Arbitrum Nitro testnode L2 (local only, workstream A, DJ 2026-11-28)",
    7311020: "Avalanche local Subnet-EVM L1 (local only, workstream A, DJ 2026-11-28)",
}

# Public testnets of other chains that are refused. Empty since FM-49 (Arbitrum Sepolia and Fuji moved to
# ALLOWED_CHAIN_IDS, their RPC hosts are no longer refused). Kept so a later refusal has one place to go.
PUBLIC_TESTNET_REFUSED = {}
PUBLIC_TESTNET_HOSTS = []

# Known production chains (never allowed). Used to flag chain-id settings in config files.
MAINNET_CHAIN_IDS = {1, 10, 8453, 42161, 42170, 43114, 137, 56, 7777777, 480, 130, 57073, 1868, 34443}

MAINNET_HOSTS = [
    "mainnet.optimism.io", "mainnet.base.org", "arb1.arbitrum.io", "nova.arbitrum.io",
    "api.avax.network/ext/bc/C", "eth-mainnet", "opt-mainnet", "base-mainnet", "arb-mainnet",
    "mainnet.infura.io", "cloudflare-eth.com", "eth.llamarpc.com", "rpc.ankr.com/eth",
]

SCAN_DIRS = ("contracts", "deploy", "devnet", "theos-is", ".github")
SKIP_PARTS = ("node_modules", "/lib/", "/out/", "/cache/", "/broadcast/")
CHAIN_ID_SETTING = re.compile(r'(chain[_-]?id|chainId)\s*["\']?\s*[:=]\s*["\']?(\d+)', re.I)


def tracked_files():
    try:
        out = subprocess.run(["git", "-C", REPO, "ls-files"], capture_output=True, text=True, check=True).stdout
        files = out.splitlines()
    except Exception:
        files = []
        for d in SCAN_DIRS:
            for root, _, names in os.walk(os.path.join(REPO, d)):
                files += [os.path.relpath(os.path.join(root, n), REPO) for n in names]
    return [f for f in files if f.startswith(SCAN_DIRS) and not any(p in "/" + f for p in SKIP_PARTS)]


def check_networks_json(nets, label="deploy/networks.json"):
    errors = []
    for name, net in (nets.get("networks") or {}).items():
        cid = net.get("chainId")
        if cid in MAINNET_CHAIN_IDS:
            errors.append(f"{label}: {name} has chainId {cid}, a mainnet")
        elif cid in PUBLIC_TESTNET_REFUSED:
            errors.append(f"{label}: {name} has chainId {cid} ({PUBLIC_TESTNET_REFUSED[cid]}), a public testnet "
                          "of another chain (refused, Q-A2 (a): local devnets only)")
        elif cid in BENCHMARK_LOCAL_CHAIN_IDS:
            if net.get("benchmarkOnly") is not True or not str(net.get("rpc", "")).startswith("local:"):
                errors.append(f"{label}: {name} has chainId {cid}, a workstream A benchmark id: needs "
                              '"benchmarkOnly": true and a "local: ..." rpc')
        elif cid not in ALLOWED_CHAIN_IDS:
            errors.append(f"{label}: {name} has chainId {cid}, not an allowed testnet")
    return errors


def scan_text(f, text):
    errors = []
    low = text.lower()
    for host in MAINNET_HOSTS:
        if host.lower() in low:
            errors.append(f"{f}: names a mainnet RPC host ({host})")
    for host in PUBLIC_TESTNET_HOSTS:
        if host.lower() in low:
            errors.append(f"{f}: names a refused public testnet RPC host ({host})")
    for m in CHAIN_ID_SETTING.finditer(text):
        cid = int(m.group(2))
        if cid in MAINNET_CHAIN_IDS:
            errors.append(f"{f}: sets a mainnet chain id ({m.group(2)})")
        elif cid in PUBLIC_TESTNET_REFUSED:
            errors.append(f"{f}: sets a refused public testnet chain id ({m.group(2)})")
    return errors


def self_test():
    """Mainnet ids (43114, 42161, 42170, 1, 10, ...) never pass; the FM-49 public testnets 421614 and 43113 pass;
    the local benchmark ids need their marks."""
    problems = []
    local = {"rpc": "local: devnet/x.sh prints it", "benchmarkOnly": True}
    for cid in (43114, 42161, 42170, 1, 10, 8453):
        if not check_networks_json({"networks": {"x": dict(local, chainId=cid)}}, "fixture"):
            problems.append(f"networks fixture with chainId {cid} was not refused")
        if not scan_text("fixture", f'"chainId": {cid}'):
            problems.append(f"file fixture setting chainId {cid} was not refused")
    for host in PUBLIC_TESTNET_HOSTS + MAINNET_HOSTS:
        if not scan_text("fixture", f"rpc = https://{host}/rpc"):
            problems.append(f"file fixture naming {host} was not refused")
    for cid in (421614, 43113):
        if cid not in ALLOWED_CHAIN_IDS or cid in MAINNET_CHAIN_IDS:
            problems.append(f"public testnet {cid} is not on the allow-list (FM-49)")
        if check_networks_json({"networks": {"x": {"chainId": cid, "rpc": "https://x"}}}, "fixture"):
            problems.append(f"networks fixture with public testnet {cid} was refused (FM-49)")
        if scan_text("fixture", f'"chainId": {cid}'):
            problems.append(f"file fixture setting public testnet {cid} was refused (FM-49)")
    for host in ("sepolia-rollup.arbitrum.io", "api.avax-test.network/ext/bc/C/rpc"):
        if scan_text("fixture", f"rpc = https://{host}"):
            problems.append(f"file fixture naming the public testnet host {host} was refused (FM-49)")
    for cid in BENCHMARK_LOCAL_CHAIN_IDS:
        if check_networks_json({"networks": {"x": dict(local, chainId=cid)}}, "fixture"):
            problems.append(f"local benchmark id {cid} with its marks was refused")
        if not check_networks_json({"networks": {"x": {"chainId": cid, "rpc": "local: x"}}}, "fixture"):
            problems.append(f"local benchmark id {cid} without benchmarkOnly was not refused")
        if not check_networks_json({"networks": {"x": {"chainId": cid, "rpc": "https://x", "benchmarkOnly": True}}},
                                   "fixture"):
            problems.append(f"local benchmark id {cid} with a non-local rpc was not refused")
        if cid in ALLOWED_CHAIN_IDS or cid in MAINNET_CHAIN_IDS or cid in PUBLIC_TESTNET_REFUSED:
            problems.append(f"local benchmark id {cid} overlaps another list")
    return problems


def main():
    args = sys.argv[1:]
    problems = self_test()
    if problems:
        print("check_networks self-test failed:")
        for p in problems:
            print("  -", p)
        sys.exit(1)
    if args[:1] == ["--networks"] and len(args) == 2:
        errors = check_networks_json(json.load(open(args[1])), args[1])
        if errors:
            print("Testnets only (CLAUDE.md hard limits). Found:")
            for e in errors:
                print("  -", e)
            sys.exit(1)
        print(f"networks ok: {args[1]}")
        return
    if args:
        print("usage: check_networks.py [--networks FILE]")
        sys.exit(2)
    errors = []
    nets_path = os.path.join(REPO, "deploy", "networks.json")
    if os.path.exists(nets_path):
        errors += check_networks_json(json.load(open(nets_path)))
    for f in tracked_files():
        if f == "scripts/check_networks.py":
            continue
        try:
            text = open(os.path.join(REPO, f), encoding="utf-8", errors="ignore").read()
        except OSError:
            continue
        errors += scan_text(f, text)
    if errors:
        print("Testnets only (CLAUDE.md hard limits). Found:")
        for e in errors:
            print("  -", e)
        sys.exit(1)
    print("networks ok: only allow-listed testnets (%s); local benchmark ids (workstream A): %s" % (
        ", ".join(f"{k} {v}" for k, v in ALLOWED_CHAIN_IDS.items()),
        ", ".join(str(k) for k in BENCHMARK_LOCAL_CHAIN_IDS)))


if __name__ == "__main__":
    main()
