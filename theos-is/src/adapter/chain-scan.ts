// FM-24: read back what a milestone run put on-chain (InstanceRegistry and AuditAnchor events in a block range) and
// scan it for plain test values (exit criterion E6: "scan every event and calldata the tests produce for the test
// data's plain values; none found"). Read-only: no key, no send. SIMULATED / PROTOTYPE, allowed testnets only.

import { bytesToHex, createPublicClient, decodeEventLog, stringToBytes, type Hex, type Log } from "viem";
import { auditAnchorAbi, instanceRegistryAbi } from "./abi.js";
import { isAllowedChainId } from "../networks.js";
import { rpcTransport, type RateLimiter } from "./transport.js";

export interface ScannedEvent {
  contract: "InstanceRegistry" | "AuditAnchor";
  name: string;
  tx: string;
  block: number;
}

export interface ChainScan {
  chain_id: number;
  from_block: number;
  to_block: number;
  events: ScannedEvent[];
  /** Event name -> count, e.g. { InstanceRegistered: 3 }. */
  counts: Record<string, number>;
  /** Distinct txs whose events were scanned (their calldata too). */
  txs: number;
  /** The plain values found in any event data, topic or calldata (E6: must be empty). Values, never keys. */
  plain_hits: string[];
}

/** Lower-case hex (no 0x) of a value's UTF-8 bytes. */
export function plainHex(value: string): string {
  return bytesToHex(stringToBytes(value)).slice(2).toLowerCase();
}

/** The plain values (from `plain`) whose UTF-8 bytes appear in any of `blobs` (hex strings). */
export function findPlain(blobs: readonly string[], plain: readonly string[]): string[] {
  const hay = blobs.map((b) => b.toLowerCase());
  return plain.filter((v) => v.length >= 4 && hay.some((h) => h.includes(plainHex(v))));
}

export interface ScanOptions {
  rpcUrl: string;
  registry: string;
  anchor: string;
  fromBlock: number;
  toBlock?: number;
  plain: readonly string[];
  /** Blocks per eth_getLogs call (public RPCs limit the range). */
  chunk?: number;
  /** FM-31 part 7: blocks per eth_getLogs call when the RPC refuses a `chunk` (a provider's range cap). Default 10. */
  window?: number;
  /** Cap on requests per second (FM-32: the public OP Sepolia RPC rate-limits); 429s are retried with backoff. */
  limiter?: RateLimiter | null;
}

/** Default `eth_getLogs` window when the RPC refuses a whole chunk (a provider's free-plan cap: 10 blocks). */
export const DEFAULT_SCAN_WINDOW = 10;

/** The latest block number at `rpcUrl` (an allowed testnet only): where a run's scan starts. */
export async function latestBlock(rpcUrl: string): Promise<number> {
  const pub = createPublicClient({ transport: rpcTransport(rpcUrl) });
  const chainId = await pub.getChainId();
  if (!isAllowedChainId(chainId)) throw new Error(`scan: chain ${chainId} is not an allowed testnet; refused`);
  return Number(await pub.getBlockNumber());
}

/** Read the run's events from both contracts and scan events and calldata for plain values. */
export async function scanRun(o: ScanOptions): Promise<ChainScan> {
  const pub = createPublicClient({ transport: rpcTransport(o.rpcUrl, { limiter: o.limiter }) });
  const chainId = await pub.getChainId();
  if (!isAllowedChainId(chainId)) throw new Error(`scan: chain ${chainId} is not an allowed testnet; refused`);
  const to = o.toBlock ?? Number(await pub.getBlockNumber());
  const chunk = o.chunk ?? 1_000;
  const window = o.window ?? DEFAULT_SCAN_WINDOW;
  if (!Number.isInteger(chunk) || chunk < 1) throw new Error(`scan: chunk ${chunk} is not a positive integer`);
  if (!Number.isInteger(window) || window < 1) throw new Error(`scan: window ${window} is not a positive integer`);
  // FM-31 part 7: one address per query (run 46245607842: the provider answered -32600 "JSON is not a valid request
  // object" to the old two-address query; the adapters' single-address reads passed in the same run). A refused chunk
  // is read again in windows of `window` blocks; a window that fails throws, so the scan is never cut short.
  const query = (address: string, a: number, b: number) =>
    pub.getLogs({ address: address as Hex, fromBlock: BigInt(a), toBlock: BigInt(b) });
  const logs: Log[] = [];
  for (const address of [o.registry, o.anchor]) {
    for (let b = o.fromBlock; b <= to; b += chunk) {
      const end = Math.min(b + chunk - 1, to);
      let got: Log[] | null;
      try {
        got = await query(address, b, end);
      } catch {
        got = null; // refused: windowed below (fail-closed there)
      }
      if (got === null) {
        got = [];
        for (let w = b; w <= end; w += window) got.push(...await query(address, w, Math.min(w + window - 1, end)));
      }
      logs.push(...got);
    }
  }
  logs.sort((x, y) => Number((x.blockNumber ?? 0n) - (y.blockNumber ?? 0n)) || (x.logIndex ?? 0) - (y.logIndex ?? 0));
  const events: ScannedEvent[] = [];
  const blobs: string[] = [];
  const txs = new Set<string>();
  for (const l of logs) {
    const isRegistry = l.address.toLowerCase() === o.registry.toLowerCase();
    let name = "unknown";
    try {
      name = decodeEventLog({ abi: isRegistry ? instanceRegistryAbi : auditAnchorAbi, data: l.data, topics: l.topics }).eventName ?? "unknown";
    } catch { /* an event this ABI doesn't know: counted as "unknown" */ }
    events.push({ contract: isRegistry ? "InstanceRegistry" : "AuditAnchor", name, tx: l.transactionHash!, block: Number(l.blockNumber) });
    blobs.push(l.data, ...l.topics.filter((t): t is Hex => t !== null));
    txs.add(l.transactionHash!);
  }
  for (const hash of txs) {
    const tx = await pub.getTransaction({ hash: hash as Hex });
    blobs.push(tx.input);
  }
  const counts: Record<string, number> = {};
  for (const e of events) counts[e.name] = (counts[e.name] ?? 0) + 1;
  return {
    chain_id: chainId, from_block: o.fromBlock, to_block: to, events, counts, txs: txs.size,
    plain_hits: findPlain(blobs, o.plain),
  };
}
