// FM-42 part 2b (benchmark A4, docs/benchmark-a.md §9.1, §9.5): prepare the LOCAL Avalanche L1 (Subnet-EVM, chain id
// 7311020) for the bench run. SIMULATED / PROTOTYPE, local test tokens only, the workstream A exception in CLAUDE.md
// (benchmarking only, local only).
//
//   node dist/src/adapter/avalanche-prep.js validators <P-Chain URI> <subnetID>
//       §9.1 validator check (review notes b, c): `platform.getCurrentValidators` for the L1's subnet on the LOCAL
//       P-Chain; refuses unless exactly 5 validators of weight 100 with balance > 0. Last stdout line: the printable set.
//   FM_RPC=<L1 RPC> FM_AVA_FUNDER_ADDRESS=<ewoq address> FM_AVA_CLI_BIN=<pinned CLI> FM_BENCH_KEYS=<8 keys>
//   node dist/src/adapter/avalanche-prep.js
//       moves test tokens from the CLI's prefunded local test key (ewoq, `--test-defaults` genesis) to the 8 bench
//       senders, inside the L1 only, and deploys the FM-4 contracts from it, as the A1 runner gets them on the OP
//       devnet. Last stdout line: {"registry","anchor","fundings":[{address,tx}]}.
//       The ewoq key is not in this repo (review of PR #59): it is read at run time from the CLI, see findEwoqKey().
//
// Only 127.0.0.1 hosts; only chain 7311020 (Fuji 43113, C-Chain 43114 and the local C-Chain 43112 are refused by name).
// Keys come from env vars (the bench senders) or the CLI (ewoq, findEwoqKey()) and are never printed. No faucet, no outside key, no public network.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { AVA_LOCAL, AVA_REFUSED_CHAIN_IDS, checkValidatorSet, type ValidatorRow } from "./avalanche-clocks.js";

/** Test tokens per bench sender: far above a run's worst case (the A1 devnet profile spends < 0.1 per key). */
export const AVA_FUND_PER_KEY = parseEther("10");
/** Below this a sender is topped up to AVA_FUND_PER_KEY; above it, left alone (a re-run sends nothing). */
export const AVA_MIN_BALANCE = parseEther("1");

const LOCAL_URL = /^http:\/\/127\.0\.0\.1:\d+(\/[A-Za-z0-9/._-]*)?$/;

/** Refuses anything but the local L1 7311020 behind 127.0.0.1. Throws with the reason. */
export function avaPrepGuard(rpcUrl: string, chainId: number): void {
  if (!LOCAL_URL.test(rpcUrl) || rpcUrl.includes("..")) throw new Error("avalanche-prep: the RPC is not a 127.0.0.1 URL; refused");
  if ((AVA_REFUSED_CHAIN_IDS as readonly number[]).includes(chainId)) throw new Error(`avalanche-prep: chain ${chainId} is a public or C-Chain id; refused`);
  if (chainId !== AVA_LOCAL.chainId) throw new Error(`avalanche-prep: chain ${chainId} is not the local L1 ${AVA_LOCAL.chainId}; refused`);
}

/** The funder key must belong to the expected address (the genesis allocation that avalanche-up.sh checked). */
export function funderGuard(address: string, expected: string): void {
  if (address.toLowerCase() !== expected.toLowerCase()) throw new Error(`avalanche-prep: the funder key is not ${expected}; refused`);
}

const HEX64 = /^(0x)?([0-9a-fA-F]{64})$/;

/**
 * The CLI's public local test key ewoq, read at run time, never from this repo and never printed (review of PR #59):
 * 1. `~/.avalanche-cli/key/ewoq.pk` (FM_AVA_KEY_FILE), if the CLI wrote one; else
 * 2. the pinned CLI binary itself (FM_AVA_CLI_BIN, sha256-checked by avalanche-up.sh), which embeds the key as hex:
 *    every 64-hex run in it is tried and only the one whose address is `expected` is taken.
 * Either way the key must belong to `expected` (the genesis allocation avalanche-up.sh checked), else it throws.
 */
export function findEwoqKey(opts: { keyFile?: string; cliBin?: string; expected: string }): Hex {
  const want = opts.expected.toLowerCase();
  const owns = (k: string): boolean => privateKeyToAccount(`0x${k}` as Hex).address.toLowerCase() === want;
  if (opts.keyFile && existsSync(opts.keyFile)) {
    const m = HEX64.exec(readFileSync(opts.keyFile, "utf8").trim());
    if (m && owns(m[2]!.toLowerCase())) return `0x${m[2]!.toLowerCase()}`;
    throw new Error(`avalanche-prep: ${opts.keyFile} is not the key of ${opts.expected}; refused`);
  }
  if (!opts.cliBin || !existsSync(opts.cliBin)) throw new Error("avalanche-prep: no ewoq key file and no CLI binary (FM_AVA_CLI_BIN)");
  const text = readFileSync(opts.cliBin).toString("latin1");
  const seen = new Set<string>();
  for (const m of text.matchAll(/[0-9a-f]{64}/g)) {
    const k = m[0];
    if (seen.has(k)) continue;
    seen.add(k);
    try { if (owns(k)) return `0x${k}`; } catch { /* not a valid secp256k1 scalar */ }
  }
  throw new Error(`avalanche-prep: no key of ${opts.expected} in ${opts.cliBin}; refused`);
}

