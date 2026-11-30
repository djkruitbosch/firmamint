// Benchmark A runner (FM-37, workstream A step A1; method: docs/benchmark-a.md). SIMULATED / PROTOTYPE: synthetic
// workload from a fixed seed, local OP devnet (or a throwaway Anvil in tests) only, testnet ETH only, no value.
//
//   FM_RPC=<L2> FM_L1_RPC=<L1> FM_REGISTRY=0x.. FM_ANCHOR=0x.. FM_BENCH_KEYS=<8 keys, comma-separated> \
//   [FM_BENCH_PROFILE=devnet] [FM_BENCH_OUT=bench-a] [FM_BENCH_FAULT_CMD=<script for F1/F3, F5/F5b>] npm run --silent bench-a
//
// The same command for every OP Stack RPC set: only FM_RPC / FM_L1_RPC change; all chain-specific code is in
// src/adapter/op-clocks.ts. Writes <out>/raw.csv (one row per op), <out>/faults.jsonl, <out>/summary.md and
// <out>/summary.json. Keys: env only, never printed. No RPC URL is written anywhere (rpc_label only).
//
// A2 (FM-38), profile op-sepolia: FM_BENCH_KEYS is not used. The runner makes 8 fresh throwaway keys in memory and,
// only after both chain ids are checked (11155420, L1 11155111) and the worst case of the whole plan fits, funds each
// with 0.001 OP Sepolia ETH from FM_FUNDER_KEY (the testnet-only deployer, env only) through the capped funder (≤ 0.002
// per key, ≤ 0.01 per run, DJ D-20261125-26). Fundings go to <out>/fundings.json (public: address, tx, wei).

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { cpus, totalmem } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { ArbClocks, arbC3Tick, arbC4Tick } from "./adapter/arbitrum-clocks.js";
import { AvaClocks, avaC3Tick, avaParams, c2VsC3Line } from "./adapter/avalanche-clocks.js";
import { OP_SEPOLIA_PINNED, OpBench, freshKeys, readOpL1Params, type BenchTx, type L1Params } from "./adapter/op-clocks.js";
import {
  OP_SEPOLIA_CHAIN_ID, OP_SEPOLIA_FUND_PER_KEY, OP_SEPOLIA_MAX_PER_KEY, OP_SEPOLIA_MAX_PER_RUN, cappedFunder, type CappedFunder,
} from "./adapter/op-sepolia.js";
import { rpcGate } from "./adapter/rpc-gate.js";
import type { Hex32 } from "./canonical.js";
import {
  CLOCKS, buildSummary, faultResult, summaryMarkdown, toCsv, type FaultMark, type FaultResult, type Row, type SummaryHeader,
} from "./bench/stats.js";
import { OPEN_AT_END, SETTLE_CAP_MS, c4Line, closeOpen, finishIfDone as finishOp, loopGuard, waitSettled as settle } from "./bench/settle.js";
import {
  BENCH_SEED_DEFAULT, GAS, PROFILES, SENDERS, WARMUP_OPS, commitmentBatch, instanceSalt, planPhase, type FaultPhase,
  type PlannedOp, type Profile,
} from "./bench/workload.js";

const L1_FOR: Record<number, number> = { 2151908: 3151908, 11155420: 11155111, 412346: 1337 };
const POLL = { latest: 250, safe: 1000, finalized: 2000 } as const;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface Live {
  op: PlannedOp;
  row: Row;
  tSubmitMono: number;
  tx?: BenchTx;
  accepted: boolean;
  block: number | null;
  done: boolean;
  share: number;
  ownCalls: number;
  unsettled?: string;
  /** Answered "insufficient funds" by a stale node at least once (counted once per op). */
  staleFunds?: boolean;
  /** A receipt fetch is running for this op; `receiptAt` is when the last one ended (FM-42 review 04:10, fix 3). */
  receiptBusy?: boolean;
  receiptAt?: number;
}

function need(env: NodeJS.ProcessEnv, name: string): string {
  const v = env[name];
  if (!v) throw new Error(`bench: ${name} is not set`);
  return v;
}

export interface BenchResult { status: "passed" | "failed"; line: string; outDir: string }

