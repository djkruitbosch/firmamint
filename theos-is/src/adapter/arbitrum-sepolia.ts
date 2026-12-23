// FM-51: test ether for the milestone's fresh throwaway keys on Arbitrum Sepolia (chain 421614 only, an allowed
// testnet since FM-49). The same caps as OP Sepolia (0.002 per key, 0.01 per run, from the testnet-only deployer),
// so this chain gets no wider limit than DJ set for OP Sepolia. SIMULATED / PROTOTYPE, testnet ETH only, no value.
// The funder key comes in through an env var only, is held in memory and never printed (see op-sepolia.ts).

import { cappedFunder, OP_SEPOLIA_FUND_PER_KEY, OP_SEPOLIA_MAX_PER_KEY, OP_SEPOLIA_MAX_PER_RUN, type CappedFunder } from "./op-sepolia.js";

export const ARBITRUM_SEPOLIA_CHAIN_ID = 421614;

/** Same caps as OP Sepolia (FM-51): 0.001 per key sent, at most 0.002 per key and 0.01 per run. */
export const ARBITRUM_SEPOLIA_FUND_PER_KEY = OP_SEPOLIA_FUND_PER_KEY;
export const ARBITRUM_SEPOLIA_MAX_PER_KEY = OP_SEPOLIA_MAX_PER_KEY;
export const ARBITRUM_SEPOLIA_MAX_PER_RUN = OP_SEPOLIA_MAX_PER_RUN;

/** The Arbitrum Sepolia funder: chain 421614 only; refuses any other chain before anything is signed. */
export function arbitrumSepoliaFunder(rpcUrl: string, funderKey: string): Promise<CappedFunder> {
  return cappedFunder({
    rpcUrl, funderKey, chainId: ARBITRUM_SEPOLIA_CHAIN_ID, perKey: ARBITRUM_SEPOLIA_FUND_PER_KEY,
    maxPerKey: ARBITRUM_SEPOLIA_MAX_PER_KEY, maxPerRun: ARBITRUM_SEPOLIA_MAX_PER_RUN,
  });
}
