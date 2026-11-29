// Benchmark A4 (FM-42 part 2a): the Avalanche clock module against a fake local Subnet-EVM node (an in-memory JSON-RPC
// for the local L1 7311020). SIMULATED / PROTOTYPE: no chain, no key, no network; the hashes and node ids are made up.

import { numberToHex, type Hex } from "viem";
import { describe, expect, it } from "vitest";
import {
  AVA_LOCAL, AvaClocks, LIMITS_AVALANCHE_LOCAL, avaC3Tick, avaParams, c2VsC3Line, checkValidatorSet, nodeFaultInjected, type AvaOp,
} from "../src/adapter/avalanche-clocks.js";
import { BENCH_CHAIN_IDS } from "../src/adapter/op-clocks.js";
import { PROFILES } from "../src/bench/workload.js";
import {
  buildSummary, clockLabels, faultResult, limitsFor, summaryHeading, summaryMarkdown, type Row, type SummaryHeader,
} from "../src/bench/stats.js";

const h = (n: number): Hex => `0x${n.toString(16).padStart(64, "0")}`;

/** A fake Subnet-EVM node: `blocks` height → tx hashes (accepted), `accepted` the last accepted height, `receipts` tx → block. */
function fakeNode(o: { chainId?: number } = {}) {
  const st = { blocks: new Map<number, Hex[]>(), accepted: 0, receipts: new Map<Hex, number>(), calls: 0, down: false };
  const blk = (n: number) => ({
    number: numberToHex(n), hash: h(1000 + n), parentHash: h(999 + n), timestamp: numberToHex(n), transactions: st.blocks.get(n) ?? [],
  });
  const rpc = async (method: string, params: unknown[]) => {
    st.calls++;
    if (st.down && method !== "eth_chainId") throw new Error("fetch failed");
    if (method === "eth_chainId") return numberToHex(o.chainId ?? AVA_LOCAL.chainId);
    if (method === "eth_getBlockByNumber") {
      const [tag] = params as [string];
      if (tag === "finalized") return blk(st.accepted);
      const n = Number(BigInt(tag));
      return n <= st.accepted ? blk(n) : null;
    }
    if (method === "eth_getTransactionReceipt") {
      const [hash] = params as [Hex];
      const b = st.receipts.get(hash);
      if (b === undefined) return null;
      return {
        transactionHash: hash, blockNumber: numberToHex(b), blockHash: h(1000 + b), status: "0x1", gasUsed: "0x5208",
        cumulativeGasUsed: "0x5208", effectiveGasPrice: "0x1", logs: [], transactionIndex: "0x0", type: "0x2", from: h(1).slice(0, 42), to: h(2).slice(0, 42),
        contractAddress: null, logsBloom: `0x${"00".repeat(256)}`,
      };
    }
    throw new Error(`fake node: ${method}`);
  };
  return { st, rpc };
}

const op = (hash: Hex, block: number | null, extra: Partial<AvaOp> = {}): AvaOp => ({
  accepted: true, done: false, block, tSubmitMono: 0, tx: { hash }, row: { status: "pending" }, ...extra,
});

