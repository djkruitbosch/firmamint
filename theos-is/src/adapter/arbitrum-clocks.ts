// Benchmark A's one Arbitrum Nitro module (FM-41 part 2, docs/benchmark-a.md §8.2): clocks C3 "batch posted on L1" and
// C4 "L1 finalized for that batch" on a LOCAL nitro-testnode only (L2 412346, L1 1337; the workstream A exception in
// CLAUDE.md, benchmarking only). C1/C2 and the signing stay in op-clocks.ts (plain EVM RPC, one observation path for
// every chain). SIMULATED / PROTOTYPE: reads only, no key is used here, no RPC URL is ever written to a result.
//
// C3: NodeInterface.findBatchContainingBlock(l2Block) on the L2 RPC answers once our node has read the batch from L1;
// then the L1 `SequencerBatchDelivered(batchSequenceNumber = batch)` log gives the L1 block and tx. The clock is the
// first poll that sees that log. C4: the L1 `finalized` head at or above that L1 block.

import { createPublicClient, custom, encodeEventTopics, http, numberToHex, type Hex, type PublicClient, type Transport } from "viem";

/** The nitro-testnode's local chain ids (FM-40, `BENCHMARK_LOCAL_CHAIN_IDS`). Anything else is refused. */
export const ARB_LOCAL = { l2ChainId: 412346, l1ChainId: 1337 } as const;
/** Public Arbitrum chains, refused by name as well (Sepolia 421614, One 42161, Nova 42170). */
export const ARB_REFUSED_CHAIN_IDS = [421614, 42161, 42170] as const;

/** NodeInterface virtual contract (nitro-contracts `src/node-interface/NodeInterface.sol`, address 0x…C8). */
export const NODE_INTERFACE: Hex = "0x00000000000000000000000000000000000000C8";

const nodeInterfaceAbi = [
  { type: "function", name: "findBatchContainingBlock", stateMutability: "view", inputs: [{ name: "blockNum", type: "uint64" }], outputs: [{ name: "batch", type: "uint64" }] },
  { type: "function", name: "getL1Confirmations", stateMutability: "view", inputs: [{ name: "blockHash", type: "bytes32" }], outputs: [{ name: "confirmations", type: "uint64" }] },
] as const;

/** `ISequencerInbox.SequencerBatchDelivered` at nitro-contracts v3.2.0 (`2695e7b`, src/bridge/ISequencerInbox.sol L28). */
export const sequencerBatchDeliveredEvent = {
  type: "event", name: "SequencerBatchDelivered",
  inputs: [
    { name: "batchSequenceNumber", type: "uint256", indexed: true },
    { name: "beforeAcc", type: "bytes32", indexed: true },
    { name: "afterAcc", type: "bytes32", indexed: true },
    { name: "delayedAcc", type: "bytes32", indexed: false },
    { name: "afterDelayedMessagesRead", type: "uint256", indexed: false },
    {
      name: "timeBounds", type: "tuple", indexed: false,
      components: [
        { name: "minTimestamp", type: "uint64" }, { name: "maxTimestamp", type: "uint64" },
        { name: "minBlockNumber", type: "uint64" }, { name: "maxBlockNumber", type: "uint64" },
      ],
    },
    { name: "dataLocation", type: "uint8", indexed: false },
  ],
} as const;

/** topic0 of SequencerBatchDelivered(uint256,bytes32,bytes32,bytes32,uint256,(uint64,uint64,uint64,uint64),uint8). */
export const SEQUENCER_BATCH_DELIVERED_TOPIC: Hex = encodeEventTopics({ abi: [sequencerBatchDeliveredEvent], eventName: "SequencerBatchDelivered" })[0] as Hex;

