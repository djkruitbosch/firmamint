// Testnet chain ids this simulation may name (mirrors scripts/check_networks.py): Anvil, Sepolia, OP Sepolia, the
// local OP Stack devnet's L1 and L2 (FM-5, kurtosis ids, private to the enclave), and the public testnets Arbitrum
// Sepolia 421614 and Avalanche Fuji 43113 (FM-49). EvmAdapter refuses any other. The workstream A benchmark clocks
// keep their own local-only lists and still refuse the public testnets.

export const ALLOWED_CHAIN_IDS: readonly number[] = [31337, 11155111, 11155420, 3151908, 2151908, 421614, 43113];

export function isAllowedChainId(chainId: number): boolean {
  return ALLOWED_CHAIN_IDS.includes(chainId);
}