export async function runBench(env: NodeJS.ProcessEnv, log: (l: string) => void): Promise<BenchResult> {
  const profileName = env.FM_BENCH_PROFILE ?? "devnet";
  const profile: Profile | undefined = PROFILES[profileName];
  if (!profile) throw new Error(`bench: unknown profile ${profileName}`);
  const publicNet = profile.name === "op-sepolia";
  const rpcUrl = need(env, "FM_RPC");
  // A2: fresh keys in memory only (never printed); A1 / tests: the given keys.
  const keys = publicNet ? freshKeys(SENDERS) : need(env, "FM_BENCH_KEYS").split(",").map((k) => k.trim());
  if (keys.length !== SENDERS) throw new Error(`bench: FM_BENCH_KEYS needs ${SENDERS} keys`);
  if (publicNet && !env.FM_FUNDER_KEY) throw new Error("bench: the op-sepolia profile needs FM_FUNDER_KEY (the testnet-only deployer; value never shown)");
  const seed = (env.FM_BENCH_SEED ?? BENCH_SEED_DEFAULT) as Hex32;
  if (!/^0x[0-9a-f]{64}$/.test(seed)) throw new Error("bench: FM_BENCH_SEED is not 0x + 64 lowercase hex");
  const outDir = resolve(env.FM_BENCH_OUT ?? "bench-a");
  mkdirSync(outDir, { recursive: true });
  const marksFile = join(outDir, "faults.jsonl");
  writeFileSync(marksFile, "");

  const gate = await rpcGate(rpcUrl);
  let bench: OpBench;
  try {
    bench = await OpBench.connect({
      rpcUrl: gate.url, keys, registry: need(env, "FM_REGISTRY"), anchor: need(env, "FM_ANCHOR"), allowedChainIds: profile.chainIds,
    });
  } catch (e) {
    await gate.close();
    throw e;
  }
  let l1ChainId: number | null = null;
  if (publicNet && bench.chainId !== OP_SEPOLIA_CHAIN_ID) throw new Error(`bench: op-sepolia profile on chain ${bench.chainId}; refused`);
  if (L1_FOR[bench.chainId]) {
    const l1 = await fetch(need(env, "FM_L1_RPC"), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => { throw new Error("bench: the L1 RPC did not answer eth_chainId within 15 s"); }).then((r) => r.json() as Promise<{ result: string }>);
    l1ChainId = Number(BigInt(l1.result));
    if (l1ChainId !== L1_FOR[bench.chainId]) throw new Error(`bench: L1 chain id ${l1ChainId} is not ${L1_FOR[bench.chainId]}; refused`);
  }
  // A4 (FM-42): C3 = C4 from the Avalanche module (the accepted head, `finalized`); C1/C2 stay the plain RPC path
  // above. Same RPC gate as every other call; the chain id is checked again (7311020 only).
  let ava: AvaClocks | null = null;
  if (profile.name === "avalanche-local") {
    ava = await AvaClocks.connect({ rpc: gate.url, calls: bench.calls }).catch(async (e: unknown) => { await gate.close(); throw e; });
  }
  // A3 (FM-41): C3/C4 from the Arbitrum module (NodeInterface + the L1 SequencerBatchDelivered log, L1 finalized);
  // C1/C2 stay the plain RPC path above. The L2 side goes through the RPC gate like every other call.
  let arb: ArbClocks | null = null;
  if (profile.name === "arbitrum-local") {
    arb = await ArbClocks.connect({ l2: gate.url, l1: need(env, "FM_L1_RPC"), sequencerInbox: need(env, "FM_ARB_SEQUENCER_INBOX"), calls: bench.calls })
      .catch(async (e: unknown) => { await gate.close(); throw e; });
  }
  const startWall = Date.now();
  const runId = `${profile.name}-${new Date(startWall).toISOString().replace(/[-:]/g, "").slice(0, 15)}`;
  const commit = env.FM_COMMIT ?? env.GITHUB_SHA ?? "unknown";
  const rpcLabel = env.FM_BENCH_RPC_LABEL ?? (bench.chainId === 2151908 ? "devnet-local" : bench.chainId === OP_SEPOLIA_CHAIN_ID ? "op-sepolia-provider" : bench.chainId === 412346 ? "nitro-testnode-local" : bench.chainId === 7311020 ? "avalanche-local-node" : "anvil-local");
  log(`bench: ${runId} chain ${bench.chainId}${l1ChainId ? ` (L1 ${l1ChainId})` : ""}, ${SENDERS} senders, seed ${seed.slice(0, 10)}…`);

  // The whole plan, known before any send (seeded): the warm-up and the steady phases (fault phases are sized at run time).
  const plan = (() => {
    const inv = { n: 0 };
    const bat = { n: 0 };
    let at = 0;
    const out: PlannedOp[] = [];
    for (const [name, rate, o] of [["warmup", profile.warmupRate, { count: WARMUP_OPS }] as const,
      ...profile.phases.filter((p) => p.kind === "steady").map((p) => [p.name, p.rate, { perClass: p.perClass }] as const)]) {
      const ops = planPhase(seed, at, name, rate, o, inv, bat);
      at += ops.length;
      out.push(...ops);
    }
    return out;
  })();
  // Fee ceiling: no bench tx is ever signed with a higher maxFeePerGas than the one the worst case below assumes.
  const fee0 = await bench.maxFee();
  const feeCeil = fee0.maxFeePerGas * 2n;
  let funder: CappedFunder | null = null;
  let fundingLine = "none (local keys)";
  if (publicNet) {
    // Worst case per key (§1.5): Σ gasLimit × fee ceiling + Σ 3 × L1 fee estimate (one sample per class, signed now)
    // + the ring registration. Refused before any funding if it does not fit in what a key gets.
    const sample = async (gas: bigint, data: `0x${string}` | undefined, to: `0x${string}`) =>
      bench.l1FeeOf((await bench.sign(0, { to, data, gas, nonce: 1_000, maxFeePerGas: feeCeil, maxPriorityFeePerGas: fee0.maxPriorityFeePerGas })).raw);
    const z = `0x${"11".repeat(32)}` as `0x${string}`;
    const l1 = {
      transfer: await sample(GAS.transfer, undefined, bench.address(1)),
      commitment: await sample(GAS.commitment, bench.anchorCall(z, z, z, 32).data, bench.anchorCall(z, z, z, 32).to),
      call: await sample(GAS.call, bench.manifestCall(z, z, z).data, bench.manifestCall(z, z, z).to),
    };
    const REGISTER = { gas: 300_000n, l1: l1.call };
    let worstKey = 0n;
    for (let j = 0; j < SENDERS; j++) {
      const mine = plan.filter((o) => o.sender === j);
      const gas = mine.map((o) => (o.opClass === "transfer" ? (o.intended === "invalid-reject" ? GAS.invalidReject : GAS.transfer) : o.opClass === "commitment" ? GAS.commitment : GAS.call));
      const l1s = mine.map((o) => 3n * l1[o.opClass]);
      const w = OpBench.worstCase([...gas, REGISTER.gas], feeCeil, [...l1s, 3n * REGISTER.l1]) + BigInt(mine.length + 1); // + 1 wei per transfer value
      if (w > worstKey) worstKey = w;
    }
    const perKey = OP_SEPOLIA_FUND_PER_KEY;
    if (perKey > OP_SEPOLIA_MAX_PER_KEY || perKey * BigInt(SENDERS) > OP_SEPOLIA_MAX_PER_RUN) throw new Error("bench: funding plan is above DJ's caps; refused");
    if (worstKey > perKey) {
      throw new Error(`bench: worst case ${worstKey} wei for one key is above the ${perKey} wei it gets (caps 0.002 per key, 0.01 per run); refused, nothing sent`);
    }
    log(`bench: worst case per key ${worstKey} wei (Σ gas × fee ceiling ${feeCeil} wei + 3 × L1 fee estimate), funding ${perKey} wei per key`);
    funder = await cappedFunder({
      rpcUrl: gate.url, funderKey: env.FM_FUNDER_KEY!, chainId: OP_SEPOLIA_CHAIN_ID, perKey,
      maxPerKey: OP_SEPOLIA_MAX_PER_KEY, maxPerRun: OP_SEPOLIA_MAX_PER_RUN,
    });
    for (let j = 0; j < SENDERS; j++) await funder.fund(bench.address(j));
    const total = funder.total();
    fundingLine = `${funder.fundings.length} fresh keys × ${perKey} wei = ${total} wei from the testnet deployer (caps ${OP_SEPOLIA_MAX_PER_KEY} per key, ${OP_SEPOLIA_MAX_PER_RUN} per run); worst case per key ${worstKey} wei`;
    writeFileSync(join(outDir, "fundings.json"), `${JSON.stringify({ chain_id: bench.chainId, total_wei: String(total), fundings: funder.fundings }, null, 2)}\n`);
    log(`bench: funding: ${fundingLine}`);
  }
  const l1Params: L1Params | null = publicNet ? await readOpL1Params(need(env, "FM_L1_RPC"), OP_SEPOLIA_PINNED) : null;
  const arbParams: Record<string, string> = arb ? await arb.params() : {};

  const capFee = (f: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }) => {
    if (!publicNet) return f; // A1 / tests: unchanged (local chains, no cap to protect)
    const maxFeePerGas = f.maxFeePerGas > feeCeil ? feeCeil : f.maxFeePerGas;
    return { maxFeePerGas, maxPriorityFeePerGas: f.maxPriorityFeePerGas > maxFeePerGas ? maxFeePerGas : f.maxPriorityFeePerGas };
  };
  // Setup, not measured: the ring of 8 bench instances.
  const salts = Array.from({ length: SENDERS }, (_, j) => instanceSalt(seed, j));
  const instanceIds = await bench.registerRing(salts, capFee(await bench.maxFee()));
  const nonces = await Promise.all(Array.from({ length: SENDERS }, (_, j) => bench.nonce(j)));
  let fee = capFee(await bench.maxFee());

  // ---- trackers -----------------------------------------------------------------------------------------------
  const live: Live[] = [];
  const byHash = new Map<string, Live>();
  const obs = { newBlockTimes: [] as number[], rpcOkTimes: [] as number[], safeSamples: [] as [number, number][], finalizedSamples: [] as [number, number][] };
  let running = true;
  let lastSeen = -1;
  const blockTime = new Map<number, number>();
  const inFlight = () => live.filter((l) => l.accepted && !l.done);
  const share = () => {
    const f = inFlight();
    for (const l of f) l.share += 1 / f.length;
  };
  const markClock = (l: Live, col: "included_ms" | "safe_ms" | "finalized_ms", now: number) => {
    if (l.row.status === "timeout" || l.row[col] !== undefined) return;
    l.row[col] = Math.round(now - l.tSubmitMono);
  };
  // A C1/C2 timeout still watches for the tx (seen_unix_ms, for the fault tables) for SEEN_WATCH_MS (src/bench/settle.ts).
  const finishIfDone = (l: Live) => finishOp(l, performance.now());
  const fetchReceipt = async (l: Live) => {
    if (!l.tx || l.receiptBusy) return;
    l.receiptBusy = true;
    try {
      await fetchReceiptOnce(l, l.tx);
    } finally {
      l.receiptBusy = false;
      l.receiptAt = performance.now();
    }
  };
  // Up to 20 tries, 500 ms apart. During a halt (F5b) the tx can sit in a verified but not yet accepted block that has
  // no receipt; the latest loop then fetches again every RECEIPT_RETRY_MS until the op has one (FM-42 review 04:10).
  const fetchReceiptOnce = async (l: Live, tx: BenchTx) => {
    for (let i = 0; i < 20; i++) {
      l.ownCalls++;
      const rc = await bench.receipt(tx.hash);
      if (rc) {
        if (l.block !== null && rc.blockNumber !== l.block) l.row.reorged = true;
        l.block = rc.blockNumber;
        l.row.l2_block = rc.blockNumber;
        l.row.gas_used = rc.gasUsed;
        l.row.effective_gas_price_wei = rc.effectiveGasPrice;
        const l2 = rc.gasUsed * rc.effectiveGasPrice;
        l.row.l2_fee_wei = l2;
        l.row.l1_fee_wei = rc.l1Fee;
        l.row.operator_fee_wei = rc.operatorFee;
        l.row.total_fee_wei = l2 + rc.l1Fee + rc.operatorFee;
        if (l.row.status !== "timeout") l.row.status = rc.status === "success" ? "success" : "reverted";
        if (rc.status === "reverted") l.row.error_class = "revert";
        return;
      }
      await sleep(500);
    }
  };
  const needsReceipt = (l: Live, now: number) => receiptDue({
    hasTx: l.tx !== undefined, block: l.block, status: l.row.status, busy: l.receiptBusy === true, lastAt: l.receiptAt,
  }, now);
  const latestLoop = async () => {
    while (running) {
      const t0 = performance.now();
      const head = await bench.block("latest");
      share();
      if (head) {
        obs.rpcOkTimes.push(Date.now());
        if (lastSeen < 0) lastSeen = head.number - 1;
        for (let n = lastSeen + 1; n <= head.number; n++) {
          const b = n === head.number ? head : await bench.block(n);
          if (!b) break;
          lastSeen = n;
          obs.newBlockTimes.push(Date.now());
          blockTime.set(n, b.timestamp);
          const now = performance.now();
          for (const h of b.txs) {
            const l = byHash.get(h.toLowerCase());
            if (!l || l.row.seen_unix_ms !== undefined) continue;
            l.row.seen_unix_ms = Date.now();
            l.block = n;
            l.row.l2_block = n;
            l.row.l2_block_time = b.timestamp;
            markClock(l, "included_ms", now);
            finishIfDone(l);
            void fetchReceipt(l);
          }
        }
      }
      // C1/C2 timeouts. An op that already timed out is re-checked on every pass, so its seen-watch ends (FM-37 fix).
      const now = performance.now();
      for (const l of live) {
        if (l.done) continue;
        if (needsReceipt(l, now)) void fetchReceipt(l);
        if (l.row.status === "timeout") {
          finishIfDone(l);
          continue;
        }
        if (!l.accepted && l.row.status === undefined && now - l.tSubmitMono > CLOCKS[0].timeoutMs) {
          l.row.status = "timeout";
          l.row.timeout_clock = "C1";
        } else if (l.accepted && l.row.included_ms === undefined && l.row.status === "pending" && now - l.tSubmitMono > CLOCKS[1].timeoutMs) {
          l.row.status = "timeout";
          l.row.timeout_clock = "C2";
        }
        finishIfDone(l);
      }
      await sleep(Math.max(0, POLL.latest - (performance.now() - t0)));
    }
  };
  const settleTimeouts = (tag: "safe" | "finalized") => {
    const col = tag === "safe" ? "safe_ms" : "finalized_ms";
    const clock = tag === "safe" ? CLOCKS[2] : CLOCKS[3];
    const now = performance.now();
    for (const l of live) {
      if (l.done || !l.accepted || l.row.status === "timeout" || l.row.included_ms === undefined) continue;
      if (l.row[col] === undefined && now - l.tSubmitMono > clock.timeoutMs) {
        l.row.status = "timeout";
        l.row.timeout_clock = clock.id;
        l.done = true;
      }
    }
  };
  // A3: C3 every 1 s (posted head = highest L2 block known to be in a delivered batch, for F3), C4 every 2 s.
  let postedHead = -1;
  const arbLoop = (tag: "safe" | "finalized") => async () => {
    while (running) {
      const t0 = performance.now();
      if (tag === "safe") {
        const head = lastSeen >= 0 ? lastSeen : null;
        const before = bench.calls.n;
        postedHead = await arbC3Tick(arb!, live, () => performance.now(), head, postedHead);
        if (bench.calls.n > before) share();
        obs.safeSamples.push([Date.now(), postedHead]);
      } else {
        const fin = await arbC4Tick(arb!, live, () => performance.now());
        share();
        if (fin !== null) obs.finalizedSamples.push([Date.now(), fin]);
      }
      for (const l of live) finishIfDone(l);
      settleTimeouts(tag);
      await sleep(Math.max(0, POLL[tag] - (performance.now() - t0)));
    }
  };
  const tagLoop = (tag: "safe" | "finalized") => async () => {
    const col = tag === "safe" ? "safe_ms" : "finalized_ms";
    while (running) {
      const t0 = performance.now();
      const b = await bench.block(tag);
      share();
      if (b) {
        obs.rpcOkTimes.push(Date.now());
        (tag === "safe" ? obs.safeSamples : obs.finalizedSamples).push([Date.now(), b.number]);
        const now = performance.now();
        for (const l of live) {
          if (l.done || !l.accepted || l.block === null || l.block > b.number) continue;
          if (l.row.status === "timeout") continue;
          if (tag === "finalized" && l.row.safe_ms === undefined) markClock(l, "safe_ms", now);
          markClock(l, col, now);
          finishIfDone(l);
        }
      }
      settleTimeouts(tag);
      await sleep(Math.max(0, POLL[tag] - (performance.now() - t0)));
    }
  };
  const feeLoop = async () => {
    while (running) {
      try { fee = capFee(await bench.maxFee()); } catch { /* keep the last one */ }
      await sleep(5000);
    }
  };
  // A4: one 1 s poll of the accepted head sets C3 and C4 together (§9.2: same event); C3 timeouts as tagLoop's.
  const avaPolls = { n: 0, ahead: 0 };
  const avaLoop = async () => {
    while (running) {
      const t0 = performance.now();
      const before = bench.calls.n;
      const r = await avaC3Tick(ava!, live, () => performance.now(), lastSeen >= 0 ? lastSeen : null);
      if (bench.calls.n > before) share();
      if (r.acceptedHead !== null) {
        obs.rpcOkTimes.push(Date.now());
        obs.safeSamples.push([Date.now(), r.acceptedHead]);
        obs.finalizedSamples.push([Date.now(), r.acceptedHead]);
        avaPolls.n++;
        if (r.ahead) avaPolls.ahead++;
      }
      for (const l of live) if (l.row.safe_ms !== undefined) finishIfDone(l);
      const now = performance.now();
      for (const l of live) {
        if (l.done || !l.accepted || l.row.status === "timeout" || l.row.included_ms === undefined) continue;
        if (l.row.safe_ms === undefined && now - l.tSubmitMono > CLOCKS[2].timeoutMs) {
          l.row.status = "timeout";
          l.row.timeout_clock = CLOCKS[2].id;
          l.done = true;
        }
      }
      await sleep(Math.max(0, POLL.safe - (performance.now() - t0)));
    }
  };
  const settleLoop = arb ? arbLoop : tagLoop;
  // A loop that throws ends the run as failed (review note (c)): the phases below race against `loopsFailed`.
  const lg = loopGuard();
  const loopsFailed = lg.failed;
  const loops = ava
    ? [lg.guard("latest", latestLoop()), lg.guard("C3/C4", avaLoop()), lg.guard("fee", feeLoop())]
    : [lg.guard("latest", latestLoop()), lg.guard("C3", settleLoop("safe")()), lg.guard("C4", settleLoop("finalized")()), lg.guard("fee", feeLoop())];

  // ---- sending ------------------------------------------------------------------------------------------------
  /** Per phase: resends answered "nonce" whose tx was already known to the node (counted accepted). */
  const landedOnResend = new Map<string, number>();
  /** Per phase: "insufficient funds" answers from a node whose own view was stale (resent, FM-41 review 20:10). */
  const staleFundsResent = new Map<string, number>();
  const runStartSec = Math.floor(startWall / 1000);
  const buildTx = async (op: PlannedOp, row: Row): Promise<BenchTx> => {
    const j = op.sender;
    const base = { nonce: nonces[j]!, ...fee };
    if (op.opClass === "transfer") {
      return bench.sign(j, { to: bench.address((j + 1) % SENDERS), value: 1n, gas: op.intended === "invalid-reject" ? GAS.invalidReject : GAS.transfer, ...base });
    }
    if (op.opClass === "commitment") {
      const b = commitmentBatch(seed, op.batchIndex!, runStartSec);
      if (b.obsDropped !== b.plannedDropped) throw new Error(`bench: batch ${op.batchIndex} dropped ${b.obsDropped}, planned ${b.plannedDropped}`);
      row.obs_total = b.obsTotal;
      row.obs_dropped = b.obsDropped;
      const c = bench.anchorCall(instanceIds[op.instance]! as `0x${string}`, op.batchId!, b.root, b.count);
      return bench.sign(j, { ...c, gas: GAS.commitment, ...base });
    }
    const c = bench.manifestCall(instanceIds[op.instance]! as `0x${string}`, op.manifestHash!, op.version!);
    return bench.sign(j, { ...c, gas: GAS.call, ...base });
  };

  const sendOne = async (op: PlannedOp, phaseStartWall: number, phaseStartMono: number) => {
    const dueMono = phaseStartMono + op.dueOffsetMs;
    const wait = dueMono - performance.now();
    if (wait > 0) await sleep(wait);
    const row: Row = {
      run_id: runId, commit, profile: profile.name, chain_id: bench.chainId, rpc_label: rpcLabel, seed, phase: op.phase,
      op_index: op.opIndex, op_class: op.opClass, intended: op.intended, sender_index: op.sender, sender: bench.address(op.sender),
      t_due_unix_ms: phaseStartWall + op.dueOffsetMs, reorged: false,
    };
    const l: Live = { op, row, tSubmitMono: 0, accepted: false, block: null, done: false, share: 0, ownCalls: 0 };
    const tx = await buildTx(op, row);
    l.tx = tx;
    row.nonce = tx.nonce;
    row.tx_hash = tx.hash;
    row.tx_bytes = tx.bytes;
    byHash.set(tx.hash.toLowerCase(), l);
    l.tSubmitMono = performance.now();
    row.t_submit_unix_ms = Date.now();
    row.submit_lag_ms = Math.max(0, Math.round(l.tSubmitMono - dueMono));
    live.push(l);
    // C1: resend the same signed tx while the RPC is unreachable (a resend is idempotent), for up to 300 s.
    for (;;) {
      l.ownCalls++;
      const out = await bench.send(tx);
      const now = performance.now();
      if (out.kind === "accepted") {
        if (row.status !== "timeout") {
          row.accepted_ms = Math.round(now - l.tSubmitMono);
          row.status = "pending";
        }
        l.accepted = true;
        nonces[op.sender]!++;
        return;
      }
      if (out.kind === "refused") {
        if (out.errorClass === "funds") {
          // F1 on the Nitro testnode: a restarted sequencer can answer before it has caught up to the blocks we already
          // saw, and checks the sender's balance against that old state. The log line shows the node's own words.
          const [head, bal] = await Promise.all([bench.head(), bench.balance(op.sender)]);
          const cost = tx.gas * tx.maxFeePerGas + (op.opClass === "transfer" ? 1n : 0n);
          const v = fundsVerdict({ head, seen: lastSeen, balance: bal, cost });
          console.log(`bench: ${op.phase}: sender ${op.sender} nonce ${tx.nonce} refused "funds" (${out.detail}); node head ${head ?? "no answer"}, seen ${lastSeen}, balance ${bal ?? "no answer"} wei, max cost ${cost} wei: ${v}`);
          if (v !== "real" && now - l.tSubmitMono <= 300_000) {
            if (!l.staleFunds) staleFundsResent.set(op.phase, (staleFundsResent.get(op.phase) ?? 0) + 1);
            l.staleFunds = true;
            await sleep(500);
            continue;
          }
        }
        if (out.errorClass === "nonce") {
          // A resend after an outage (F1: the sequencer is the RPC) can be answered "nonce too low" because an earlier
          // send of this same signed tx landed and only its answer was lost. Then it is accepted, not rejected.
          if (await bench.known(tx.hash).catch(() => null)) {
            if (row.status !== "timeout") {
              row.accepted_ms = Math.round(now - l.tSubmitMono);
              row.status = "pending";
            }
            l.accepted = true;
            nonces[op.sender]!++;
            landedOnResend.set(op.phase, (landedOnResend.get(op.phase) ?? 0) + 1);
            return;
          }
          // Not on chain: resync the sender's nonce, so one refusal doesn't refuse every later op of this sender.
          nonces[op.sender] = await bench.nonce(op.sender).catch(() => nonces[op.sender]!);
        }
        row.status = "rejected";
        row.error_class = out.errorClass;
        row.tx_hash = "";
        byHash.delete(tx.hash.toLowerCase());
        l.done = true;
        return;
      }
      row.error_class = "rpc-unreachable";
      if (now - l.tSubmitMono > 300_000) {
        row.status = "error";
        l.done = true;
        nonces[op.sender] = await bench.nonce(op.sender).catch(() => nonces[op.sender]!);
        return;
      }
      await sleep(500);
    }
  };

  /** Runs ops; each sender sends its next op only after the previous one was accepted (§1.5). */
  const runOps = async (ops: PlannedOp[], stop?: () => boolean) => {
    const phaseStartWall = Date.now();
    const phaseStartMono = performance.now();
    await Promise.race([Promise.all(Array.from({ length: SENDERS }, async (_, j) => {
      for (const op of ops.filter((o) => o.sender === j)) {
        if (stop?.() || lg.error() !== null) return;
        await sendOne(op, phaseStartWall, phaseStartMono);
      }
    })), loopsFailed]);
  };

  const leftOpen: string[] = [];
  const waitSettled = async (label: string, capMs: number) => {
    const n = await Promise.race([settle(live, label, capMs, { now: () => performance.now(), sleep, log }), loopsFailed]);
    if (n > 0) leftOpen.push(`${label}: ${n}`);
  };

  const invalidCounter = { n: 0 };
  const batchCounter = { n: 0 };
  let next = 0;
  const failures: string[] = [];
  const faultResults: FaultResult[] = [];
  const rates: { phase: string; rate: number }[] = [];
  // Faults whose "down" was started and whose "up" has not finished: restored in the finally (FM-42 review).
  const downed = new Set<string>();
  try {
    const warm = planPhase(seed, next, "warmup", profile.warmupRate, { count: WARMUP_OPS }, invalidCounter, batchCounter);
    next += warm.length;
    log(`bench: warmup ${warm.length} ops`);
    await runOps(warm);
    for (const ph of profile.phases) {
      if (ph.kind === "steady") {
        const ops = planPhase(seed, next, ph.name, ph.rate, { perClass: ph.perClass }, invalidCounter, batchCounter);
        next += ops.length;
        rates.push({ phase: ph.name, rate: ph.rate });
        log(`bench: ${ph.name}: ${ops.length} ops at ${ph.rate} op/s`);
        await runOps(ops);
        continue;
      }
      // Faults start from a settled chain, so earlier phases' C3/C4 are not touched by an outage.
      await waitSettled(`before ${ph.name}`, SETTLE_CAP_MS.beforeFault);
      const r = await runFault(ph);
      faultResults.push(r);
      if (!r.injected) failures.push(`${ph.fault} not injected (${r.injected_detail})`);
    }
    await waitSettled("end", profile.endSettleCapMs ?? SETTLE_CAP_MS.end);
  } catch (e) {
    // A stopped poll loop: the run ends as failed, with what it has written so far (raw.csv, summary).
    if (lg.error() === null) throw e;
    failures.push(lg.error()!);
    log(lg.error()!);
  } finally {
    running = false;
    for (const f of [...downed]) {
      try {
        await inject(f, "up");
        log(`bench: ${f} restored after the run stopped early`);
      } catch (e) {
        log(restoreLine(f, e));
      }
    }
    await Promise.allSettled(loops);
    await gate.close();
  }

  async function runFault(ph: FaultPhase): Promise<FaultResult> {
    const maxOps = Math.ceil(((ph.beforeMs + ph.outageMs + ph.afterMaxMs) / 1000) * ph.rate);
    const ops = planPhase(seed, next, ph.name, ph.rate, { count: maxOps }, invalidCounter, batchCounter);
    next += ops.length;
    log(`bench: ${ph.name}: ${ph.beforeMs / 1000} s normal, ${ph.outageMs / 1000} s outage, then until recovered (max ${ph.afterMaxMs / 1000} s)`);
    let stopAt = Infinity;
    const sending = runOps(ops, () => Date.now() > stopAt);
    await sleep(ph.beforeMs);
    const how = await inject(ph.fault, "down");
    const start = Date.now();
    await sleep(ph.outageMs);
    await inject(ph.fault, "up");
    const end = Date.now();
    if (ph.fault === "F2") appendFileSync(marksFile, `${JSON.stringify({ fault: "F2", how, start_unix_ms: start, end_unix_ms: end })}\n`);
    stopAt = end + ph.afterMaxMs;
    const during = () => live.filter((l) => l.op.phase === ph.name && Number(l.row.t_submit_unix_ms) >= start && Number(l.row.t_submit_unix_ms) <= end && l.op.intended === "valid");
    while (Date.now() < stopAt) {
      const d = during();
      const maxBlock = Math.max(-1, ...d.map((l) => l.block ?? -1));
      const seenAll = d.every((l) => l.row.seen_unix_ms !== undefined);
      const safeOk = (ph.fault !== "F3" && ph.fault !== "F5b") || (obs.safeSamples.length > 0 && obs.safeSamples[obs.safeSamples.length - 1]![1] >= maxBlock);
      if (seenAll && safeOk) break;
      if (lg.error() !== null) await loopsFailed;
      await sleep(1000);
    }
    stopAt = Date.now();
    await sending;
    const rows = live.filter((l) => l.op.phase === ph.name).map((l) => l.row);
    // The CSV rows are finished later; the fault table uses what is known now plus the marks.
    const mark = readMarks().find((m) => m.fault === ph.fault);
    return faultResult(rows, mark, {
      newBlockTimes: obs.newBlockTimes, rpcOkTimes: obs.rpcOkTimes, safeSamples: obs.safeSamples,
      safeSeenAt: (n) => obs.safeSamples.find(([, s]) => s >= n)?.[0] ?? null,
    });
  }

  async function inject(fault: string, dir: "down" | "up"): Promise<string> {
    if (dir === "down") downed.add(fault);
    if (fault === "F2") {
      if (dir === "down") await gate.down(); else await gate.up();
      if (dir === "up") downed.delete(fault);
      return "rpc gate (src/adapter/rpc-gate.ts) closed";
    }
    const cmd = need(env, "FM_BENCH_FAULT_CMD");
    let out: string;
    try {
      out = execFileSync("bash", [cmd, fault, dir, marksFile], { encoding: "utf8", timeout: FAULT_CMD_TIMEOUT_MS, killSignal: "SIGKILL", stdio: ["ignore", "pipe", "inherit"] });
    } catch (e) {
      throw faultCmdError(e, fault, dir);
    }
    if (dir === "up") downed.delete(fault);
    return out.trim().split("\n").pop() ?? fault;
  }

  function readMarks(): FaultMark[] {
    if (!existsSync(marksFile)) return [];
    return readFileSync(marksFile, "utf8").split("\n").filter((x) => x.trim()).map((x) => JSON.parse(x) as FaultMark);
  }

  // ---- output -------------------------------------------------------------------------------------------------
  const openAtEnd = closeOpen(live);
  if (arb && obs.finalizedSamples.length === 0) log(`bench: ${c4Line(0)}`);
  for (const l of live) l.row.rpc_calls = l.ownCalls + Math.round(l.share);
  // Recompute fault tables from the finished rows (seen times, receipts).
  const finalFaults = faultResults.map((f) => {
    const rows = live.filter((l) => l.op.phase === `fault-${f.fault}`).map((l) => l.row);
    return faultResult(rows, readMarks().find((m) => m.fault === f.fault), {
      newBlockTimes: obs.newBlockTimes, rpcOkTimes: obs.rpcOkTimes, safeSamples: obs.safeSamples,
      safeSeenAt: (n) => obs.safeSamples.find(([, s]) => s >= n)?.[0] ?? null,
    });
  });
  const rows = live.map((l) => l.row).sort((a, b) => Number(a.op_index) - Number(b.op_index));
  writeFileSync(join(outDir, "raw.csv"), toCsv(rows));
  const times = [...blockTime.entries()].sort((a, b) => a[0] - b[0]);
  const l2BlockTime = times.length > 10 ? ((times[times.length - 1]![1] - times[0]![1]) / (times[times.length - 1]![0] - times[0]![0])).toFixed(2) : "not read";
  const header: SummaryHeader = {
    run_id: runId, profile: profile.name, chain_id: bench.chainId, rpc_label: rpcLabel, commit, seed,
    start_utc: new Date(startWall).toISOString(), end_utc: new Date().toISOString(),
    hardware: `${cpus().length} vCPU, ${Math.round(totalmem() / 2 ** 30)} GiB RAM`,
    software: `Node ${process.version}, viem ${viemVersion()}${env.FM_BENCH_IMAGES ? `, images: ${env.FM_BENCH_IMAGES}` : ""}`,
    parameters: {
      "L1 chain id": l1ChainId === null ? "none" : String(l1ChainId),
      "L2 block time (s, observed)": l2BlockTime,
      ...(ava ? avaParams(env, c2VsC3Line(avaPolls.n, avaPolls.ahead)) : arb ? { ...arbParams, "C4 (L1 finalized)": c4Line(obs.finalizedSamples.length) } : {
        "withdrawal window (proof maturity, dispute game finality)": l1Params?.withdrawal ?? "not read (A1: devnet L1 addresses not wired; named, never waited for)",
        "sequencing window": l1Params?.sequencingWindow ?? "not read",
      }),
      "funding": fundingLine,
      ...(publicNet ? {
        "faults": "none run (FM-36 op-sepolia profile: shared public network). F1 sequencer down and F3 batcher down: not reproducible on a public testnet (we don't operate them); F2 RPC down: not in the profile",
        "fee ceiling (maxFeePerGas never above)": `${feeCeil} wei`,
      } : {}),
      "ops left open by a settle cap (tracked on)": leftOpen.length ? leftOpen.join(", ") : "none",
      "resends answered \"nonce\" but already on chain (counted accepted)": landedOnResend.size ? [...landedOnResend].map(([p, k]) => `${p}: ${k}`).join(", ") : "none",
      "ops answered \"insufficient funds\" by a stale node (resent)": staleFundsResent.size ? [...staleFundsResent].map(([p, k]) => `${p}: ${k}`).join(", ") : "none",
      [`ops open at the end (no C4 in the run; error_class ${OPEN_AT_END}; C1/C2 timeouts not counted here)`]: String(openAtEnd),
    },
  };
  const f5bMark = faultResults.some((f) => f.fault === "F5b") ? readMarks().find((m) => m.fault === "F5b") : undefined;
  const summary = buildSummary(rows, header, rates, finalFaults, f5bMark);
  writeFileSync(join(outDir, "summary.json"), `${JSON.stringify(summary, (_, v) => (typeof v === "bigint" ? String(v) : v), 2)}\n`);
  writeFileSync(join(outDir, "summary.md"), summaryMarkdown(summary));
  const bad = summary.invalid.flatMap((i) => i.mismatches);
  if (bad.length) failures.push(`invalid ops not handled as planned: ${bad.slice(0, 5).join("; ")}`);
  const halted = summary.invalid.flatMap((i) => i.f5b_halted);
  if (halted.length) log(`bench: fault-F5b: ${halted.length} invalid ops sent during the halt got no outcome (an F5b result, §9.3): ${halted.slice(0, 5).join("; ")}`);
  const validErrors = rows.filter((r) => r.intended === "valid" && r.error_class !== OPEN_AT_END && (r.status === "rejected" || r.status === "reverted" || r.status === "error"));
  if (validErrors.length) failures.push(`${validErrors.length} valid ops ended rejected/reverted/error (${errorBreakdown(validErrors)})`);
  const n = rows.length;
  const line = failures.length
    ? `bench-a: FAILED (${profile.name}): ${failures.join("; ")}`
    : `bench-a: passed (${profile.name}): ${n} ops (${rows.filter((r) => r.phase !== "warmup" && r.intended === "valid").length} valid measured), ${finalFaults.length} faults injected${openAtEnd ? `, ${openAtEnd} open at the end` : ""}; raw.csv + summary in ${outDir.split("/").slice(-2).join("/")}`;
  return { status: failures.length ? "failed" : "passed", line, outDir };
}

