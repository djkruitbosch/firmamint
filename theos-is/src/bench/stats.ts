// Benchmark A statistics, CSV and summary (FM-37, method: docs/benchmark-a.md §3 and §6.3). SIMULATED / PROTOTYPE.
// Pure code: it works from the raw rows only, so the reviewer can rebuild the summary from raw.csv (§7 rule 2).
// Clocks are separate columns and are never added up, averaged together or merged into one "finality".

import { LIMITS_ARBITRUM_LOCAL } from "../adapter/arbitrum-clocks.js";
import { LIMITS_AVALANCHE_LOCAL, nodeFaultInjected, type NodeFaultMark } from "../adapter/avalanche-clocks.js";
import { DATA_LABEL } from "../label.js";

/**
 * §3.2 columns, in order; plus `seen_unix_ms` (FM-37 addition, see docs/benchmark-a.md §3.2) and the three Arbitrum
 * columns of §8.2 (`batch`, `l1_batch_block`, `l1_batch_tx`; FM-41), empty for every other profile.
 */
export const CSV_COLUMNS = [
  "run_id", "commit", "profile", "chain_id", "rpc_label", "seed", "phase", "op_index", "op_class", "intended",
  "sender_index", "sender", "nonce", "tx_hash", "tx_bytes", "t_due_unix_ms", "t_submit_unix_ms", "submit_lag_ms",
  "accepted_ms", "included_ms", "safe_ms", "finalized_ms", "l2_block", "l2_block_time", "status", "timeout_clock",
  "error_class", "reorged", "gas_used", "effective_gas_price_wei", "l2_fee_wei", "l1_fee_wei", "operator_fee_wei",
  "total_fee_wei", "obs_total", "obs_dropped", "rpc_calls", "seen_unix_ms", "batch", "l1_batch_block", "l1_batch_tx",
] as const;
export type Column = (typeof CSV_COLUMNS)[number];
export type Row = Partial<Record<Column, string | number | bigint | boolean | null>>;

export const CLOCKS = [
  { id: "C1", col: "accepted_ms", timeoutMs: 30_000 },
  { id: "C2", col: "included_ms", timeoutMs: 120_000 },
  { id: "C3", col: "safe_ms", timeoutMs: 30 * 60_000 },
  { id: "C4", col: "finalized_ms", timeoutMs: 60 * 60_000 },
] as const;