const sequencerInboxAbi = [
  { type: "function", name: "batchCount", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "rollup", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  {
    type: "function", name: "maxTimeVariation", stateMutability: "view", inputs: [],
    outputs: [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
  },
] as const;
const rollupAbi = [{ type: "function", name: "confirmPeriodBlocks", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] }] as const;

export interface BatchDelivery { batch: number; l1Block: number; l1Tx: Hex }

/** A JSON-RPC endpoint: a URL (CI, through the RPC gate) or a request function (tests' fake chains). */
export type Endpoint = string | ((args: { method: string; params?: unknown }) => Promise<unknown>);

const clientOf = (e: Endpoint, calls?: { n: number }): PublicClient => {
  const transport: Transport = typeof e === "string"
    ? http(e, { retryCount: 0, timeout: 10_000, onFetchRequest: () => { if (calls) calls.n++; } })
    : custom({ request: async (a: { method: string; params?: unknown }) => { if (calls) calls.n++; return e(a); } }, { retryCount: 0 });
  return createPublicClient({ transport }) as PublicClient;
};

export class ArbClocks {
  private readonly batchOfBlock = new Map<number, number>();
  private readonly deliveries = new Map<number, BatchDelivery>();

  private constructor(
    private readonly l2: PublicClient,
    private readonly l1: PublicClient,
    readonly sequencerInbox: Hex,
    /** L1 block the log search starts at (the run's start; batches before it are not ours). */
    readonly l1FromBlock: number,
    readonly calls: { n: number },
  ) {}

  /**
   * Both chain ids are checked before anything else: L2 412346 and L1 1337 only (§8.1). The SequencerInbox address
   * comes from the testnode's own deployment output (the CI script reads it); it must answer `batchCount()` on L1.
   */
  static async connect(o: { l2: Endpoint; l1: Endpoint; sequencerInbox: string; calls?: { n: number } }): Promise<ArbClocks> {
    const calls = o.calls ?? { n: 0 };
    const l2 = clientOf(o.l2, calls);
    const l1 = clientOf(o.l1, calls);
    const l2Id = await l2.getChainId();
    const l1Id = await l1.getChainId();
    if ((ARB_REFUSED_CHAIN_IDS as readonly number[]).includes(l2Id) || (ARB_REFUSED_CHAIN_IDS as readonly number[]).includes(l1Id)) {
      throw new Error(`arb-clocks: public Arbitrum chain id ${l2Id}/${l1Id} refused (local testnode only)`);
    }
    if (l2Id !== ARB_LOCAL.l2ChainId) throw new Error(`arb-clocks: L2 chain id ${l2Id} is not the local testnode's ${ARB_LOCAL.l2ChainId}; refused`);
    if (l1Id !== ARB_LOCAL.l1ChainId) throw new Error(`arb-clocks: L1 chain id ${l1Id} is not the local testnode's ${ARB_LOCAL.l1ChainId}; refused`);
    if (!/^0x[0-9a-fA-F]{40}$/.test(o.sequencerInbox)) throw new Error("arb-clocks: FM_ARB_SEQUENCER_INBOX is not an address");
    const inbox = o.sequencerInbox as Hex;
    try {
      await l1.readContract({ address: inbox, abi: sequencerInboxAbi, functionName: "batchCount" });
    } catch {
      throw new Error(`arb-clocks: ${inbox} does not answer SequencerInbox.batchCount() on the L1; refused`);
    }
    const from = Number(await l1.getBlockNumber());
    return new ArbClocks(l2, l1, inbox, from, calls);
  }

  /**
   * The batch holding an L2 block, or null while our node has not read it from L1 (NodeInterface reverts then).
   * A found batch is cached: a batch number for a block never changes unless L1 reorgs (then C3's log check catches it).
   */
  async batchOf(l2Block: number): Promise<number | null> {
    const hit = this.batchOfBlock.get(l2Block);
    if (hit !== undefined) return hit;
    try {
      const b = (await this.l2.readContract({
        address: NODE_INTERFACE, abi: nodeInterfaceAbi, functionName: "findBatchContainingBlock", args: [BigInt(l2Block)],
      })) as bigint;
      const n = Number(b);
      this.batchOfBlock.set(l2Block, n);
      return n;
    } catch {
      return null;
    }
  }

  /** The L1 `SequencerBatchDelivered` log of a batch (from the run's first L1 block), or null if not (yet) seen. */
  async delivery(batch: number): Promise<BatchDelivery | null> {
    const hit = this.deliveries.get(batch);
    if (hit) return hit;
    type RawLog = { blockNumber: Hex | null; transactionHash: Hex | null; removed?: boolean };
    let logs: RawLog[];
    try {
      logs = (await this.l1.request({
        method: "eth_getLogs",
        params: [{
          address: this.sequencerInbox, fromBlock: numberToHex(this.l1FromBlock), toBlock: "latest",
          topics: [SEQUENCER_BATCH_DELIVERED_TOPIC, numberToHex(batch, { size: 32 })],
        }],
      } as never)) as RawLog[];
    } catch {
      return null;
    }
    if (!Array.isArray(logs)) return null;
    const live = logs.filter((l) => !l.removed && l.blockNumber !== null && l.transactionHash !== null);
    if (live.length === 0) return null;
    if (live.length > 1) throw new Error(`arb-clocks: batch ${batch} delivered ${live.length} times on L1`);
    const d: BatchDelivery = { batch, l1Block: Number(BigInt(live[0]!.blockNumber!)), l1Tx: live[0]!.transactionHash! };
    this.deliveries.set(batch, d);
    return d;
  }

  /** Forget a cached delivery (an L1 reorg moved or removed it); the next `delivery()` reads L1 again. */
  forget(batch: number): void {
    this.deliveries.delete(batch);
  }

  /** The L1 `finalized` head, or null (no finality on this L1, or no answer). */
  async l1Finalized(): Promise<number | null> {
    try {
      const b = await this.l1.getBlock({ blockTag: "finalized" });
      return b ? Number(b.number) : null;
    } catch {
      return null;
    }
  }

  /** SequencerInbox.batchCount() on L1 (F3: no new batch during the outage), or null. */
  async batchCount(): Promise<number | null> {
    try {
      return Number(await this.l1.readContract({ address: this.sequencerInbox, abi: sequencerInboxAbi, functionName: "batchCount" }));
    } catch {
      return null;
    }
  }

  /**
   * The parameters §8.2 / §8.3 name (printed, never waited for): `confirmPeriodBlocks` of the Rollup and the
   * delayed-inbox window `maxTimeVariation`, read on L1 at a recorded block. A getter that does not answer is "not read".
   */
  async params(): Promise<Record<string, string>> {
    const at = await this.l1.getBlockNumber().catch(() => null);
    const where = at === null ? "" : ` (read on L1 at block ${at})`;
    let rollup: Hex | null = null;
    try { rollup = (await this.l1.readContract({ address: this.sequencerInbox, abi: sequencerInboxAbi, functionName: "rollup" })) as Hex; } catch { /* not read */ }
    let confirm = "not read";
    if (rollup) {
      try { confirm = `${await this.l1.readContract({ address: rollup, abi: rollupAbi, functionName: "confirmPeriodBlocks" })} L1 blocks, Rollup ${rollup}${where}`; } catch { /* not read */ }
    }
    let window = "not read";
    try {
      const v = (await this.l1.readContract({ address: this.sequencerInbox, abi: sequencerInboxAbi, functionName: "maxTimeVariation" })) as readonly bigint[];
      window = `delayBlocks ${v[0]}, futureBlocks ${v[1]}, delaySeconds ${v[2]}, futureSeconds ${v[3]}${where}`;
    } catch { /* not read */ }
    return {
      "full settlement: confirmPeriodBlocks (named, never waited for)": confirm,
      "delayed inbox: SequencerInbox.maxTimeVariation()": window,
      "SequencerInbox": this.sequencerInbox,
    };
  }
}

/** One op as the settlement loop sees it (a subset of the runner's Live). */
export interface ArbOp {
  accepted: boolean; done: boolean; block: number | null; tSubmitMono: number;
  row: { status?: unknown; safe_ms?: unknown; finalized_ms?: unknown; batch?: unknown; l1_batch_block?: unknown; l1_batch_tx?: unknown; reorged?: unknown };
}

/**
 * One C3 poll (every 1 s in the runner): for each open op with a known L2 block and no C3 yet, find its batch and the
 * batch's L1 log; the first poll that sees the log sets C3 (`safe_ms`) and records batch / l1_batch_block / l1_batch_tx.
 * Returns the highest L2 block now known to be in a delivered batch (the "posted head", for the F3 samples), or -1.
 */
export async function arbC3Tick(clocks: ArbClocks, ops: readonly ArbOp[], now: () => number, headL2: number | null, postedHead: number): Promise<number> {
  let posted = postedHead;
  const open = ops.filter((l) => !l.done && l.accepted && l.block !== null && l.row.status !== "timeout" && l.row.safe_ms === undefined);
  // Batches are posted in L2 block order: one query per distinct block, lowest first, and the first block whose batch
  // (or its L1 log) is not there yet ends the poll; higher blocks can't be posted before it.
  const blocks = [...new Set(open.map((l) => l.block!))].sort((a, b) => a - b);
  for (const blk of blocks) {
    const batch = await clocks.batchOf(blk);
    if (batch === null) break;
    const d = await clocks.delivery(batch);
    if (!d) break;
    const t = now();
    for (const l of open) {
      if (l.block !== blk) continue;
      l.row.safe_ms = Math.round(t - l.tSubmitMono);
      l.row.batch = d.batch;
      l.row.l1_batch_block = d.l1Block;
      l.row.l1_batch_tx = d.l1Tx;
    }
    if (blk > posted) posted = blk;
  }
  // The posted head also follows the L2 head when that block's batch is on L1 (so F3's samples move without ops).
  if (headL2 !== null && headL2 > posted) {
    const b = await clocks.batchOf(headL2);
    if (b !== null && (await clocks.delivery(b))) posted = headL2;
  }
  return posted;
}

/**
 * One C4 poll (every 2 s): the L1 `finalized` head; every op with C3 whose L1 batch block is at or below it gets C4.
 * Returns the finalized L1 number or null (C4 then stays open; §8.2: never made up).
 */
export async function arbC4Tick(clocks: ArbClocks, ops: readonly ArbOp[], now: () => number): Promise<number | null> {
  const fin = await clocks.l1Finalized();
  if (fin === null) return null;
  for (const l of ops) {
    if (l.done || l.row.status === "timeout" || l.row.safe_ms === undefined || l.row.finalized_ms !== undefined) continue;
    if (Number(l.row.l1_batch_block) <= fin) l.row.finalized_ms = Math.round(now() - l.tSubmitMono);
  }
  return fin;
}

/** §8.6: printed with every A3 result. */
export const LIMITS_ARBITRUM_LOCAL = [
  "The testnode is ours: one sequencer, one batch poster, one validator, block times and the batch poster's max-delay (30 s) as the pinned nitro-testnode sets them, a CI runner as hardware, all roles held by us. It proves code and mechanism, not decentralisation or production performance.",
  "C2 is observed by polling the RPC (250 ms), not from the sequencer feed: the feed would show the soft confirmation earlier.",
  "C3 is \"batch in an L1 block in L1's view\", through NodeInterface.findBatchContainingBlock and the L1 SequencerBatchDelivered log, polled at 1 s plus two RPC round trips. C4 is that L1 block at or below the local L1's finalized head (Prysm), polled at 2 s. Neither is called \"safe\" for Arbitrum.",
  "Full settlement (assertion confirmation) is named, never measured; the testnode's confirmPeriodBlocks is not Arbitrum One's.",
  "Fees are testnet fees on a local chain: they show the fee structure, not a price.",
  "All RPC traffic goes through the local RPC gate (needed for F2), which adds a local hop to every clock.",
  "p99 with n < 1,000 is close to the max (with n = 100 it is the second-largest value).",
  "F1b reports the force-inclusion timing, not a force-inclusion call; F4 and F6-F9 are not run; F5 does not apply (docs/benchmark-a.md §8.3).",
  "No comparison with the OP numbers and no numeric winner in A3: one run, one setup (docs/benchmark-a.md §7, §8.5).",
];