/** "phase/status/error_class: n" per group, most first (review 2026-11-29 18:10: name what failed, never raw bodies). */
/**
 * An "insufficient funds" answer (FM-41 review 2026-11-29 20:10): `stale-head` when the node's latest block is below one
 * the runner already saw (a restarted node still catching up), `stale-state` when the node's own balance read says the
 * sender can pay, `no-answer` when either read got no answer (an outage: resend), else `real` (stays rejected).
 */
/** How long after a receipt fetch gave up the latest loop tries again (FM-42 review 04:10, fix 3). */
export const RECEIPT_RETRY_MS = 5000;

/**
 * Does an op need another receipt fetch? Only an accepted op with a block (seen, or re-found after a rejected block)
 * whose status is still `pending` (no receipt yet), when no fetch is running and none ran yet or the last one ended RECEIPT_RETRY_MS ago.
 */
export function receiptDue(o: { hasTx: boolean; block: number | null; status: unknown; busy: boolean; lastAt?: number }, now: number): boolean {
  return o.hasTx && o.block !== null && o.status === "pending" && !o.busy && (o.lastAt === undefined || now - o.lastAt >= RECEIPT_RETRY_MS);
}

/** The fault command's cap. devnet/avalanche-fault.sh bounds its own "down" (30 s) and "up" (75 s) paths below it. */
export const FAULT_CMD_TIMEOUT_MS = 120_000;