describe("Avalanche L1 clocks (A4, docs/benchmark-a.md §9.2)", () => {
  it("connects to the local L1 7311020 only; Fuji 43113, C-Chain 43114, the local C-Chain 43112 and others are refused", async () => {
    await expect(AvaClocks.connect({ rpc: fakeNode().rpc })).resolves.toBeInstanceOf(AvaClocks);
    for (const id of [43113, 43114, 43112]) {
      await expect(AvaClocks.connect({ rpc: fakeNode({ chainId: id }).rpc })).rejects.toThrow(/public or unused Avalanche chain; refused/);
    }
    for (const id of [2151908, 412346, 1]) {
      await expect(AvaClocks.connect({ rpc: fakeNode({ chainId: id }).rpc })).rejects.toThrow(/not the local Avalanche L1 7311020; refused/);
    }
    expect(BENCH_CHAIN_IDS).toContain(7311020);
    expect(BENCH_CHAIN_IDS).not.toContain(43113);
    expect(BENCH_CHAIN_IDS).not.toContain(43114);
  });

  it("sets C3 and C4 to the same value on the first poll whose accepted head reaches the op's block", async () => {
    const { st, rpc } = fakeNode();
    const c = await AvaClocks.connect({ rpc });
    st.blocks.set(5, [h(0xa)]);
    st.blocks.set(6, [h(0xb)]);
    st.accepted = 4;
    const a = op(h(0xa), 5);
    const b = op(h(0xb), 6);
    let t = 1000;
    let r = await avaC3Tick(c, [a, b], () => t, 6);
    expect(r).toEqual({ acceptedHead: 4, ahead: true });
    expect(a.row.safe_ms).toBeUndefined();
    st.accepted = 5;
    t = 1400;
    r = await avaC3Tick(c, [a, b], () => t, 6);
    expect(a.row.safe_ms).toBe(1400);
    expect(a.row.finalized_ms).toBe(1400);
    expect(b.row.safe_ms).toBeUndefined();
    st.accepted = 6;
    t = 2400;
    r = await avaC3Tick(c, [a, b], () => t, 6);
    expect(r.ahead).toBe(false);
    expect(a.row.safe_ms).toBe(1400); // not moved
    expect(b.row.safe_ms).toBe(2400);
    expect(b.row.finalized_ms).toBe(b.row.safe_ms);
    expect(a.row.reorged).toBeUndefined();
  });

  it("a rejected C2 block: reorged, the op's block re-read from its receipt, C3 on the new block", async () => {
    const { st, rpc } = fakeNode();
    const c = await AvaClocks.connect({ rpc });
    st.blocks.set(5, [h(0xc)]); // accepted block 5 does not hold our tx
    st.accepted = 5;
    const a = op(h(0xa), 5);
    await avaC3Tick(c, [a], () => 100, 5);
    expect(a.row.reorged).toBe(true);
    expect(a.block).toBeNull();
    expect(a.row.safe_ms).toBeUndefined();
    st.receipts.set(h(0xa), 7);
    st.blocks.set(7, [h(0xa)]);
    await avaC3Tick(c, [a], () => 200, 7);
    expect(a.block).toBe(7);
    expect(a.row.safe_ms).toBeUndefined(); // block 7 not accepted yet
    st.accepted = 7;
    await avaC3Tick(c, [a], () => 300, 7);
    expect(a.row.safe_ms).toBe(300);
    expect(a.row.finalized_ms).toBe(300);
    expect(a.row.l2_block).toBe(7);
  });

  it("skips done, timed-out, not-accepted and unseen ops; an RPC that does not answer gives no head and changes nothing", async () => {
    const { st, rpc } = fakeNode();
    const c = await AvaClocks.connect({ rpc });
    st.blocks.set(3, [h(1), h(2), h(3), h(4)]);
    st.accepted = 3;
    const ops = [op(h(1), 3, { done: true }), op(h(2), 3, { row: { status: "timeout" } }), op(h(3), 3, { accepted: false }), op(h(4), null)];
    await avaC3Tick(c, ops, () => 50, 3);
    for (const o of ops) expect(o.row.safe_ms).toBeUndefined();
    st.down = true;
    const live = op(h(1), 3);
    expect(await avaC3Tick(c, [live], () => 60, 3)).toEqual({ acceptedHead: null, ahead: false });
    expect(live.row.safe_ms).toBeUndefined();
  });

  it("C2 vs C3 line (§9.2 fallback) and the printed parameters (never guessed)", () => {
    expect(c2VsC3Line(0, 0)).toMatch(/not observed/);
    expect(c2VsC3Line(40, 0)).toMatch(/^C2 ≈ C3 at this resolution/);
    expect(c2VsC3Line(40, 7)).toBe("preferred head ahead of the accepted head in 7 of 40 C3 polls");
    const p = avaParams({}, "x");
    expect(p["consensus parameters (snowParameters, from the nodes)"]).toBe("not read");
    expect(p["C3 = C4"]).toMatch(/same event, by definition/);
    expect(avaParams({ FM_AVA_SNOW: "K 20, α 15, β 20" }, "x")["consensus parameters (snowParameters, from the nodes)"]).toBe("K 20, α 15, β 20");
  });

  it("validator check (§9.1, review note c): exactly 5, equal weight 100, none at balance 0", () => {
    const v = (i: number, weight = 100, balance: number | undefined = 1_000) => ({ nodeID: `NodeID-SIM${i}`, weight, balance });
    expect(checkValidatorSet([1, 2, 3, 4, 5].map((i) => v(i)))).toMatch(/NodeID-SIM1 weight 100 balance 1000/);
    expect(() => checkValidatorSet([1, 2, 3, 4].map((i) => v(i)))).toThrow(/4 validators, not 5/);
    expect(() => checkValidatorSet([1, 2, 3, 4, 5].map((i) => v(i, i === 3 ? 200 : 100)))).toThrow(/weights/);
    expect(() => checkValidatorSet([1, 2, 3, 4, 5].map((i) => v(i, 100, i === 2 ? 0 : 5)))).toThrow(/balance 0/);
  });
});

