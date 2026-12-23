// FM-52: test AVAX for the milestone's fresh throwaway keys on Avalanche Fuji (C-Chain 43113 only, an allowed testnet
// since FM-49). The same caps as OP Sepolia and Arbitrum Sepolia, in Fuji test AVAX (0.002 per key, 0.01 per run,
// from the testnet-only deployer), so this chain gets no wider limit than DJ set for OP Sepolia. SIMULATED /
// PROTOTYPE, testnet coin only, no value. The funder key comes in through an env var only, is held in memory and never
// printed (see op-sepolia.ts).

import { cappedFunder, OP_SEPOLIA_FUND_PER_KEY, OP_SEPOLIA_MAX_PER_KEY, OP_SEPOLIA_MAX_PER_RUN, type CappedFunder } from "./op-sepolia.js";

export const FUJI_CHAIN_ID = 43113;

/** Same caps as OP Sepolia (FM-52), in Fuji test AVAX: 0.001 per key sent, at most 0.002 per key and 0.01 per run. */
export const FUJI_FUND_PER_KEY = OP_SEPOLIA_FUND_PER_KEY;
export const FUJI_MAX_PER_KEY = OP_SEPOLIA_MAX_PER_KEY;
export const FUJI_MAX_PER_RUN = OP_SEPOLIA_MAX_PER_RUN;

/** The Fuji funder: chain 43113 only; refuses any other chain before anything is signed. */
export function fujiFunder(rpcUrl: string, funderKey: string): Promise<CappedFunder> {
  return cappedFunder({
    rpcUrl, funderKey, chainId: FUJI_CHAIN_ID, perKey: FUJI_FUND_PER_KEY, maxPerKey: FUJI_MAX_PER_KEY, maxPerRun: FUJI_MAX_PER_RUN,
  });
}