/** A failed or timed-out fault command as a safe `bench:` line (no output, paths or values of the command). */
export function faultCmdError(e: unknown, fault: string, dir: "down" | "up", timeoutMs = FAULT_CMD_TIMEOUT_MS): Error {
  const x = (e ?? {}) as { code?: unknown; signal?: unknown; status?: unknown };
  const safe = /^F[0-9]+b?$/.test(fault) ? fault : "fault";
  if (x.code === "ETIMEDOUT") return new Error(`bench: fault command ${safe} ${dir} timed out after ${Math.round(timeoutMs / 1000)} s`);
  if (typeof x.status === "number") return new Error(`bench: fault command ${safe} ${dir} failed (exit ${x.status})`);
  if (typeof x.signal === "string" && /^SIG[A-Z0-9]+$/.test(x.signal)) return new Error(`bench: fault command ${safe} ${dir} stopped by ${x.signal}`);
  return new Error(`bench: fault command ${safe} ${dir} failed`);
}

/**
 * The finally's line for a restore that threw (FM-42 review 2026-11-30 03:10). Exit 3 from devnet/avalanche-fault.sh
 * means it has no saved state for the fault: nothing was stopped, or an earlier "up" already restarted the nodes and
 * cleared it (e.g. that "up" finished but its caller timed out). Saying "not restored" there would be wrong.
 */