describe("A4 profile, summary and faults (§9.3, §9.5, §9.6)", () => {
  it("avalanche-local: the devnet profile's rates and sample sizes, faults F2 / F5 / F5b, chain 7311020 only", () => {
    const p = PROFILES["avalanche-local"]!;
    const d = PROFILES.devnet!;
    expect(p.chainIds).toEqual([7311020]);
    expect(p.phases.filter((x) => x.kind === "steady")).toEqual(d.phases.filter((x) => x.kind === "steady"));
    expect(p.phases.filter((x) => x.kind === "fault").map((x) => x.kind === "fault" && x.fault)).toEqual(["F2", "F5", "F5b"]);
  });

  it("heading, Avalanche clock labels (C3 = C4 marked as the same event) and the §9.6 limits; other profiles unchanged", () => {
    expect(summaryHeading("avalanche-local")).toMatch(/^Benchmark A4: Avalanche L1 \(Subnet-EVM\).*FM-42.*SIMULATED/);
    expect(clockLabels("avalanche-local").c4).toBe("C4 = C3 (same event, by definition)");
    expect(clockLabels("devnet")).toEqual({ c2: "C2 included", c3: "C3 safe", c4: "C4 finalized" });
    expect(limitsFor("avalanche-local")).toEqual(LIMITS_AVALANCHE_LOCAL);
    expect(LIMITS_AVALANCHE_LOCAL.join(" ")).toMatch(/No comparison with the OP or Arbitrum numbers and no numeric winner/);
    const header: SummaryHeader = {
      run_id: "r", profile: "avalanche-local", chain_id: 7311020, rpc_label: "avalanche-local-node", commit: "0000000", seed: h(1),
      start_utc: "s", end_utc: "e", hardware: "hw", software: "sw", parameters: {},
    };
    const md = summaryMarkdown(buildSummary([], header, [], []));
    expect(md).toContain("| C2 included (preferred block) | C3 accepted (Snowman finality) | C4 = C3 (same event, by definition) |");
    expect(md).not.toMatch(/winner:/i);
  });

  it("F5 / F5b injected only from the fault script's observation; F5b recovers on the accepted head", () => {
    const mk = (i: number, sub: number, seen: number, block: number): Row => ({
      phase: "fault-F5b", intended: "valid", op_index: i, sender: "s", nonce: i, tx_hash: h(i), t_submit_unix_ms: sub,
      seen_unix_ms: seen, l2_block: block, included_ms: seen - sub,
    });
    const rows = [mk(1, 20_000, 20_500, 10), mk(2, 40_000, 72_000, 11)];
    const obs = { newBlockTimes: [], rpcOkTimes: [], safeSamples: [[60_000, 9], [75_000, 11]] as [number, number][], safeSeenAt: (n: number) => (n <= 9 ? 60_000 : 75_000) };
    const base = { fault: "F5b", how: "2 of 5 validators stopped (SIMULATED)", start_unix_ms: 10_000, end_unix_ms: 70_000 };
    expect(faultResult(rows, base, obs).injected).toBe(false);
    expect(faultResult(rows, base, obs).injected_detail).toMatch(/observed_down missing/);
    expect(faultResult(rows, { ...base, observed_down: false, observed_detail: "port 9652 still open" }, obs).injected).toBe(false);
    const r = faultResult(rows, { ...base, observed_down: true, observed_detail: "2 ports closed, 2 peers gone for 60 s" }, obs);
    expect(r.injected).toBe(true);
    expect(r.injected_detail).toBe("2 ports closed, 2 peers gone for 60 s");
    expect(r.t_recover_safe_ms).toBe(5_000);
    expect(r.recovered).toBe(true);
    expect(nodeFaultInjected(undefined).injected).toBe(false);
  });
});
