// FM-41 part 3 (benchmark A3, docs/benchmark-a.md §8.1): prepare the LOCAL Arbitrum Nitro testnode for the bench run.
// SIMULATED / PROTOTYPE, devnet ETH only, the workstream A exception in CLAUDE.md (benchmarking only, local only).
//
//   FM_RPC=http://127.0.0.1:8547 FM_NITRO_FUNNEL_KEY=<testnode funnel> FM_BENCH_KEYS=<8 keys> npm run --silent nitro-prep
//
// The testnode prefunds only its own "funnel" account on the L2 (100,000 devnet ETH bridged by test-node.bash) and
// l2owner. So this moves devnet ETH from the funnel to the 8 bench senders (the testnode's own `user_fm-bench-<i>`
// accounts, as its `send-l2` would) and deploys the FM-4 contracts from the funnel, as the A1 runner gets them on the
// OP devnet. Nothing else: no faucet, no outside key, no L1 call. Only on chain 412346 behind a 127.0.0.1 RPC; the
// public Arbitrum chains are refused by name. Keys come from env vars only and are never printed. Last stdout line:
// {"registry","anchor","fundings":[{address,tx}]}.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createPublicClient, createWalletClient, defineChain, http, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ARB_LOCAL, ARB_REFUSED_CHAIN_IDS } from "./arbitrum-clocks.js";

/** Devnet ETH per bench sender: far above a run's worst case (the A1 devnet profile spends < 0.1 per key). */
export const NITRO_FUND_PER_KEY = parseEther("10");
/** Below this a sender is topped up to NITRO_FUND_PER_KEY; above it, left alone (a re-run sends nothing). */
export const NITRO_MIN_BALANCE = parseEther("1");

/** Refuses anything but the local testnode L2 behind 127.0.0.1. Throws with the reason. */
export function nitroPrepGuard(rpcUrl: string, chainId: number): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(rpcUrl)) throw new Error("nitro-prep: FM_RPC is not a 127.0.0.1 RPC; refused");
  if ((ARB_REFUSED_CHAIN_IDS as readonly number[]).includes(chainId)) throw new Error(`nitro-prep: chain ${chainId} is a public Arbitrum chain; refused`);
  if (chainId !== ARB_LOCAL.l2ChainId) throw new Error(`nitro-prep: chain ${chainId} is not the local testnode L2 ${ARB_LOCAL.l2ChainId}; refused`);
}

const need = (env: NodeJS.ProcessEnv, k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`nitro-prep: ${k} is not set`);
  return v;
};

export async function nitroPrep(env: NodeJS.ProcessEnv): Promise<{ registry: Hex; anchor: Hex; fundings: { address: Hex; tx: Hex }[] }> {
  const rpcUrl = need(env, "FM_RPC");
  if (!/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(rpcUrl)) throw new Error("nitro-prep: FM_RPC is not a 127.0.0.1 RPC; refused");
  const probe = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await probe.getChainId();
  nitroPrepGuard(rpcUrl, chainId);
  const chain = defineChain({
    id: chainId, name: "nitro-testnode-local", nativeCurrency: { name: "devnet ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  });
  const pub = createPublicClient({ chain, transport: http(rpcUrl) });
  const funnel = privateKeyToAccount(need(env, "FM_NITRO_FUNNEL_KEY") as Hex);
  const wallet = createWalletClient({ account: funnel, chain, transport: http(rpcUrl) });
  const senders = need(env, "FM_BENCH_KEYS").split(",").map((k) => privateKeyToAccount(k.trim() as Hex).address);
  if (senders.length !== 8) throw new Error("nitro-prep: FM_BENCH_KEYS needs 8 keys");

  const fundings: { address: Hex; tx: Hex }[] = [];
  for (const address of senders) {
    if ((await pub.getBalance({ address })) >= NITRO_MIN_BALANCE) continue;
    const tx = await wallet.sendTransaction({ to: address, value: NITRO_FUND_PER_KEY });
    const r = await pub.waitForTransactionReceipt({ hash: tx, timeout: 120_000 });
    if (r.status !== "success") throw new Error(`nitro-prep: funding ${address} reverted (${tx})`);
    fundings.push({ address, tx });
  }

  const out = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "..", "contracts", "out");
  const art = (n: string) => {
    const f = join(out, `${n}.sol`, `${n}.json`);
    if (!existsSync(f)) throw new Error(`nitro-prep: ${f} missing (run forge build in contracts/)`);
    const j = JSON.parse(readFileSync(f, "utf8")) as { abi: unknown[]; bytecode: { object: Hex } };
    return { abi: j.abi, bytecode: j.bytecode.object };
  };
  const deploy = async (n: string, args: unknown[]): Promise<Hex> => {
    const a = art(n);
    const hash = await wallet.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
    const r = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
    if (r.status !== "success" || !r.contractAddress) throw new Error(`nitro-prep: ${n} deploy failed (${hash})`);
    if ((await pub.getCode({ address: r.contractAddress })) === undefined) throw new Error(`nitro-prep: no code for ${n}`);
    return r.contractAddress;
  };
  const registry = await deploy("InstanceRegistry", []);
  const anchor = await deploy("AuditAnchor", [registry]);
  return { registry, anchor, fundings };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  nitroPrep(process.env).then(
    (r) => { console.log(JSON.stringify(r)); },
    (e: unknown) => { console.error(e instanceof Error ? e.message : String(e)); process.exit(1); },
  );
}