export function restoreLine(fault: string, e: unknown): string {
  const safe = /^F[0-9]+b?$/.test(fault) ? fault : "fault";
  const m = e instanceof Error && /^bench:/.test(e.message) ? e.message.replace(/^bench: /, "") : "error";
  if (m === `fault command ${safe} up failed (exit 3)`) return `bench: ${safe}: nothing to restore after the run stopped early (no saved fault state: never stopped, or its nodes were already restarted)`;
  return `bench: ${safe} not restored after the run stopped early (${m})`;
}

export function fundsVerdict(o: { head: number | null; seen: number; balance: bigint | null; cost: bigint }): "stale-head" | "stale-state" | "no-answer" | "real" {
  if (o.head === null || o.balance === null) return "no-answer";
  if (o.seen >= 0 && o.head < o.seen) return "stale-head";
  if (o.balance >= o.cost) return "stale-state";
  return "real";
}

export function errorBreakdown(rows: readonly Row[]): string {
  const by = new Map<string, number>();
  for (const r of rows) {
    const k = `${r.phase ?? "?"}/${r.status ?? "?"}/${r.error_class || "none"}`;
    by.set(k, (by.get(k) ?? 0) + 1);
  }
  return [...by].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([k, n]) => `${k}: ${n}`).join(", ");
}

function viemVersion(): string {
  // src/ (tests) or dist/src/ (npm run bench-a): look one and two levels up.
  for (const up of [[".."], ["..", ".."]]) {
    const f = join(import.meta.dirname, ...up, "node_modules", "viem", "package.json");
    if (existsSync(f)) return (JSON.parse(readFileSync(f, "utf8")) as { version: string }).version;
  }
  return "unknown";
}

async function main(): Promise<number> {
  const r = await runBench(process.env, (l) => console.log(l));
  console.log(r.line);
  return r.status === "passed" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e: unknown) => {
    const m = e instanceof Error ? e.message : String(e);
    console.log(`bench-a: FAILED: ${/^(bench|funder):/.test(m) ? m.split("\n")[0] : "error (details not shown)"}`);
    process.exit(1);
  });
}
