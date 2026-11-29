// Test ether for fresh throwaway keys on the local OP Stack devnet's L2 (chain 2151908 only), for the milestone run
// (FM-23). SIMULATED / PROTOTYPE: the funder is one of the devnet's prefunded dev accounts, derived from Foundry's
// public test words; it holds devnet ETH only, inside the CI runner's private enclave, never anything of value. The
// key comes in through an env var (FM_FUNDER_KEY), is held in memory only and never printed. Any other chain id is
// refused, so this can never send from a key on OP Sepolia, Sepolia or a mainnet. OP Sepolia funding is FM-24's job
// (it waits for DJ's answer in that ticket).

import { createPublicClient, createWalletClient, http, parseEther, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";

/** The local OP devnet's L2 chain id (devnet/env.sh, FM-5). */
export const DEVNET_L2_CHAIN_ID = 2151908;

/** Devnet ETH each fresh key gets: plenty for the milestone's few dozen txs at devnet gas prices. */
export const DEVNET_FUND_AMOUNT = parseEther("1");

/**
 * A function that sends `address` 1 devnet ETH from `funderKey` on the local OP devnet's L2 at `rpcUrl` and waits for
 * the receipt, after checking the chain id is 2151908. Refuses any other chain before anything is signed.
 */
export async function devnetFunder(rpcUrl: string, funderKey: string): Promise<(address: string) => Promise<void>> {
  if (typeof funderKey !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(funderKey)) {
    throw new Error("devnetFunder: funder key is not 0x + 64 hex (value not shown)");
  }
  const pub = createPublicClient({ transport: http(rpcUrl, { retryCount: 0 }), pollingInterval: 200 });
  const id = await pub.getChainId();
  if (id !== DEVNET_L2_CHAIN_ID) {
    throw new Error(`devnetFunder: chain id ${id} is not the local OP devnet L2 (${DEVNET_L2_CHAIN_ID}); refused`);
  }
  const account = privateKeyToAccount(funderKey as Hex);
  const chain = {
    id, name: "firmamint-op-devnet", nativeCurrency: { name: "devnet ether", symbol: "dETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  } as const;
  const wallet = createWalletClient({ account, chain, transport: http(rpcUrl) });
  return async (address: string) => {
    const hash = await wallet.sendTransaction({ to: address as Hex, value: DEVNET_FUND_AMOUNT });
    const rc = await pub.waitForTransactionReceipt({ hash });
    if (rc.status !== "success") throw new Error(`devnetFunder: funding tx ${hash} failed`);
  };
}
