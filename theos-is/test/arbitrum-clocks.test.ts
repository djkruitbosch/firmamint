// Benchmark A3 (FM-41 part 2): the Arbitrum clock module against a fake local nitro-testnode (an in-memory JSON-RPC
// for L2 412346 and L1 1337). SIMULATED / PROTOTYPE: no chain, no key, no network; the addresses and hashes are made up.

import { decodeFunctionData, encodeAbiParameters, keccak256, numberToHex, toBytes, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  ARB_LOCAL, ArbClocks, LIMITS_ARBITRUM_LOCAL, NODE_INTERFACE, SEQUENCER_BATCH_DELIVERED_TOPIC, arbC3Tick, arbC4Tick, type ArbOp,
} from "../src/adapter/arbitrum-clocks.js";
import { BENCH_CHAIN_IDS } from "../src/adapter/op-clocks.js";
import { PROFILES } from "../src/bench/workload.js";
import { CSV_COLUMNS, buildSummary, limitsFor, summaryHeading, summaryMarkdown, type SummaryHeader } from "../src/bench/stats.js";

const INBOX: Hex = "0x1111111111111111111111111111111111111111";
const ROLLUP: Hex = "0x2222222222222222222222222222222222222222";
const sel = (sig: string) => keccak256(toBytes(sig)).slice(0, 10);

/** A fake testnode: `batchOf` maps L2 blocks to batches (absent = not yet read from L1), `delivered` batch → L1 block. */
function fakeNode(o: { l2Id?: number; l1Id?: number; inboxAnswers?: boolean } = {}) {
  const st = {
    batchOf: new Map<number, number>(), delivered: new Map<number, number>(), finalized: null as number | null, l1Head: 100,
    logQueries: 0, calls: 0,
  };
  const u = (v: bigint | number) => encodeAbiParameters([{ type: "uint256" }], [BigInt(v)]);
  const l2 = async ({ method, params }: { method: string; params?: unknown }) => {
    st.calls++;
    if (method === "eth_chainId") return numberToHex(o.l2Id ?? ARB_LOCAL.l2ChainId);
    if (method === "eth_call") {
      const [{ to, data }] = params as [{ to: Hex; data: Hex }];
      expect(to.toLowerCase()).toBe(NODE_INTERFACE.toLowerCase());
      expect(data.slice(0, 10)).toBe(sel("findBatchContainingBlock(uint64)"));
      const block = Number(BigInt(`0x${data.slice(10)}`));
      const b = st.batchOf.get(block);
      if (b === undefined) throw Object.assign(new Error("execution reverted: requested block is after latest on-chain block published in batch"), { code: 3 });
      return u(b);
    }
    throw new Error(`fake l2: ${method}`);
  };
  const l1 = async ({ method, params }: { method: string; params?: unknown }) => {
    st.calls++;
    if (method === "eth_chainId") return numberToHex(o.l1Id ?? ARB_LOCAL.l1ChainId);
    if (method === "eth_blockNumber") return numberToHex(st.l1Head);
    if (method === "eth_getBlockByNumber") {
      const [tag] = params as [string];
      if (tag !== "finalized") throw new Error("fake l1: only finalized");
      if (st.finalized === null) return null;
      return { number: numberToHex(st.finalized), hash: `0x${"ab".repeat(32)}`, timestamp: "0x1", transactions: [] };
    }
    if (method === "eth_call") {
      const [{ to, data }] = params as [{ to: Hex; data: Hex }];
      if (to.toLowerCase() === INBOX && o.inboxAnswers !== false) {
        if (data === sel("batchCount()")) return u(st.delivered.size);
        if (data === sel("rollup()")) return encodeAbiParameters([{ type: "address" }], [ROLLUP]);
        if (data === sel("maxTimeVariation()")) return encodeAbiParameters([{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }], [5760n, 48n, 86400n, 3600n]);
      }
      if (to.toLowerCase() === ROLLUP && data === sel("confirmPeriodBlocks()")) return u(1);
      throw Object.assign(new Error("execution reverted"), { code: 3 });
    }
    if (method === "eth_getLogs") {
      st.logQueries++;
      const [f] = params as [{ address: Hex; topics: Hex[]; fromBlock: Hex }];
      expect(f.address).toBe(INBOX);
      expect(f.topics[0]).toBe(SEQUENCER_BATCH_DELIVERED_TOPIC);
      const batch = Number(BigInt(f.topics[1]!));
      const at = st.delivered.get(batch);
      if (at === undefined) return [];
      return [{ blockNumber: numberToHex(at), transactionHash: keccak256(toBytes(`SIMULATED batch ${batch}`)), removed: false }];
    }
    throw new Error(`fake l1: ${method}`);
  };
  return { st, l2, l1 };
}

const op = (block: number | null, tSubmitMono = 0): ArbOp => ({ accepted: true, done: false, block, tSubmitMono, row: { status: "pending" } });

