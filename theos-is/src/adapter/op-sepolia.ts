// FM-24: test ether for the milestone's fresh throwaway keys on OP Sepolia (chain 11155420 only), within DJ's limits
// (2026-11-25, via Noor D-20261125-26, "2 yes"): at most 0.002 OP Sepolia ETH per key and 0.01 per run, from the
// testnet deployer, OP Sepolia only. SIMULATED / PROTOTYPE, testnet ETH only, no value.
//
// The funder key (the testnet-only deployer) comes in through an env var in the deploy workflow's `testnet`
// environment, is held in memory only and never printed. Every send is checked BEFORE it is signed: the chain id must
// be the one the funder was made for, the amount must not exceed the per-key cap, and the run total must stay within
// the run cap. A key that already got its ether is not funded again. Each funding tx is recorded (public: address,
// tx hash, wei) so the results can link it.

import { createPublicClient, createWalletClient, http, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { isAllowedChainId } from "../networks.js";

export const OP_SEPOLIA_CHAIN_ID = 11155420;

/** DJ's caps (D-20261125-26). */
export const OP_SEPOLIA_MAX_PER_KEY = parseEther("0.002");
export const OP_SEPOLIA_MAX_PER_RUN = parseEther("0.01");

/**
 * What each fresh key gets: the milestone funds 8 distinct keys (owner + anchor for A, B and C, plus operator 2's
 * owner and anchor key at the restore), so 0.001 each = 0.008 per run, under the 0.01 cap. OP Sepolia txs cost far
 * less than 0.0001 each.
 */
export const OP_SEPOLIA_FUND_PER_KEY = parseEther("0.001");

export interface Funding {
  address: string;
  tx: string;
  wei: string;
}

export interface CappedFunder {
  /** Send `perKey` wei to `address` (once per address), after all checks; waits for a successful receipt. */
  fund(address: string): Promise<void>;
  /** Fundings sent so far, in order (public values only). */
  readonly fundings: readonly Funding[];
  /** Wei sent so far. */
  total(): bigint;
}

export interface CappedFunderOptions {
  rpcUrl: string;
  funderKey: string;
  /** The only chain this funder sends on; must be an allowed testnet id. */
  chainId: number;
  perKey: bigint;
  maxPerKey: bigint;
  maxPerRun: bigint;
}

/** A capped funder for `chainId` (tests use it on Anvil with small caps). Refuses before anything is signed. */
export async function cappedFunder(o: CappedFunderOptions): Promise<CappedFunder> {
  if (typeof o.funderKey !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.funderKey)) {
    throw new Error("funder: funder key is not 0x + 64 hex (value not shown)");
  }
  if (!isAllowedChainId(o.chainId)) throw new Error(`funder: chain ${o.chainId} is not an allowed testnet; refused`);
  if (o.perKey <= 0n || o.perKey > o.maxPerKey) throw new Error(`funder: ${o.perKey} wei per key is above the cap ${o.maxPerKey}; refused`);
  if (o.maxPerRun <= 0n) throw new Error("funder: run cap must be positive");
  const pub = createPublicClient({ transport: http(o.rpcUrl, { retryCount: 2 }), pollingInterval: 1_000 });
  const id = await pub.getChainId();
  if (id !== o.chainId) throw new Error(`funder: chain id ${id} is not ${o.chainId}; refused, nothing sent`);
  const account = privateKeyToAccount(o.funderKey as Hex);
  const chain = {
    id: o.chainId, name: `firmamint-testnet-${o.chainId}`, nativeCurrency: { name: "test ether", symbol: "tETH", decimals: 18 },
    rpcUrls: { default: { http: [o.rpcUrl] } },
  } as const;
  const wallet = createWalletClient({ account, chain, transport: http(o.rpcUrl, { retryCount: 2 }) });
  const fundings: Funding[] = [];
  const done = new Set<string>();
  let sent = 0n;
  let chainChecked = false;
  return {
    fundings,
    total: () => sent,
    async fund(address: string) {
      if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("funder: not an address");
      const key = address.toLowerCase();
      if (done.has(key)) return;
      if (sent + o.perKey > o.maxPerRun) {
        throw new Error(`funder: run cap ${o.maxPerRun} wei reached (${sent} sent, ${fundings.length} keys); refused, nothing sent`);
      }
      // The chain is checked again right before the first signature (and viem checks it on every send, `chain` set).
      if (!chainChecked) {
        const now = await pub.getChainId();
        if (now !== o.chainId) throw new Error(`funder: chain id ${now} is not ${o.chainId}; refused, nothing sent`);
        chainChecked = true;
      }
      done.add(key);
      sent += o.perKey;
      const hash = await wallet.sendTransaction({ to: address as Hex, value: o.perKey });
      fundings.push({ address, tx: hash, wei: o.perKey.toString() });
      const rc = await pub.waitForTransactionReceipt({ hash, timeout: 180_000 });
      if (rc.status !== "success") throw new Error(`funder: funding tx ${hash} failed`);
    },
  };
}

/** The OP Sepolia funder: chain 11155420 only, 0.001 per key, DJ's caps (0.002 per key, 0.01 per run). */
export function opSepoliaFunder(rpcUrl: string, funderKey: string): Promise<CappedFunder> {
  return cappedFunder({
    rpcUrl, funderKey, chainId: OP_SEPOLIA_CHAIN_ID, perKey: OP_SEPOLIA_FUND_PER_KEY,
    maxPerKey: OP_SEPOLIA_MAX_PER_KEY, maxPerRun: OP_SEPOLIA_MAX_PER_RUN,
  });
}