const cell = (v: Row[Column]): string => {
  if (v === undefined || v === null) return "";
  const s = String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

export function toCsv(rows: readonly Row[]): string {
  return [CSV_COLUMNS.join(","), ...rows.map((r) => CSV_COLUMNS.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}

/** Parses toCsv's output (no quoted newlines are ever written). */
export function fromCsv(text: string): Row[] {
  const lines = text.split("\n").filter((l) => l.length > 0);
  const head = lines[0]!.split(",") as Column[];
  return lines.slice(1).map((l) => {
    const vals: string[] = [];
    let cur = "";
    let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i]!;
      if (q) {
        if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch;
      } else if (ch === '"') q = true;
      else if (ch === ",") { vals.push(cur); cur = ""; } else cur += ch;
    }
    vals.push(cur);
    const r: Row = {};
    head.forEach((h, i) => { r[h] = vals[i] ?? ""; });
    return r;
  });
}

const num = (v: Row[Column]): number | null => (v === undefined || v === null || v === "" ? null : Number(v));
const big = (v: Row[Column]): bigint => (v === undefined || v === null || v === "" ? 0n : BigInt(String(v)));

/** Nearest rank: value at rank ceil(k/100 × n) of the sorted values. No interpolation. */
export function nearestRank(sorted: readonly number[], k: number): number {
  if (sorted.length === 0) throw new Error("nearestRank: no values");
  return sorted[Math.max(1, Math.ceil((k / 100) * sorted.length)) - 1]!;
}

export interface Cell { n: number; n_timeout: number; p50: string; p95: string; p99: string; max: string }

/** §3.1 for one clock over the given valid rows: timeouts push the upper percentiles to "> timeout". */
export function clockCell(rows: readonly Row[], clock: (typeof CLOCKS)[number]): Cell {
  const vals = rows.map((r) => num(r[clock.col])).filter((v): v is number => v !== null).sort((a, b) => a - b);
  const nTimeout = rows.filter((r) => r.status === "timeout" && timedOutAtOrBefore(String(r.timeout_clock ?? ""), clock.id)).length;
  const total = vals.length + nTimeout;
  const pct = (k: number, minN: number): string => {
    if (total < minN || total === 0) return "n too small";
    const rank = Math.max(1, Math.ceil((k / 100) * total));
    if (rank > vals.length) return `> ${clock.timeoutMs / 1000} s`;
    return String(vals[rank - 1]);
  };
  return {
    n: vals.length, n_timeout: nTimeout, p50: pct(50, 1), p95: pct(95, 20), p99: pct(99, 100),
    max: nTimeout > 0 ? `> ${clock.timeoutMs / 1000} s` : vals.length ? String(vals[vals.length - 1]) : "-",
  };
}

const ORDER = ["C1", "C2", "C3", "C4"];
function timedOutAtOrBefore(tc: string, clock: string): boolean {
  return tc !== "" && ORDER.indexOf(tc) <= ORDER.indexOf(clock);
}

/** One fault's marks; F5 / F5b (FM-42) also carry the fault script's observation (`observed_down`, `observed_detail`). */
export interface FaultMark extends NodeFaultMark { fault: string; how: string; start_unix_ms: number; end_unix_ms: number }

export interface PhaseRate { phase: string; offered: number; sustained: number | null; backlog_end: number; backlog_mid: number; verdict: string; runner_limited: boolean }

/** §3.3 item 3. Uses wall-clock C2 = t_submit_unix_ms + included_ms. */
export function phaseRate(rows: readonly Row[], phase: string, offered: number): PhaseRate {
  const ph = rows.filter((r) => r.phase === phase && r.intended === "valid");
  const sub = ph.map((r) => num(r.t_submit_unix_ms)!).filter((v) => v !== null);
  const inc = ph.filter((r) => num(r.included_ms) !== null).map((r) => num(r.t_submit_unix_ms)! + num(r.included_ms)!);
  const first = Math.min(...sub);
  const lastSubmit = Math.max(...sub);
  const lastInc = inc.length ? Math.max(...inc) : null;
  const sustained = lastInc !== null && lastInc > first ? inc.length / ((lastInc - first) / 1000) : null;
  const backlogAt = (t: number) => ph.filter((r) => num(r.t_submit_unix_ms)! <= t
    && (num(r.included_ms) === null || num(r.t_submit_unix_ms)! + num(r.included_ms)! > t)).length;
  const mid = first + (lastSubmit - first) / 2;
  const backlogMid = backlogAt(mid);
  const backlogEnd = backlogAt(lastSubmit);
  const lags = ph.map((r) => num(r.submit_lag_ms) ?? 0).sort((a, b) => a - b);
  const runnerLimited = lags.length > 0 && nearestRank(lags, 95) > 1000;
  const keptUp = sustained !== null && sustained >= 0.95 * offered && backlogEnd <= Math.max(backlogMid, Math.ceil(offered * 2));
  return {
    phase, offered, sustained: sustained === null ? null : Math.round(sustained * 100) / 100, backlog_end: backlogEnd,
    backlog_mid: backlogMid, verdict: keptUp ? "kept up" : "saturated", runner_limited: runnerLimited,
  };
}

export interface FaultResult {
  fault: string; how: string; injected: boolean; injected_detail: string;
  during: Record<string, string>; rpc_answer: string;
  t_first_block_ms: number | null; t_recover_included_ms: number | null; t_recover_safe_ms: number | null;
  lost: number; duplicated: number; order_ok: boolean; recovered: boolean;
}

export interface FaultObservations {
  /** Wall-clock times the runner saw a new L2 block (latest head moved). */
  newBlockTimes: readonly number[];
  /** Wall-clock times of successful RPC answers. */
  rpcOkTimes: readonly number[];
  /** [wall time, safe head number] samples. */
  safeSamples: readonly (readonly [number, number])[];
  /** Times (wall) at which each L2 block number was first seen as safe. */
  safeSeenAt: (block: number) => number | null;
}

/** Grace after the fault start before "nothing moves" is checked (ops and batches already in flight). */
export const FAULT_GRACE_MS: Record<string, number> = { F1: 5_000, F2: 2_000, F3: 30_000, F5: 5_000, F5b: 5_000 };
const RECOVERY_WINDOW_MS = 180_000;

/** §6.3 for one fault, from the rows of its phase, its marks and what the runner observed. */
export function faultResult(rows: readonly Row[], mark: FaultMark | undefined, obs: FaultObservations): FaultResult {
  const phase = rows.length ? String(rows[0]!.phase) : "";
  const fault = phase.replace("fault-", "");
  const base: FaultResult = {
    fault, how: mark?.how ?? "no mark", injected: false, injected_detail: "no start/end mark in faults.jsonl", during: {},
    rpc_answer: "-", t_first_block_ms: null, t_recover_included_ms: null, t_recover_safe_ms: null, lost: 0, duplicated: 0,
    order_ok: true, recovered: false,
  };
  if (!mark || !(mark.end_unix_ms > mark.start_unix_ms)) return base;
  const s = mark.start_unix_ms + (FAULT_GRACE_MS[fault] ?? 5000);
  const e = mark.end_unix_ms;
  const inWin = (t: number) => t >= s && t <= e;
  if (fault === "F1") {
    const moved = obs.newBlockTimes.filter(inWin).length;
    base.injected = moved === 0;
    base.injected_detail = `${moved} new L2 blocks seen during the outage (after ${FAULT_GRACE_MS.F1! / 1000} s grace)`;
  } else if (fault === "F2") {
    const ok = obs.rpcOkTimes.filter(inWin).length;
    base.injected = ok === 0;
    base.injected_detail = `${ok} RPC answers during the outage`;
  } else if (fault === "F3") {
    const samples = obs.safeSamples.filter(([t]) => inWin(t)).map(([, n]) => n);
    const moved = samples.length > 1 ? Math.max(...samples) - Math.min(...samples) : 0;
    base.injected = samples.length > 1 && moved === 0;
    base.injected_detail = `safe head moved ${moved} blocks during the outage (${samples.length} samples, after ${FAULT_GRACE_MS.F3! / 1000} s grace)`;
  } else if (fault === "F5" || fault === "F5b") {
    // §9.3: from the fault script's observation (stopped nodes' ports closed, gone from the RPC node's peers), never assumed.
    const o = nodeFaultInjected(mark);
    base.injected = o.injected;
    base.injected_detail = o.detail;
  }
  const valid = rows.filter((r) => r.intended === "valid");
  const sub = (r: Row) => num(r.t_submit_unix_ms)!;
  const at = (r: Row, col: Column) => (num(r[col]) === null ? null : sub(r) + num(r[col])!);
  const duringRows = valid.filter((r) => sub(r) >= mark.start_unix_ms && sub(r) <= e);
  for (const c of CLOCKS) {
    const reached = duringRows.map((r) => at(r, c.col));
    const inside = reached.filter((t) => t !== null && t <= e).length;
    const after = reached.filter((t) => t !== null && t > e).length;
    base.during[c.id] = duringRows.length === 0 ? "-" : inside > 0 && after === 0 ? "works" : inside === 0 && after === 0 ? "stops" : inside === 0 ? "queues" : "works (partly queued)";
  }
  const c1 = duringRows.map((r) => String(r.error_class ?? ""));
  base.rpc_answer = c1.some((x) => x === "rpc-unreachable") ? "unreachable" : c1.some((x) => x === "rpc-refused") ? "refused" : "accepted";
  if (fault === "F1") {
    const first = obs.newBlockTimes.find((t) => t > e);
    base.t_first_block_ms = first === undefined ? null : first - e;
  }
  // Included at all (seen_unix_ms), also after a clock timeout: an op is lost only if never seen within the window.
  const seen = duringRows.map((r) => num(r.seen_unix_ms));
  base.lost = seen.filter((t) => t === null || t > e + RECOVERY_WINDOW_MS).length;
  const ok = seen.filter((t): t is number => t !== null);
  base.t_recover_included_ms = duringRows.length && base.lost === 0 ? Math.max(0, Math.max(...ok) - e) : null;
  const maxBlock = Math.max(-1, ...duringRows.map((r) => num(r.l2_block) ?? -1));
  const safeAt = maxBlock >= 0 ? obs.safeSeenAt(maxBlock) : null;
  base.t_recover_safe_ms = safeAt === null ? null : Math.max(0, safeAt - e);
  const hashes = valid.map((r) => String(r.tx_hash ?? "")).filter((h) => h);
  base.duplicated = hashes.length - new Set(hashes).size;
  const bySender = new Map<string, Row[]>();
  for (const r of rows) if (num(r.l2_block) !== null) bySender.set(String(r.sender), [...(bySender.get(String(r.sender)) ?? []), r]);
  base.order_ok = [...bySender.values()].every((rs) => {
    const byNonce = [...rs].sort((a, b) => num(a.nonce)! - num(b.nonce)!);
    return byNonce.every((r, i) => i === 0 || num(r.l2_block)! >= num(byNonce[i - 1]!.l2_block)!);
  });
  // F3, and F5b (quorum lost: acceptance halts, §9.3), recover when the safe / accepted head passes the outage's ops.
  const t = fault === "F3" || fault === "F5b" ? base.t_recover_safe_ms : base.t_recover_included_ms;
  base.recovered = base.lost === 0 && base.duplicated === 0 && base.order_ok && t !== null && t <= RECOVERY_WINDOW_MS;
  return base;
}

export interface InvalidCheck {
  kind: string; planned: number; handled: number; mismatches: string[];
  /** F5b only (§9.3): invalid ops sent while acceptance was halted that never got an outcome; an F5b result, not a mismatch. */
  f5b_halted: string[];
}

/** The F5b halt window for the invalid-op check: from the "down" mark to the recovery window after the "up" mark. */
export interface HaltWindow { start_unix_ms: number; end_unix_ms: number }

/** Statuses that mean "no outcome yet" (the chain did not decide), as opposed to a wrong outcome. */
const NO_OUTCOME = new Set(["timeout", "error", "pending"]);

const opLine = (r: Row) => `op ${r.op_index} (${r.phase}): ${r.status}${r.error_class ? ` (${r.error_class})` : ""}`;

/**
 * Each invalid op must end as planned (reject → `rejected`, revert → `reverted`). The one exception (FM-42 review
 * 04:10, §9.3): an invalid op of phase `fault-F5b` sent inside the halt (`f5b` window, up to the 180 s recovery window
 * after the restart) that ends with no outcome (timeout / error) is listed in `f5b_halted`. A wrong outcome there, and
 * any mismatch in any other phase, stays a mismatch.
 */
export function invalidCheck(rows: readonly Row[], f5b?: HaltWindow): InvalidCheck[] {
  const want: Record<string, string> = { "invalid-reject": "rejected", "invalid-revert": "reverted" };
  const inHalt = (r: Row) => {
    if (!f5b || r.phase !== "fault-F5b") return false;
    const t = num(r.t_submit_unix_ms);
    return t !== null && t >= f5b.start_unix_ms && t <= f5b.end_unix_ms + RECOVERY_WINDOW_MS && NO_OUTCOME.has(String(r.status));
  };
  return Object.entries(want).map(([kind, status]) => {
    const rs = rows.filter((r) => r.intended === kind);
    const off = rs.filter((r) => r.status !== status);
    const halted = off.filter(inHalt);
    const bad = off.filter((r) => !inHalt(r));
    return { kind, planned: rs.length, handled: rs.length - off.length, mismatches: bad.map(opLine), f5b_halted: halted.map(opLine) };
  });
}

export interface FeeLine { op_class: string; n: number; p50_total_wei: string; mean_total_wei: string; mean_l2_wei: string; mean_l1_wei: string; mean_operator_wei: string }

export function feeLines(rows: readonly Row[]): FeeLine[] {
  // Useful ops = valid, measured (not warm-up), with a receipt (also a valid op that timed out at a later clock).
  const useful = rows.filter((r) => r.phase !== "warmup" && r.intended === "valid" && (r.status === "success" || r.status === "timeout"));
  return ["commitment", "transfer", "call", "all"].map((c) => {
    const rs = useful.filter((r) => c === "all" || r.op_class === c).filter((r) => big(r.gas_used) > 0n);
    const tot = rs.map((r) => big(r.total_fee_wei)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const mean = (col: Column) => (rs.length ? String(rs.reduce((s, r) => s + big(r[col]), 0n) / BigInt(rs.length)) : "-");
    return {
      op_class: c, n: rs.length, p50_total_wei: tot.length ? String(tot[Math.ceil(0.5 * tot.length) - 1]) : "-",
      mean_total_wei: mean("total_fee_wei"), mean_l2_wei: mean("l2_fee_wei"), mean_l1_wei: mean("l1_fee_wei"),
      mean_operator_wei: mean("operator_fee_wei"),
    };
  });
}

export interface SummaryHeader {
  run_id: string; profile: string; chain_id: number; rpc_label: string; commit: string; seed: string; start_utc: string;
  end_utc: string; hardware: string; software: string; parameters: Record<string, string>;
}

export interface Summary {
  schema: "firmamint.bench-a-summary/v0"; data_label: typeof DATA_LABEL; header: SummaryHeader;
  latency: { phase: string; op_class: string; clocks: Record<string, Cell> }[];
  rates: PhaseRate[]; invalid: InvalidCheck[]; fees: FeeLine[]; cost_per_1000_useful_wei: string;
  faults: FaultResult[]; reorgs: string[]; obs_check: string; limits: string[];
}

export const LIMITS = [
  "The devnet is ours: one sequencer, one batcher, block times we chose (L2 2 s, L1 6 s), a CI runner as hardware, all roles held by us. It proves code and mechanism, not decentralisation or production performance.",
  "Fees are testnet fees in testnet ETH: they show the fee structure, not a price.",
  "L1 \"finalized\" on the devnet is the devnet beacon chain's finality, not a production guarantee; the withdrawal window is named, never measured.",
  "Polling sets the clock resolution (C2 250 ms, C3 1 s, C4 2 s, plus an RPC round trip). All RPC traffic goes through the local RPC gate (needed for F2), which adds a local hop to every clock.",
  "p99 with n < 1,000 is close to the max (with n = 100 it is the second-largest value).",
  "Faults F4, F7, F8 are not run; F5 does not apply to the OP Stack (docs/benchmark-a.md §6.1).",
  "No numeric winner: one run, one setup (docs/benchmark-a.md §7).",
];

/** A2 (FM-38, FM-39): the limits of a run on OP Sepolia, from docs/benchmark-a.md §6.5 "What a public testnet can't show". */
export const LIMITS_OP_SEPOLIA = [
  "OP Sepolia is a shared public testnet we don't operate: its sequencer, batcher, block times and hardware are not ours, and other traffic shares the chain. The run shows OP Sepolia at that time, not decentralisation or production performance.",
  "F1 (sequencer down) and F3 (batcher down) are not reproducible: we don't operate them. F2 (RPC down) is not in the profile. No faults are injected on a shared public network.",
  "No load test: one phase (steady-1) at 1 op/s, so no sustained throughput above 1 op/s.",
  "Fees are OP Sepolia's at the time of the run, in testnet ETH: they show the fee structure, not OP Mainnet's fees or ours, and not a price.",
  "L1 \"finalized\" is Sepolia's finality, a testnet's, not a production guarantee; the withdrawal window is read from the pinned SystemConfig and named, never measured.",
  "Polling sets the clock resolution (C2 250 ms, C3 1 s, C4 2 s, plus an RPC round trip to the provider). All RPC traffic goes through the local RPC gate, which adds a local hop to every clock.",
  "n ≤ 100 per class: p99 is close to the max (with n = 100 it is the second-largest value).",
  "No numeric winner: one run, one setup (docs/benchmark-a.md §7).",
];

/** The summary heading and limits per profile; every profile other than op-sepolia and arbitrum-local keeps the A1 text. */
export function summaryHeading(profile: string): string {
  if (profile === "op-sepolia") return `Benchmark A2: OP Sepolia baseline (${profile}, FM-38, ${DATA_LABEL})`;
  if (profile === "arbitrum-local") return `Benchmark A3: Arbitrum Nitro on a local testnode, Rollup with Ethereum DA (${profile}, FM-41, ${DATA_LABEL})`;
  if (profile === "avalanche-local") return `Benchmark A4: Avalanche L1 (Subnet-EVM) on a local network, 5 validators (${profile}, FM-42, ${DATA_LABEL})`;
  return `Benchmark A1: OP Stack baseline (${profile}, FM-37, ${DATA_LABEL})`;
}

export function limitsFor(profile: string): string[] {
  if (profile === "arbitrum-local") return [...LIMITS_ARBITRUM_LOCAL];
  if (profile === "avalanche-local") return [...LIMITS_AVALANCHE_LOCAL];
  return [...(profile === "op-sepolia" ? LIMITS_OP_SEPOLIA : LIMITS)];
}

/**
 * C2 / C3 / C4 column labels: Arbitrum's own (§8.2: never "safe" for Arbitrum), Avalanche's own (§9.2: C3 = C4 accepted,
 * same event); the OP labels for every other profile.
 */
export function clockLabels(profile: string): { c2: string; c3: string; c4: string } {
  if (profile === "arbitrum-local") return { c2: "C2 included", c3: "C3 batch posted on L1", c4: "C4 L1 finalized for that batch" };
  if (profile === "avalanche-local") {
    return { c2: "C2 included (preferred block)", c3: "C3 accepted (Snowman finality)", c4: "C4 = C3 (same event, by definition)" };
  }
  return { c2: "C2 included", c3: "C3 safe", c4: "C4 finalized" };
}

export function buildSummary(
  rows: readonly Row[], header: SummaryHeader, rates: readonly { phase: string; rate: number }[], faults: FaultResult[],
  f5b?: HaltWindow,
): Summary {
  const measured = rows.filter((r) => r.phase !== "warmup");
  const phases = [...new Set(measured.map((r) => String(r.phase)))];
  const latency: Summary["latency"] = [];
  for (const p of phases) {
    for (const c of ["commitment", "transfer", "call", "all"]) {
      const rs = measured.filter((r) => r.phase === p && r.intended === "valid" && (c === "all" || r.op_class === c));
      if (!rs.length) continue;
      latency.push({ phase: p, op_class: c, clocks: Object.fromEntries(CLOCKS.map((k) => [k.id, clockCell(rs, k)])) });
    }
  }
  const fees = feeLines(rows);
  const all = fees.find((f) => f.op_class === "all")!;
  const commits = rows.filter((r) => r.op_class === "commitment" && r.obs_total !== undefined && r.obs_total !== "");
  const obsBad = commits.filter((r) => num(r.obs_dropped) === null).length;
  return {
    schema: "firmamint.bench-a-summary/v0", data_label: DATA_LABEL, header,
    latency,
    rates: rates.map((r) => phaseRate(rows, r.phase, r.rate)),
    invalid: invalidCheck(measured, f5b),
    fees,
    cost_per_1000_useful_wei: all.mean_total_wei === "-" ? "-" : String(BigInt(all.mean_total_wei) * 1000n),
    faults,
    reorgs: rows.filter((r) => String(r.reorged) === "true").map((r) => `op ${r.op_index} (${r.tx_hash}) final block ${r.l2_block}`),
    obs_check: `${commits.length} commitments, ${commits.reduce((s, r) => s + (num(r.obs_dropped) ?? 0), 0)} observations dropped${obsBad ? `, ${obsBad} without a count` : ""}`,
    limits: limitsFor(header.profile),
  };
}

export function summaryMarkdown(s: Summary): string {
  const h = s.header;
  const L: string[] = [];
  L.push(`### ${summaryHeading(h.profile)}`, "");
  L.push(`Run \`${h.run_id}\` · chain ${h.chain_id} · rpc \`${h.rpc_label}\` · commit \`${h.commit.slice(0, 7)}\` · seed \`${h.seed.slice(0, 10)}…\``);
  L.push(`${h.start_utc} → ${h.end_utc} · hardware: ${h.hardware} · ${h.software}`, "");
  L.push("Parameters: " + Object.entries(h.parameters).map(([k, v]) => `${k} = ${v}`).join("; "), "");
  L.push("**Latency per clock (ms from t_submit; nearest rank; each clock its own n; never merged)**", "");
  const lab = clockLabels(h.profile);
  L.push(`| phase | class | C1 accepted n / p50 / p95 / p99 / max | ${lab.c2} | ${lab.c3} | ${lab.c4} |`, "|---|---|---|---|---|---|");
  const fmt = (c: Cell) => `${c.n}${c.n_timeout ? ` (+${c.n_timeout} timeout)` : ""} / ${c.p50} / ${c.p95} / ${c.p99} / ${c.max}`;
  for (const l of s.latency) L.push(`| ${l.phase} | ${l.op_class} | ${["C1", "C2", "C3", "C4"].map((k) => fmt(l.clocks[k]!)).join(" | ")} |`);
  L.push("", "p99 with n < 1,000 is close to the max. `n too small`: p95 needs n ≥ 20, p99 n ≥ 100.", "");
  if (s.rates.length) {
    L.push("**Throughput per phase**", "", "| phase | offered op/s | sustained op/s (to C2) | backlog mid / end | verdict |", "|---|---|---|---|---|");
    for (const r of s.rates) L.push(`| ${r.phase} | ${r.offered} | ${r.sustained ?? "-"} | ${r.backlog_mid} / ${r.backlog_end} | ${r.verdict}${r.runner_limited ? " (runner-limited)" : ""} |`);
    L.push("");
  }
  L.push("**Invalid operations (1 %, on purpose)**", "", "| kind | planned | handled correctly | mismatches |", "|---|---|---|---|");
  for (const i of s.invalid) L.push(`| ${i.kind} | ${i.planned} | ${i.handled} | ${i.mismatches.join("; ") || "none"} |`);
  const halted = s.invalid.flatMap((i) => i.f5b_halted.map((x) => `${x} [${i.kind}]`));
  if (halted.length) L.push("", `Invalid ops sent during the F5b halt with no outcome (an F5b fault result, §9.3, not a mismatch): ${halted.join("; ")}.`);
  L.push("", `Observations: ${s.obs_check}.`, "");
  L.push("**Fees (testnet wei, useful ops; structure, not a price)**", "", "| class | n | p50 total | mean total | mean L2 exec | mean L1 data | mean operator |", "|---|---|---|---|---|---|---|");
  for (const f of s.fees) L.push(`| ${f.op_class} | ${f.n} | ${f.p50_total_wei} | ${f.mean_total_wei} | ${f.mean_l2_wei} | ${f.mean_l1_wei} | ${f.mean_operator_wei} |`);
  L.push("", `Variable fee per 1,000 useful operations (workload mix, MEASURED, testnet wei): ${s.cost_per_1000_useful_wei}. Fixed lines (hosting, RPC, on-call) are ASSUMPTIONS for A5, not in this number.`, "");
  if (s.faults.length) {
    L.push("**Faults (W6), injected on the devnet**", "", "| fault | how | injected | C1 / C2 / C3 / C4 during | RPC answered | first block | recover included | recover safe | lost | dup | order | recovered |", "|---|---|---|---|---|---|---|---|---|---|---|---|");
    const ms = (v: number | null) => (v === null ? "-" : `${(v / 1000).toFixed(1)} s`);
    for (const f of s.faults) {
      L.push(`| ${f.fault} | ${f.how} | ${f.injected ? "yes" : "NO"} (${f.injected_detail}) | ${["C1", "C2", "C3", "C4"].map((k) => f.during[k] ?? "-").join(" / ")} | ${f.rpc_answer} | ${ms(f.t_first_block_ms)} | ${ms(f.t_recover_included_ms)} | ${ms(f.t_recover_safe_ms)} | ${f.lost} | ${f.duplicated} | ${f.order_ok ? "ok" : "NO"} | ${f.recovered ? "yes" : "no"} |`);
    }
    L.push("");
  }
  L.push(`Reorgs: ${s.reorgs.length ? s.reorgs.join("; ") : "none seen"}.`, "", "**Limits**", "");
  for (const l of s.limits) L.push(`- ${l}`);
  return L.join("\n") + "\n";
}
