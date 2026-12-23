// THEOS-IS simulation: canonical mock contracts and the chain adapter seam (FM-3).
// SIMULATED / PROTOTYPE: no real data, testnets only, on-chain only hashes.

export { DATA_LABEL } from "./label.js";
export { ALLOWED_CHAIN_IDS, isAllowedChainId } from "./networks.js";
export * from "./canonical.js";
export * from "./did.js";
export * from "./manifest.js";
export * from "./merkle.js";
export * from "./trace.js";
export * from "./anchoring.js";
export * from "./anchor-loop.js";
export * from "./adapter/types.js";
export { LOCAL_ANCHOR_OWNER, LocalAdapter } from "./adapter/local.js";
export { EvmAdapter, hashString, uuidFromInstanceId, type EvmAdapterOptions } from "./adapter/evm.js";
export {
  isLagError, isRetryableHttp, newEvmSession, rateLimiter, rpcChainId, rpcTransport, type EvmSession, type RateLimiter, type RpcTransportOptions,
} from "./adapter/transport.js";
export { chainKeyFromPrivateKey, newChainKey, type ChainKey } from "./adapter/keys.js";
export { DEVNET_L2_CHAIN_ID, devnetFunder } from "./adapter/devnet.js";
export { rpcGate, type RpcGate } from "./adapter/rpc-gate.js";
export {
  OP_SEPOLIA_CHAIN_ID, OP_SEPOLIA_FUND_PER_KEY, OP_SEPOLIA_MAX_PER_KEY, OP_SEPOLIA_MAX_PER_RUN, cappedFunder, opSepoliaFunder,
  type CappedFunder, type Funding,
} from "./adapter/op-sepolia.js";
export { ARBITRUM_SEPOLIA_CHAIN_ID, arbitrumSepoliaFunder } from "./adapter/arbitrum-sepolia.js";
export { FUJI_CHAIN_ID, fujiFunder } from "./adapter/fuji.js";
export { findPlain, latestBlock, plainHex, scanRun, type ChainScan, type ScannedEvent } from "./adapter/chain-scan.js";
export * from "./instance.js";
export * from "./agent.js";
export * from "./federation.js";
export * from "./export.js";
export * from "./milestone.js";
