// Testnet chain ids this simulation may name (mirrors scripts/check_networks.py): Anvil, Sepolia, OP Sepolia, and
// the local OP Stack devnet's L1 and L2 (FM-5, kurtosis ids, private to the enclave). EvmAdapter refuses any other.

export const ALLOWED_CHAIN_IDS: readonly number[] = [31337, 11155111, 11155420, 3151908, 2151908];

export function isAllowedChainId(chainId: number): boolean {
  return ALLOWED_CHAIN_IDS.includes(chainId);
}
