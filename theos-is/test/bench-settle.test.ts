// Benchmark A (FM-37): the runner's stop rules (src/bench/settle.ts). No chain, a fake clock. SIMULATED / PROTOTYPE.

import { describe, expect, it } from "vitest";
import { OPEN_AT_END, SEEN_WATCH_MS, c4Line, closeOpen, finishIfDone, loopGuard, waitSettled, type Settleable } from "../src/bench/settle.js";

const op = (row: Settleable["row"], tSubmitMono = 0): Settleable => ({ row, tSubmitMono, done: false });

describe("finishIfDone", () => {
  it("ends a never-accepted op (C1 timeout, never seen) after the seen-watch", () => {
    const l = op({ status: "timeout", timeout_clock: "C1" });
    finishIfDone(l, 60_000);
    expect(l.done).toBe(false);
    finishIfDone(l, SEEN_WATCH_MS + 1);
    expect(l.done).toBe(true);
  });

  it("ends a C1/C2 timeout as soon as its tx is seen", () => {
    const l = op({ status: "timeout", timeout_clock: "C2", seen_unix_ms: 1 });
    finishIfDone(l, 1_000);
    expect(l.done).toBe(true);
  });

  it("ends C3/C4 timeouts, rejected and error at once, and a success only at C4", () => {
    for (const row of [{ status: "timeout", timeout_clock: "C3" }, { status: "rejected" }, { status: "error" }] as const) {
      const l = op({ ...row });
      finishIfDone(l, 0);
      expect(l.done).toBe(true);
    }
    const s = op({ status: "success", safe_ms: 5 });
    finishIfDone(s, 0);
    expect(s.done).toBe(false);
    s.row.finalized_ms = 9;
    finishIfDone(s, 0);
    expect(s.done).toBe(true);
  });
});

describe("waitSettled", () => {
  const fake = () => {
    let t = 0;
    const lines: string[] = [];
    return { lines, deps: { now: () => t, sleep: async (ms: number) => { t += ms; }, log: (x: string) => lines.push(x) } };
  };

  it("returns at the cap with the open ops flagged, and a later wait skips them", async () => {
    const live = [op({ status: "pending" }), op({ status: "success" }), { ...op({ status: "rejected" }), done: true }];
    const f = fake();
    expect(await waitSettled(live, "before fault-F3", 120_000, f.deps)).toBe(2);
    expect(live.map((l) => l.unsettled)).toEqual(["before fault-F3", "before fault-F3", undefined]);
    expect(f.lines.at(-1)).toMatch(/cap of 2 min reached, 2 ops still open/);
    expect(await waitSettled(live, "end", 120_000, f.deps)).toBe(0);
  });

  it("returns as soon as everything is done", async () => {
    const l = op({ status: "success" });
    const f = fake();
    const p = waitSettled([l], "end", 600_000, { ...f.deps, sleep: async (ms) => { await f.deps.sleep(ms); l.done = true; } });
    expect(await p).toBe(0);
  });
});

describe("closeOpen", () => {
  it("keeps timeouts, makes pending an error, keeps success, and never invents a clock", () => {
    const t = op({ status: "timeout", timeout_clock: "C1" });
    const p = op({ status: "pending" });
    const s = op({ status: "success", safe_ms: 4 });
    const done = { ...op({ status: "success", finalized_ms: 3 }), done: true };
    expect(closeOpen([t, p, s, done])).toBe(2);
    expect([t, p, s, done].every((l) => l.done)).toBe(true);
    expect(t.row).toEqual({ status: "timeout", timeout_clock: "C1" });
    expect(p.row).toEqual({ status: "error", error_class: OPEN_AT_END });
    expect(s.row).toEqual({ status: "success", safe_ms: 4, error_class: OPEN_AT_END });
    expect(done.row.error_class).toBeUndefined();
  });
});

describe("loopGuard (FM-41 review note (c))", () => {
  it("turns a thrown loop into one bench: failure and keeps other errors' details out", async () => {
    const g = loopGuard();
    await g.guard("C3", Promise.reject(new Error("arb-clocks: batch 7 delivered 2 times on L1")));
    expect(g.error()).toBe("bench: the C3 loop stopped: arb-clocks: batch 7 delivered 2 times on L1");
    await expect(g.failed).rejects.toThrow("bench: the C3 loop stopped: arb-clocks: batch 7");
    await g.guard("C4", Promise.reject(new Error("fetch failed http://127.0.0.1:8547")));
    expect(g.error()).toContain("C3"); // the first failure is kept
    const h = loopGuard();
    await h.guard("latest", Promise.reject(new Error("fetch failed http://127.0.0.1:8547")));
    expect(h.error()).toBe("bench: the latest loop stopped: error (details not shown)");
  });

  it("stays quiet when every loop ends normally", async () => {
    const g = loopGuard();
    await g.guard("fee", Promise.resolve());
    expect(g.error()).toBeNull();
    const r = await Promise.race([g.failed.then(() => "failed", () => "failed"), new Promise((ok) => setTimeout(() => ok("open"), 20))]);
    expect(r).toBe("open");
  });
});

describe("c4Line (FM-41 review note (b))", () => {
  it("says C4 n/a with no finalized head and never makes one up", () => {
    expect(c4Line(0)).toMatch(/^C4 n\/a/);
    expect(c4Line(12)).toContain("12 samples");
  });
});
