// Benchmark A (FM-37): the seeded workload, the percentile and fault rules (docs/benchmark-a.md §1, §3, §6), and a
// tiny `anvil-smoke` run of the real runner on a throwaway Anvil (31337). SIMULATED / PROTOTYPE: every key is
// generated here, used once on a local Anvil and never written anywhere; balances are set with anvil_setBalance.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, defineChain, http, parseEther, publicActions, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runBench } from "../src/bench-run.js";
import { OpBench } from "../src/adapter/op-clocks.js";
import {
  BATCH_K, BENCH_SEED_DEFAULT, PROFILES, anchoredInstance, commitmentBatch, observationLeaf, ownedInstance, planPhase,
} from "../src/bench/workload.js";
import {
  CLOCKS, CSV_COLUMNS, LIMITS, LIMITS_OP_SEPOLIA, buildSummary, clockCell, faultResult, fromCsv, nearestRank, summaryMarkdown,
  toCsv, type Row, type SummaryHeader,
} from "../src/bench/stats.js";

const plan = (perClass: number) => planPhase(BENCH_SEED_DEFAULT, 20, "steady-1", 1, { perClass }, { n: 0 }, { n: 0 });

describe("bench workload (§1)", () => {
  it("worst case = Σ gasLimit × fee ceiling + Σ L1 fee estimates (§1.5, A2 cap check)", () => {
    expect(OpBench.worstCase([21_000n, 250_000n], 10n)).toBe(2_710_000n);
    expect(OpBench.worstCase([21_000n, 250_000n], 10n, [5n, 7n])).toBe(2_710_012n);
  });

  it("the op-sepolia profile is steady-1 only, 100 per class, no faults, and a longer end settle cap", () => {
    const p = PROFILES["op-sepolia"]!;
    expect(p.chainIds).toEqual([11155420]);
    expect(p.phases).toEqual([{ kind: "steady", name: "steady-1", rate: 1, perClass: 100 }]);
    expect(p.endSettleCapMs).toBe(45 * 60_000);
  });

  it("is deterministic for a seed and differs for another", () => {
    expect(JSON.stringify(plan(60))).toBe(JSON.stringify(plan(60)));
    const other = planPhase(`0x${"11".repeat(32)}`, 20, "steady-1", 1, { perClass: 60 }, { n: 0 }, { n: 0 });
    expect(JSON.stringify(other)).not.toBe(JSON.stringify(plan(60)));
  });

  it("gives perClass valid ops per class and at least one invalid op per steady phase", () => {
    for (const per of [4, 60, 200]) {
      const ops = plan(per);
      for (const c of ["commitment", "transfer", "call"]) {
        expect(ops.filter((o) => o.intended === "valid" && o.opClass === c)).toHaveLength(per);
      }
      expect(ops.filter((o) => o.intended !== "valid").length).toBeGreaterThanOrEqual(1);
    }
  });

  it("routes commitments to the anchored instance, invalid-revert to the owned one, rejects below intrinsic gas", () => {
    const ops = plan(200);
    for (const o of ops) {
      if (o.opClass === "commitment" && o.intended === "valid") expect(o.instance).toBe(anchoredInstance(o.sender));
      if (o.intended === "invalid-revert") { expect(o.opClass).toBe("commitment"); expect(o.instance).toBe(ownedInstance(o.sender)); }
      if (o.intended === "invalid-reject") expect(o.opClass).toBe("transfer");
      expect(o.sender).toBe(o.opIndex % 8);
    }
  });

  it("builds batches of K signed SIMULATED observations, dropping exactly the planned bad signatures", () => {
    let planned = 0;
    for (let b = 0; b < 40; b++) {
      const x = commitmentBatch(BENCH_SEED_DEFAULT, b, 1_764_300_000);
      expect(x.obsTotal).toBe(BATCH_K);
      expect(x.obsDropped).toBe(x.plannedDropped);
      expect(x.count).toBe(BATCH_K - x.obsDropped);
      expect(x.root).toMatch(/^0x[0-9a-f]{64}$/);
      planned += x.plannedDropped;
    }
    expect(planned).toBeGreaterThan(0); // about 1 % of 1,280
    expect(commitmentBatch(BENCH_SEED_DEFAULT, 3, 1).root).toBe(commitmentBatch(BENCH_SEED_DEFAULT, 3, 1).root);
  }, 30_000); // 1,280 signatures: 5.4 s on CI, above the 5 s default

  it("uses the prefixed sha256 leaf rule", () => {
    const leaf = observationLeaf({ label: "SIMULATED / PROTOTYPE", sensor: "sim-sensor-0", seq: 0, t: 0, value: 1 }, new Uint8Array(64));
    expect(leaf).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

describe("bench stats (§3, §6)", () => {
  it("nearest rank, n limits and timeouts", () => {
    const v = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(nearestRank(v, 50)).toBe(50);
    expect(nearestRank(v, 99)).toBe(99);
    const rows: Row[] = v.map((x) => ({ accepted_ms: x, status: "success" }));
    const c = clockCell(rows, { id: "C1", col: "accepted_ms", timeoutMs: 30_000 });
    expect([c.n, c.p50, c.p95, c.p99, c.max]).toEqual([100, "50", "95", "99", "100"]);
    const small = clockCell(rows.slice(0, 10), { id: "C1", col: "accepted_ms", timeoutMs: 30_000 });
    expect([small.p95, small.p99]).toEqual(["n too small", "n too small"]);
    const withTimeouts: Row[] = [...v.slice(0, 98).map((x) => ({ included_ms: x, status: "success" })), { status: "timeout", timeout_clock: "C2" }, { status: "timeout", timeout_clock: "C2" }];
    const t = clockCell(withTimeouts, CLOCKS[1]);
    expect(t.p99).toBe("> 120 s");
    expect(t.n_timeout).toBe(2);
  });

  it("CSV round trip with every column", () => {
    const r: Row = Object.fromEntries(CSV_COLUMNS.map((c, i) => [c, i % 3 === 0 ? "" : `v${i}`]));
    expect(fromCsv(toCsv([r]))[0]).toEqual(r);
  });

  it("names A1 / A2 and the matching limits per profile (FM-39); numbers and tables are the same", () => {
    const rows: Row[] = Array.from({ length: 30 }, (_, i) => ({
      phase: "steady-1", op_class: ["commitment", "transfer", "call"][i % 3], intended: "valid", status: "success",
      accepted_ms: 100 + i, included_ms: 1000 + i, safe_ms: 60_000 + i, finalized_ms: 900_000 + i,
      total_fee_wei: "1000", l2_fee_wei: "600", l1_fee_wei: "400", operator_fee_wei: "0",
    }));
    const header = (profile: string, chain_id: number): SummaryHeader => ({
      run_id: `${profile}-sim`, profile, chain_id, rpc_label: "sim", commit: "0".repeat(40), seed: `0x${"11".repeat(32)}`,
      start_utc: "2026-11-29T00:00:00Z", end_utc: "2026-11-29T00:10:00Z", hardware: "sim", software: "sim", parameters: {},
    });
    const dev = buildSummary(rows, header("devnet", 2151908), [], []);
    const sep = buildSummary(rows, header("op-sepolia", 11155420), [], []);
    expect(dev.limits).toEqual(LIMITS);
    expect(sep.limits).toEqual(LIMITS_OP_SEPOLIA);
    const md = { dev: summaryMarkdown(dev), sep: summaryMarkdown(sep) };
    expect(md.dev).toContain("### Benchmark A1: OP Stack baseline (devnet, FM-37, SIMULATED / PROTOTYPE)");
    expect(md.dev).toContain("The devnet is ours");
    expect(md.dev).not.toContain("A2");
    expect(md.sep).toContain("### Benchmark A2: OP Sepolia baseline (op-sepolia, FM-38, SIMULATED / PROTOTYPE)");
    expect(md.sep).not.toContain("Benchmark A1");
    expect(md.sep).not.toContain("The devnet is ours");
    for (const t of ["F1 (sequencer down) and F3 (batcher down) are not reproducible", "F2 (RPC down) is not in the profile",
      "no sustained throughput above 1 op/s", "Fees are OP Sepolia's at the time of the run", "n ≤ 100 per class"]) {
      expect(md.sep).toContain(t);
    }
    for (const m of [md.dev, md.sep]) expect(m.toLowerCase()).not.toMatch(/winner(?!:)|fastest|best chain/);
    expect(md.sep).toContain("No numeric winner");
    // everything outside the heading and the limits block is identical between the two profiles
    const body = (m: string, p: string) => m.split("\n").slice(1, m.split("\n").indexOf("**Limits**")).join("\n").replaceAll(p, "P").replace(/chain \d+/, "chain N");
    expect(body(md.sep, "op-sepolia")).toBe(body(md.dev, "devnet"));
    const { header: _a, limits: _b, ...devRest } = dev;
    const { header: _c, limits: _d, ...sepRest } = sep;
    expect(sepRest).toEqual(devRest);
  });

  it("a fault without marks, or without effect, is not injected", () => {
    const obs = { newBlockTimes: [1000, 2000, 90_000], rpcOkTimes: [], safeSamples: [], safeSeenAt: () => null };
    const rows: Row[] = [{ phase: "fault-F1", intended: "valid", t_submit_unix_ms: 20_000, seen_unix_ms: 75_000, l2_block: 5, sender: "a", nonce: 0, tx_hash: "0x1" }];
    expect(faultResult(rows, undefined, obs).injected).toBe(false);
    const ok = faultResult(rows, { fault: "F1", how: "op-node", start_unix_ms: 10_000, end_unix_ms: 70_000 }, obs);
    expect(ok.injected).toBe(true);
    expect(ok.t_first_block_ms).toBe(20_000);
    expect(ok.lost).toBe(0);
    expect(ok.recovered).toBe(true);
    const moving = { ...obs, newBlockTimes: [30_000, 40_000] };
    expect(faultResult(rows, { fault: "F1", how: "op-node", start_unix_ms: 10_000, end_unix_ms: 70_000 }, moving).injected).toBe(false);
  });
});

function findAnvil(): string | null {
  for (const p of [...(process.env.PATH ?? "").split(":"), join(homedir(), ".foundry", "bin")]) if (p && existsSync(join(p, "anvil"))) return join(p, "anvil");
  return null;
}
const ANVIL = findAnvil();
const OUT = join(import.meta.dirname, "..", "..", "contracts", "out");

describe.skipIf(!ANVIL)("bench runner on Anvil (anvil-smoke profile, 31337)", () => {
  const chain = defineChain({ id: 31337, name: "anvil", nativeCurrency: { name: "t", symbol: "t", decimals: 18 }, rpcUrls: { default: { http: ["http://127.0.0.1"] } } });
  let proc: ChildProcess;
  let rpc: string;
  const deployer = generatePrivateKey();
  const keys = Array.from({ length: 8 }, () => generatePrivateKey());
  let registry: Hex;
  let anchor: Hex;

  beforeAll(async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    rpc = `http://127.0.0.1:${port}`;
    proc = spawn(ANVIL!, ["--port", String(port), "--chain-id", "31337", "--block-time", "1", "--slots-in-an-epoch", "1", "--silent"], { stdio: "ignore" });
    const test = createTestClient({ mode: "anvil", chain, transport: http(rpc) }).extend(publicActions);
    for (let i = 0; ; i++) {
      try { if ((await test.getChainId()) === 31337) break; } catch { if (i > 100) throw new Error("anvil did not start"); await new Promise((r) => setTimeout(r, 100)); }
    }
    for (const k of [deployer, ...keys]) await test.setBalance({ address: privateKeyToAccount(k).address, value: parseEther("10") });
    const art = (n: string) => {
      const f = join(OUT, `${n}.sol`, `${n}.json`);
      if (!existsSync(f)) spawnSync("forge", ["build"], { cwd: join(OUT, ".."), stdio: "inherit" });
      const j = JSON.parse(readFileSync(f, "utf8"));
      return { abi: j.abi, bytecode: j.bytecode.object as Hex };
    };
    const w = createWalletClient({ account: privateKeyToAccount(deployer), chain, transport: http(rpc) });
    const deploy = async (n: string, args: unknown[]) => {
      const a = art(n);
      const hash = await w.deployContract({ abi: a.abi, bytecode: a.bytecode, args });
      return (await test.waitForTransactionReceipt({ hash })).contractAddress!;
    };
    registry = await deploy("InstanceRegistry", []);
    anchor = await deploy("AuditAnchor", [registry]);
  }, 120_000);

  afterAll(() => proc?.kill());

  it("runs the seeded workload, all four clocks per op, invalid ops handled, CSV + summary written", async () => {
    const out = mkdtempSync(join(tmpdir(), "bench-a-"));
    try {
      const r = await runBench({
        FM_RPC: rpc, FM_REGISTRY: registry, FM_ANCHOR: anchor, FM_BENCH_KEYS: keys.join(","), FM_BENCH_PROFILE: "anvil-smoke", FM_BENCH_OUT: out,
      }, () => {});
      expect(r.line).toMatch(/^bench-a: passed \(anvil-smoke\)/);
      const rows = fromCsv(readFileSync(join(out, "raw.csv"), "utf8"));
      const steady = rows.filter((x) => x.phase === "steady-1");
      expect(steady.filter((x) => x.intended === "valid")).toHaveLength(3 * 4);
      for (const x of steady.filter((y) => y.intended === "valid")) {
        expect(x.status).toBe("success");
        for (const c of ["accepted_ms", "included_ms", "safe_ms", "finalized_ms"] as const) expect(x[c]).not.toBe("");
        expect(Number(x.included_ms)).toBeLessThanOrEqual(Number(x.finalized_ms));
      }
      const inv = rows.filter((x) => x.intended !== "valid");
      expect(inv.length).toBeGreaterThanOrEqual(1);
      for (const x of inv) expect(x.status).toBe(x.intended === "invalid-reject" ? "rejected" : "reverted");
      const csv = readFileSync(join(out, "raw.csv"), "utf8");
      expect(csv).not.toContain(rpc);
      for (const k of keys) expect(csv).not.toContain(k.slice(2));
      const md = readFileSync(join(out, "summary.md"), "utf8");
      expect(md).toContain("SIMULATED / PROTOTYPE");
      expect(md).toContain("C4 finalized");
    } finally {
      if (process.env.FM_BENCH_KEEP) console.log(readFileSync(join(out, "summary.md"), "utf8")); else rmSync(out, { recursive: true, force: true });
    }
  }, 180_000);

  it("op-sepolia (A2): needs the funder key, refuses any chain but 11155420 before a key is used or funded; and a chain id the profile does not allow", async () => {
    await expect(runBench({ FM_RPC: rpc, FM_BENCH_PROFILE: "op-sepolia" }, () => {})).rejects.toThrow(/FM_FUNDER_KEY/);
    const test = createTestClient({ mode: "anvil", chain, transport: http(rpc) }).extend(publicActions);
    const funder = privateKeyToAccount(deployer).address;
    const before = await test.getTransactionCount({ address: funder });
    await expect(runBench({
      FM_RPC: rpc, FM_L1_RPC: rpc, FM_REGISTRY: registry, FM_ANCHOR: anchor, FM_FUNDER_KEY: deployer, FM_BENCH_PROFILE: "op-sepolia",
      FM_BENCH_OUT: mkdtempSync(join(tmpdir(), "bench-a-")),
    }, () => {})).rejects.toThrow(/chain id 31337 is not allowed/);
    expect(await test.getTransactionCount({ address: funder })).toBe(before);
    await expect(runBench({
      FM_RPC: rpc, FM_REGISTRY: registry, FM_ANCHOR: anchor, FM_BENCH_KEYS: keys.join(","), FM_BENCH_PROFILE: "devnet",
      FM_BENCH_OUT: mkdtempSync(join(tmpdir(), "bench-a-")),
    }, () => {})).rejects.toThrow(/chain id 31337 is not allowed/);
  });
});
