// Chain keys for an instance's owner and anchor key (FM-16). SIMULATED / PROTOTYPE: fresh secp256k1 keys for
// testnets only (Anvil, the local OP devnet, OP Sepolia), generated in memory and never written to a file, printed
// or logged. The address is the Caller / KeyRef both adapters take (LocalAdapter accepts any non-empty string).
// Lives under src/adapter/ because it uses viem (chain libraries only here; test/index.test.ts checks it).

import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import type { Caller } from "./types.js";

export interface ChainKey {
  /** The account address: what the chain sees as caller or key. */
  readonly address: Caller;
  /** 0x + 64 hex. Secret: pass it only to an adapter (EvmAdapterOptions.privateKeys); never print or store it. */
  readonly privateKey: `0x${string}`;
}

/** A fresh, throwaway chain key (in memory only). */
export function newChainKey(): ChainKey {
  return chainKeyFromPrivateKey(generatePrivateKey());
}

/**
 * A chain key from its private key (FM-21: the SIMULATED test keys in an export bundle). Refuses a malformed key
 * without showing it.
 */
export function chainKeyFromPrivateKey(privateKey: `0x${string}`): ChainKey {
  if (typeof privateKey !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(privateKey)) {
    throw new Error("chain key: not 0x + 64 hex (value not shown)");
  }
  const key = { address: privateKeyToAccount(privateKey).address, privateKey };
  // Keep the secret out of JSON.stringify / console.log of the key object.
  Object.defineProperty(key, "privateKey", { enumerable: false });
  return Object.freeze(key);
}