/** Maps a `platform.getCurrentValidators` result to the rows `checkValidatorSet()` takes. */
export function validatorRows(result: unknown): ValidatorRow[] {
  const vs = (result as { validators?: unknown })?.validators;
  if (!Array.isArray(vs)) throw new Error("avalanche-prep: platform.getCurrentValidators gave no validators array");
  return vs.map((v: Record<string, unknown>) => ({
    nodeID: String(v.nodeID), weight: String(v.weight ?? v.stakeAmount ?? "0"),
    ...(v.balance === undefined ? {} : { balance: String(v.balance) }),
    ...(v.validationID === undefined ? {} : { validationID: String(v.validationID) }),
  }));
}

/** One P-Chain call's cap (FM-42 review: the end-of-run validator check must not hang the job). */
export const PCHAIN_TIMEOUT_MS = 20_000;

async function pchain(uri: string, method: string, params: unknown): Promise<unknown> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(uri)) throw new Error("avalanche-prep: the P-Chain URI is not a plain 127.0.0.1 URL; refused");
  const res = await fetch(`${uri}/ext/bc/P`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(PCHAIN_TIMEOUT_MS),
  });
  const j = (await res.json()) as { result?: unknown; error?: { message?: string } };
  if (j.error || j.result === undefined) throw new Error(`avalanche-prep: ${method}: ${j.error?.message ?? "no result"}`);
  return j.result;
}

export async function validatorCheck(uri: string, subnetID: string): Promise<string> {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(uri)) throw new Error("avalanche-prep: the P-Chain URI is not a plain 127.0.0.1 URL; refused");
  if (!/^[1-9A-HJ-NP-Za-km-z]{40,60}$/.test(subnetID)) throw new Error("avalanche-prep: subnetID is not a cb58 id");
  return checkValidatorSet(validatorRows(await pchain(uri, "platform.getCurrentValidators", { subnetID })));
}

const need = (env: NodeJS.ProcessEnv, k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`avalanche-prep: ${k} is not set`);
  return v;
};

export async function avaPrep(env: NodeJS.ProcessEnv): Promise<{ registry: Hex; anchor: Hex; fundings: { address: Hex; tx: Hex }[] }> {
  const rpcUrl = need(env, "FM_RPC");
  if (!LOCAL_URL.test(rpcUrl)) throw new Error("avalanche-prep: FM_RPC is not a 127.0.0.1 URL; refused");
  const chainId = await createPublicClient({ transport: http(rpcUrl) }).getChainId();
  avaPrepGuard(rpcUrl, chainId);
  const chain = defineChain({
    id: chainId, name: "avalanche-local-l1", nativeCurrency: { name: "local test token (no value)", symbol: "FMB", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  const expected = need(env, "FM_AVA_FUNDER_ADDRESS");
  const funder = privateKeyToAccount(findEwoqKey({ keyFile: env.FM_AVA_KEY_FILE, cliBin: env.FM_AVA_CLI_BIN, expected }));
  funderGuard(funder.address, expected);
  const wallet = createWalletClient({ account: funder, chain, transport: http(rpcUrl) });
  const senders = need(env, "FM_BENCH_KEYS").split(",").map((k) => privateKeyToAccount(k.trim() as Hex).address);
  if (senders.length !== 8) throw new Error("avalanche-prep: FM_BENCH_KEYS needs 8 keys");

  const fundings: { address: Hex; tx: Hex }[] = [];
  for (const address of senders) {
    if ((await pub.getBalance({ address })) >= AVA_MIN_BALANCE) continue;
    const tx = await wallet.sendTransaction({ to: address, value: AVA_FUND_PER_KEY });
    const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`avalanche-prep: funding ${address} reverted (${tx})`);
    fundings.push({ address, tx });
  }

  const out = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "contracts", "out");
  const art = (n: string) => {
    const f = join(out, `${n}.sol`, `${n}.json`);
    if (!existsSync(f)) throw new Error(`avalanche-prep: ${f} missing (run forge build in contracts/)`);
    const j = JSON.parse(readFileSync(f, "utf8")) as { abi: unknown[]; bytecode: { object: Hex } };
    return { abi: j.abi, bytecode: j.bytecode.object };
  };
  const deploy = async (n: string, args: unknown[]): Promise<Hex> => {
    const a = art(n);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`avalanche-prep: ${n} deploy failed (${hash})`);
    if ((await pub.getCode({ address: r.contractAddress })) === undefined) throw new Error(`avalanche-prep: no code for ${n}`);
    return r.contractAddress;
  };
  const registry = await deploy("InstanceRegistry", []);
  const anchor = await deploy("AuditAnchor", [registry]);
  return { registry, anchor, fundings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, a, b] = process.argv.slice(2);
  const run = cmd === "validators"
    ? validatorCheck(a ?? "", b ?? "").then((line) => line)
    : avaPrep(process.env).then((r) => JSON.stringify(r));
  run.then(
    (line) => { console.log(line); },
    (e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); },
  );
}
