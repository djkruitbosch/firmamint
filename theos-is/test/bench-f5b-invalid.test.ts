// Benchmark A (FM-42 review 2026-11-30 04:10): the invalid-op check per phase, the F5b halt exception, and an op that
// reaches C4 before its receipt. No chain. SIMULATED / PROTOTYPE.

import { describe, expect, it } from "vitest";
import { RECEIPT_RETRY_MS, receiptDue } from "../src/bench-run.js";
import { closeOpen, finishIfDone, type Settleable } from "../src/bench/settle.js";
import { invalidCheck, type Row } from "../src/bench/stats.js";

const halt = { start_unix_ms: 100_000, end_unix_ms: 160_000 };
const row = (op_index: number, phase: string, intended: string, status: string, t: number, extra: Partial<Row> = {}): Row =>
  ({ op_index, phase, intended, status, t_submit_unix_ms: t, ...extra }) as unknown as Row;

describe("invalidCheck (fix 1 and 2)", () => {
  it("names the phase and error class of every mismatch", () => {
    const [rej] = invalidCheck([row(7, "steady-5", "invalid-reject", "success", 1)]);
    expect(rej!.mismatches).toEqual(["op 7 (steady-5): success"]);
    const [, rev] = invalidCheck([row(9, "fault-F2", "invalid-revert", "error", 1, { error_class: "open-at-end" })]);
    expect(rev!.mismatches).toEqual(["op 9 (fault-F2): error (open-at-end)"]);
  });

  it("lists F5b invalid ops with no outcome inside the halt apart, and keeps them out of the mismatches", () => {
    const rows = [
      row(2556, "fault-F5b", "invalid-revert", "error", 133_000, { error_class: "open-at-end" }),
      row(2672, "fault-F5b", "invalid-reject", "timeout", 161_000),
      row(2700, "fault-F5b", "invalid-reject", "rejected", 170_000),
    ];
    const [rej, rev] = invalidCheck(rows, halt);
    expect(rej).toMatchObject({ planned: 2, handled: 1, mismatches: [], f5b_halted: ["op 2672 (fault-F5b): timeout"] });
    expect(rev).toMatchObject({ planned: 1, handled: 0, mismatches: [], f5b_halted: ["op 2556 (fault-F5b): error (open-at-end)"] });
  });

  it("stays strict: a wrong outcome in F5b, a no-outcome op outside the window, any other phase, or no F5b mark", () => {
    const wrong = row(1, "fault-F5b", "invalid-reject", "success", 120_000);
    const before = row(2, "fault-F5b", "invalid-reject", "timeout", 99_000);
    const after = row(3, "fault-F5b", "invalid-reject", "timeout", 160_000 + 180_001);
    const f5 = row(4, "fault-F5", "invalid-reject", "timeout", 120_000);
    const [rej] = invalidCheck([wrong, before, after, f5], halt);
    expect(rej!.f5b_halted).toEqual([]);
    expect(rej!.mismatches).toHaveLength(4);
    const [noMark] = invalidCheck([row(5, "fault-F5b", "invalid-reject", "timeout", 120_000)]);
    expect(noMark!.mismatches).toEqual(["op 5 (fault-F5b): timeout"]);
  });
});

describe("an op at C4 with no receipt yet (fix 3)", () => {
  it("is not done while pending, so closeOpen() never leaves it pending", () => {
    const l: Settleable = { row: { status: "pending", safe_ms: 5, finalized_ms: 5 }, tSubmitMono: 0, done: false };
    finishIfDone(l, 0);
    expect(l.done).toBe(false);
    closeOpen([l]);
    expect(l.row.status).toBe("error");
    const r: Settleable = { row: { status: "reverted", safe_ms: 5, finalized_ms: 5 }, tSubmitMono: 0, done: false };
    finishIfDone(r, 0);
    expect(r.done).toBe(true);
  });

  it("gets its receipt fetched again after a fetch gave up", () => {
    const o = { hasTx: true, block: 12, status: "pending", busy: false, lastAt: 1_000 };
    expect(receiptDue(o, 1_000 + RECEIPT_RETRY_MS - 1)).toBe(false);
    expect(receiptDue(o, 1_000 + RECEIPT_RETRY_MS)).toBe(true);
    expect(receiptDue({ ...o, lastAt: undefined }, 0)).toBe(true);
    expect(receiptDue({ ...o, busy: true }, 1e9)).toBe(false);
    expect(receiptDue({ ...o, block: null }, 1e9)).toBe(false);
    expect(receiptDue({ ...o, status: "reverted" }, 1e9)).toBe(false);
  });
});