describe("Arbitrum clocks (A3, docs/benchmark-a.md §8.2)", () => {
  it("topic0 is SequencerBatchDelivered's signature at nitro-contracts v3.2.0", () => {
    expect(SEQUENCER_BATCH_DELIVERED_TOPIC).toBe(keccak256(toBytes(
      "SequencerBatchDelivered(uint256,bytes32,bytes32,bytes32,uint256,(uint64,uint64,uint64,uint64),uint8)")));
  });

  it("refuses any chain but the local testnode (L2 412346, L1 1337), public Arbitrum ids by name", async () => {
    for (const [l2Id, l1Id, re] of [[421614, 11155111, /public Arbitrum/], [42161, 1, /public Arbitrum/], [42170, 1, /public Arbitrum/],
      [412346, 11155111, /L1 chain id 11155111/], [2151908, 1337, /L2 chain id 2151908/]] as const) {
      const n = fakeNode({ l2Id, l1Id });
      await expect(ArbClocks.connect({ l2: n.l2, l1: n.l1, sequencerInbox: INBOX })).rejects.toThrow(re);
    }
    const bad = fakeNode({ inboxAnswers: false });
    await expect(ArbClocks.connect({ l2: bad.l2, l1: bad.l1, sequencerInbox: INBOX })).rejects.toThrow(/batchCount/);
    const ok = fakeNode();
    await expect(ArbClocks.connect({ l2: ok.l2, l1: ok.l1, sequencerInbox: "0x12" })).rejects.toThrow(/not an address/);
  });

  it("C3 waits for NodeInterface and the L1 log; records batch, L1 block and tx; C4 waits for L1 finalized", async () => {
    const n = fakeNode();
    const clocks = await ArbClocks.connect({ l2: n.l2, l1: n.l1, sequencerInbox: INBOX });
    const ops = [op(10, 0), op(11, 0), op(null, 0)];
    let t = 1_000;
    const now = () => t;
    // Not posted yet: NodeInterface reverts, nothing set.
    expect(await arbC3Tick(clocks, ops, now, 11, -1)).toBe(-1);
    expect(ops[0]!.row.safe_ms).toBeUndefined();
    // Our node has read batch 3 for block 10, but its L1 log isn't there yet (L1 view lags): still nothing.
    n.st.batchOf.set(10, 3);
    expect(await arbC3Tick(clocks, ops, now, 11, -1)).toBe(-1);
    expect(ops[0]!.row.safe_ms).toBeUndefined();
    // The log appears: C3 for block 10 only.
    n.st.delivered.set(3, 120);
    t = 2_500;
    expect(await arbC3Tick(clocks, ops, now, 11, -1)).toBe(10);
    expect(ops[0]!.row).toMatchObject({ safe_ms: 2_500, batch: 3, l1_batch_block: 120 });
    expect(String(ops[0]!.row.l1_batch_tx)).toMatch(/^0x[0-9a-f]{64}$/);
    expect(ops[1]!.row.safe_ms).toBeUndefined();
    // A later poll keeps the first observation (no re-query for block 10's batch: cached).
    const q = n.st.logQueries;
    t = 9_000;
    n.st.batchOf.set(11, 4);
    n.st.delivered.set(4, 125);
    expect(await arbC3Tick(clocks, ops, now, 11, 10)).toBe(11);
    expect(ops[0]!.row.safe_ms).toBe(2_500);
    expect(ops[1]!.row).toMatchObject({ safe_ms: 9_000, batch: 4, l1_batch_block: 125 });
    expect(n.st.logQueries).toBe(q + 1);
    // C4: no finalized head yet → null, nothing set (never made up).
    expect(await arbC4Tick(clocks, ops, now)).toBeNull();
    expect(ops[0]!.row.finalized_ms).toBeUndefined();
    n.st.finalized = 122;
    t = 20_000;
    expect(await arbC4Tick(clocks, ops, now)).toBe(122);
    expect(ops[0]!.row.finalized_ms).toBe(20_000);
    expect(ops[1]!.row.finalized_ms).toBeUndefined();
    n.st.finalized = 125;
    t = 30_000;
    await arbC4Tick(clocks, ops, now);
    expect(ops[1]!.row.finalized_ms).toBe(30_000);
    expect(ops[2]!.row.safe_ms).toBeUndefined();
  });

  it("the posted head follows the L2 head only when its batch is on L1 (F3 samples stall while the poster is down)", async () => {
    const n = fakeNode();
    const clocks = await ArbClocks.connect({ l2: n.l2, l1: n.l1, sequencerInbox: INBOX });
    n.st.batchOf.set(50, 7);
    n.st.delivered.set(7, 140);
    expect(await arbC3Tick(clocks, [], () => 0, 50, -1)).toBe(50);
    // Poster down: blocks 51..60 exist but no batch is read from L1.
    expect(await arbC3Tick(clocks, [], () => 0, 60, 50)).toBe(50);
    n.st.batchOf.set(60, 8);
    expect(await arbC3Tick(clocks, [], () => 0, 60, 50)).toBe(50); // batch known to the node, log not yet seen
    n.st.delivered.set(8, 150);
    expect(await arbC3Tick(clocks, [], () => 0, 60, 50)).toBe(60);
  });

  it("timed-out, done and not-yet-included ops are left alone; a batch delivered twice is an error", async () => {
    const n = fakeNode();
    const clocks = await ArbClocks.connect({ l2: n.l2, l1: n.l1, sequencerInbox: INBOX });
    n.st.batchOf.set(5, 1);
    n.st.delivered.set(1, 110);
    const timedOut: ArbOp = { ...op(5), row: { status: "timeout" } };
    const done: ArbOp = { ...op(5), done: true };
    const notAccepted: ArbOp = { ...op(5), accepted: false };
    await arbC3Tick(clocks, [timedOut, done, notAccepted], () => 1, null, -1);
    for (const l of [timedOut, done, notAccepted]) expect(l.row.safe_ms).toBeUndefined();
    const twice = fakeNode();
    const c2 = await ArbClocks.connect({ l2: twice.l2, l1: async (a) => (a.method === "eth_getLogs"
      ? [{ blockNumber: "0x1", transactionHash: `0x${"01".repeat(32)}` }, { blockNumber: "0x2", transactionHash: `0x${"02".repeat(32)}` }]
      : twice.l1(a)), sequencerInbox: INBOX });
    await expect(c2.delivery(9)).rejects.toThrow(/delivered 2 times/);
  });

  it("reads the named parameters (confirmPeriodBlocks, maxTimeVariation) and labels them; never waits for them", async () => {
    const n = fakeNode();
    const clocks = await ArbClocks.connect({ l2: n.l2, l1: n.l1, sequencerInbox: INBOX });
    const p = await clocks.params();
    expect(p["full settlement: confirmPeriodBlocks (named, never waited for)"]).toMatch(/^1 L1 blocks, Rollup 0x2222.* \(read on L1 at block 100\)$/);
    expect(p["delayed inbox: SequencerInbox.maxTimeVariation()"]).toBe("delayBlocks 5760, futureBlocks 48, delaySeconds 86400, futureSeconds 3600 (read on L1 at block 100)");
    expect(await clocks.batchCount()).toBe(0);
    // decodeFunctionData sanity on the selector the fake checks
    expect(() => decodeFunctionData({ abi: [{ type: "function", name: "batchCount", inputs: [], outputs: [{ type: "uint256" }], stateMutability: "view" }], data: sel("batchCount()") as Hex })).not.toThrow();
  });
});

