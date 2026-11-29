// Test ether for fresh throwaway keys on a local Anvil (chain 31337 only), for the milestone run (FM-22).
// SIMULATED / PROTOTYPE: `anvil_setBalance` is a local test-node method; it moves no value and exists only on Anvil.
// Any other chain id is refused, so this can never fund a key on a public testnet or a mainnet. Funding fresh keys
// on the local OP devnet or OP Sepolia is FM-23 / FM-24's job (FM-24 waits for DJ's answer), not this helper's.

import { createTestClient, http, parseEther, publicActions, type Hex } from "viem";

export const ANVIL_CHAIN_ID = 31337;

/** A function that gives `address` 10 test ether on the local Anvil at `rpcUrl`, after checking it is 31337. */
export async function anvilFunder(rpcUrl: string): Promise<(address: string) => Promise<void>> {
  const test = createTestClient({ mode: "anvil", transport: http(rpcUrl, { retryCount: 0 }) }).extend(publicActions);
  const id = await test.getChainId();
  if (id !== ANVIL_CHAIN_ID) throw new Error(`anvilFunder: chain id ${id} is not a local Anvil (31337); refused`);
  return async (address: string) => {
    await test.setBalance({ address: address as Hex, value: parseEther("10") });
  };
}
