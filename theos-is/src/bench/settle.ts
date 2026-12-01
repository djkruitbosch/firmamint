// Benchmark A (FM-37): when an op is finished, and the capped wait for open ops (docs/benchmark-a.md §2, §6.4).
// Pure helpers, so the runner's stop rules can be tested without a chain. SIMULATED / PROTOTYPE.

import type { Row } from "./stats.js";

/** A C1/C2 timeout keeps watching for its tx (seen_unix_ms, for the fault tables) for this long, then it is done. */
export const SEEN_WATCH_MS = 300_000;

/** Caps for the wait before a fault phase and at the end of the run (§6.4 time budget). */
export const SETTLE_CAP_MS = { beforeFault: 15 * 60_000, end: 20 * 60_000 } as const;

/** error_class of an op still short of C4 when the end cap is hit: it did not time out at a clock, the run stopped. */
export const OPEN_AT_END = "open-at-end";

export interface Settleable {
  row: Row;
  tSubmitMono: number;
  done: boolean;
  /** The settle wait whose cap this op outlived; it is still tracked, later waits skip it. */
  unsettled?: string;
}

/** Marks `l` done when no clock can still change for it. `nowMono` is performance.now(). */
export function finishIfDone(l: Settleable, nowMono: number): void {
  if (l.done) return;
  const s = l.row.status;
  if (s === "rejected" || s === "error") l.done = true;
  else if (s === "timeout") {
    const early = l.row.timeout_clock === "C1" || l.row.timeout_clock === "C2";
    l.done = !early || l.row.seen_unix_ms !== undefined || nowMono - l.tSubmitMono > SEEN_WATCH_MS;
  } else if (l.row.finalized_ms !== undefined && (s === "success" || s === "reverted")) l.done = true;
  // A C4 op with no receipt yet (still `pending`) stays open: the runner fetches its receipt again (FM-42 review 04:10:
  // before, such an op was marked done and kept `pending` past closeOpen()).
}

export interface SettleDeps {
  now: () => number;
  sleep: (ms: number) => Promise<unknown>;
  log: (line: string) => void;
}

/**
 * Waits until every op is done or was left open by an earlier cap, for at most `capMs`. At the cap it logs the count,
 * flags the open ops with `unsettled = label` (they stay tracked, so a late C3/C4 is still recorded) and returns.
 * Returns the number of ops it left open.
 */
export async function waitSettled(live: readonly Settleable[], label: string, capMs: number, deps: SettleDeps): Promise<number> {
  const start = deps.now();
  for (let i = 0; ; i++) {
    const open = live.filter((l) => !l.done && l.unsettled === undefined);
    if (open.length === 0) return 0;
    if (deps.now() - start >= capMs) {
      for (const l of open) l.unsettled = label;
      deps.log(`bench: ${label}: cap of ${Math.round(capMs / 60_000)} min reached, ${open.length} ops still open (tracked on, flagged in the summary)`);
      return open.length;
    }
    if (i % 60 === 0) deps.log(`bench: ${label}: waiting for ${open.length} ops to reach C4 or a timeout`);
    await deps.sleep(1000);
  }
}

/**
 * At the end of the run, for ops still open: a C1/C2 timeout stays a timeout (it only had no seen time yet); an op
 * still `pending` becomes `error`; a `success` / `reverted` op keeps its status. All but the timeouts get error_class
 * `open-at-end` (when they had none), and their missing clocks stay empty (never a made-up timeout). Returns how many.
 */
export function closeOpen(live: readonly Settleable[]): number {
  let n = 0;
  for (const l of live) {
    if (l.done) continue;
    l.done = true;
    if (l.row.status === "timeout") continue;
    if (l.row.status === "pending" || l.row.status === undefined) l.row.status = "error";
    if (!l.row.error_class) l.row.error_class = OPEN_AT_END;
    n++;
  }
  return n;
}

/**
 * FM-41 review note (c): a poll loop that throws must end the run as `failed`, not leave the phases waiting on clocks
 * that no longer move (up to the settle caps). `guard(name, loop)` catches the throw once; `failed` then rejects with
 * a `bench:` error the runner races against its phases. Only `arb-clocks:` / `ava-clocks:` / `bench:` messages are
 * passed on (they name batches and blocks); any other error is reported as "details not shown" (it may carry an RPC URL).
 */
export function loopGuard(): { guard: (name: string, loop: Promise<void>) => Promise<void>; failed: Promise<never>; error: () => string | null } {
  let err: string | null = null;
  let fail!: (e: Error) => void;
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  failed.catch(() => { /* raced by the runner; never an unhandled rejection */ });
  const guard = (name: string, loop: Promise<void>) => loop.catch((e: unknown) => {
    const m = e instanceof Error ? e.message : String(e);
    const shown = /^(arb-clocks|ava-clocks|bench):/.test(m) ? m.split("\n")[0]! : "error (details not shown)";
    if (err === null) {
      err = `bench: the ${name} loop stopped: ${shown}`;
      fail(new Error(err));
    }
  });
  return { guard, failed, error: () => err };
}

/** FM-41 review note (b): the C4 line of an A3 run; with no L1 finalized head in the run, C4 is `n/a`, never made up. */
export function c4Line(finalizedSamples: number): string {
  return finalizedSamples > 0
    ? `read from the L1 finalized head (${finalizedSamples} samples)`
    : "C4 n/a: the L1 gave no finalized head in the run; C4 timeouts in raw.csv are not a latency";
}