describe("arbitrum-local profile and summary (A3, §8.5 / §8.6)", () => {
  it("has the devnet profile's rates, sample sizes and faults, on 412346 only", () => {
    const a = PROFILES["arbitrum-local"]!;
    const d = PROFILES.devnet!;
    expect(a.chainIds).toEqual([412346]);
    expect(a.phases).toEqual(d.phases);
    expect(a.warmupRate).toBe(d.warmupRate);
    expect(BENCH_CHAIN_IDS).toContain(412346);
    for (const id of [421614, 42161, 42170, 43113, 43114]) expect(BENCH_CHAIN_IDS as readonly number[]).not.toContain(id);
  });

  it("the CSV has the three Arbitrum columns at the end", () => {
    expect(CSV_COLUMNS.slice(-3)).toEqual(["batch", "l1_batch_block", "l1_batch_tx"]);
  });

  it("names A3, prints Arbitrum's clock labels (never \"safe\") and the §8.6 limits; A1/A2 unchanged", () => {
    expect(summaryHeading("arbitrum-local")).toMatch(/^Benchmark A3: Arbitrum Nitro on a local testnode, Rollup with Ethereum DA \(arbitrum-local, FM-41, SIMULATED/);
    expect(summaryHeading("devnet")).toMatch(/^Benchmark A1/);
    expect(summaryHeading("op-sepolia")).toMatch(/^Benchmark A2/);
    expect(limitsFor("arbitrum-local")).toEqual(LIMITS_ARBITRUM_LOCAL);
    const header: SummaryHeader = {
      run_id: "r", profile: "arbitrum-local", chain_id: 412346, rpc_label: "nitro-testnode-local", commit: "0000000", seed: `0x${"00".repeat(32)}`,
      start_utc: "", end_utc: "", hardware: "", software: "", parameters: {},
    };
    const rows = [{ phase: "steady-1", op_class: "transfer", intended: "valid", status: "success", accepted_ms: 1, included_ms: 2, safe_ms: 3, finalized_ms: 4, t_submit_unix_ms: 1 }];
    const md = summaryMarkdown(buildSummary(rows, header, [], []));
    expect(md).toContain("| C3 batch posted on L1 | C4 L1 finalized for that batch |");
    expect(md).not.toMatch(/C3 safe/);
    expect(md.replace(/no numeric winner/gi, "")).not.toMatch(/winner/i);
    expect(md).toMatch(/not a force-inclusion call/);
    const op = summaryMarkdown(buildSummary(rows, { ...header, profile: "devnet", chain_id: 2151908 }, [], []));
    expect(op).toContain("| C3 safe | C4 finalized |");
  });
});
