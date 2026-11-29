// FM-18 (docs/plan.md milestone step 2; exit criteria E3 logic, E5, E8): the anchoring loop per instance.
// SIMULATED / PROTOTYPE: made-up instances and traces, LocalAdapter behind a stub that can play "chain down"
// (no network), a controllable instance clock; work directories under theos-is/.work-anchor-* (git-ignored).
// The real outage test on the local OP devnet is FM-23.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ANCHOR_QUEUE_FILE, AnchorLoop, ChainError, Instance, LocalAdapter, loopBatchId, type ChainAdapter,
} from "../src/index.js";
import { sampleDraft } from "./fixtures.js";

const THEOS = join(import.meta.dirname, "..");

/** A controllable instance clock. */
class Clock {
  t: number;
  constructor(iso: string) {
    this.t = Date.parse(iso);
  }
  now = (): Date => new Date(this.t);
  advance(ms: number): void {
    this.t += ms;
  }
}

/**
 * A ChainAdapter stub in front of a real LocalAdapter: while `down`, every chain call throws a plain Error (an RPC
 * outage, not a refusal). `loseNextAnswer`: the next anchorBatch reaches the chain but its answer is lost.
 */
class FlakyChain {
  down = false;
  loseNextAnswer = false;
  anchorCalls = 0;
  readonly adapter: ChainAdapter;
  constructor(readonly inner: LocalAdapter) {
    this.adapter = new Proxy(inner, {
      get: (target, prop, recv) => {
        const v = Reflect.get(target, prop, recv);
        if (typeof v !== "function" || prop === "instanceIdFor") return typeof v === "function" ? v.bind(target) : v;
        return async (...args: unknown[]) => {
          if (prop === "anchorBatch") this.anchorCalls++;
          if (this.down) throw new Error("SIMULATED outage: RPC unreachable");
          const out = await (v as (...a: unknown[]) => Promise<unknown>).apply(target, args);
          if (prop === "anchorBatch" && this.loseNextAnswer) {
            this.loseNextAnswer = false;
            throw new Error("SIMULATED outage: answer lost after send");
          }
          return out;
        };
      },
    });
  }
}

const MIN = 60_000;
const HOUR = 60 * MIN;

describe("anchoring loop per instance (FM-18)", () => {
  let root: string;
  let flaky: FlakyChain;
  let clock: Clock;
  let A: Instance;
  let B: Instance;

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-anchor-"));
    flaky = new FlakyChain(new LocalAdapter());
    clock = new Clock("2026-11-25T00:00:00.000Z");
    const connect = async () => flaky.adapter;
    A = await Instance.create({
      root, connect, name: "Instance A", agentRole: "steward-agent", dataTypes: ["water-readings"],
      anchorEvery: 12, clock: clock.now,
    });
    B = await Instance.create({
      root, connect, name: "Instance B", agentRole: "ledger-agent", dataTypes: ["harvest-logs"], clock: clock.now,
    });
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("batch ids are monotonic and sort in anchoring order", () => {
    expect([1, 2, 10, 999999].map(loopBatchId)).toEqual(["b000001", "b000002", "b000010", "b999999"]);
    expect([loopBatchId(10), loopBatchId(9)].sort()).toEqual([loopBatchId(9), loopBatchId(10)]);
    expect(() => loopBatchId(0)).toThrow();
  });

  it("anchors every N traces with the instance's own key, and every trace verifies (E5)", async () => {
    for (let i = 0; i < 25; i++) {
      clock.advance(MIN);
      A.record(sampleDraft(i, { actor_did: A.agentDid, occurred_at: undefined }));
    }
    await A.anchoring.idle();
    expect(A.anchoring.anchored()).toEqual(["b000001", "b000002"]);
    expect(A.anchoring.unsealed()).toHaveLength(1);
    expect(A.traces.rows()[0]!.occurred_at).toBe("2026-11-25T00:01:00.000Z"); // the instance clock
    const res = await A.anchor();
    expect(res).toEqual({ batchId: "b000003", root: expect.any(String), count: 1, anchored: true });
    for (const r of A.traces.rows()) expect(await A.verifyTraceOnChain(A.traces.get(r.trace_id)!)).toBe(true);
    for (const id of ["b000001", "b000002", "b000003"]) {
      expect((await flaky.inner.getAnchor(A.id, id))?.count).toBe(id === "b000003" ? 1 : 12);
    }
    expect(await A.anchor()).toBeNull(); // nothing new: no empty batch
  });

  it("a changed or foreign trace does not verify", async () => {
    const r = A.traces.get(A.traces.rows()[0]!.trace_id)!;
    expect(await A.verifyTraceOnChain({ ...r, action: "log-other" })).toBe(false);
    expect(await B.verifyTraceOnChain(r)).toBe(false);
    const fresh = B.record(sampleDraft(0, { actor_did: B.agentDid }));
    expect(await B.verifyTraceOnChain(B.traces.get(fresh.trace_id)!)).toBe(false); // not anchored yet
    expect(await B.anchor()).toMatchObject({ batchId: "b000001", count: 1, anchored: true });
    expect(await B.verifyTraceOnChain(B.traces.get(fresh.trace_id)!)).toBe(true);
  });

  it("A's anchor key can't anchor for B (E8): refused, and B's batch stays queued", async () => {
    B.record(sampleDraft(1, { actor_did: B.agentDid }));
    const scratch = mkdtempSync(join(THEOS, ".work-anchor-e8-"));
    try {
      const wrong = new AnchorLoop({
        store: B.traces, chain: flaky.adapter, anchorKey: A.anchorKey, queueFile: join(scratch, ANCHOR_QUEUE_FILE),
      });
      expect(wrong.seal()?.batch_id).toBe("b000001");
      await expect(wrong.flush()).rejects.toMatchObject({ code: "NotAnchorKey" });
      expect(wrong.queued().map((b) => b.batch_id)).toEqual(["b000001"]);
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
    expect(await flaky.inner.getAnchor(B.id, "b000002")).toBeNull();
    expect(await B.anchor()).toMatchObject({ batchId: "b000002", anchored: true });
  });

  it("anchor, outage, flush, verify all: 24 hours of instance time without the chain, then in order, nothing lost or doubled (E3 logic)", async () => {
    const before = A.anchoring.anchored().length;
    const tracesBefore = A.traces.size;
    const callsBefore = flaky.anchorCalls;
    flaky.down = true;
    const start = clock.t;
    // One trace every 5 minutes for 24 hours: 288 traces, a batch sealed every 12 (every hour).
    let n = 0;
    while (clock.t - start < 24 * HOUR) {
      clock.advance(5 * MIN);
      A.record(sampleDraft(n++, { actor_did: A.agentDid, occurred_at: undefined }));
      if (n % 12 === 0) await A.anchoring.idle(); // let the background flush try (and fail) each hour
    }
    expect(clock.t - start).toBe(24 * HOUR);
    expect(n).toBe(288);
    // The instance kept working: every trace stored, the hash chain whole.
    expect(A.traces.size).toBe(tracesBefore + 288);
    expect(A.readStoredTraces()).toHaveLength(A.traces.size);
    expect(A.traces.verifyChain()).toBe(true);
    // 24 batches queued on disk, none anchored, every send attempt failed as an outage (no refusal).
    const queued = A.anchoring.queued().map((b) => b.batch_id);
    expect(queued).toEqual(Array.from({ length: 24 }, (_, i) => loopBatchId(before + 1 + i)));
    expect(A.anchoring.anchored()).toHaveLength(before);
    expect(A.anchoring.lastError).toBeNull();
    expect(flaky.anchorCalls - callsBefore).toBe(24);
    const manual = await A.anchor();
    expect(manual).toBeNull(); // nothing unsealed; still down
    const file = readFileSync(join(A.dir, ANCHOR_QUEUE_FILE), "utf8");
    expect(file).not.toMatch(/subject_hash|actor_did|private/); // ids, leaf hashes and roots only

    // A restarted loop on the same directory sees the same queue.
    const restarted = new AnchorLoop({
      store: A.traces, chain: flaky.adapter, anchorKey: A.anchorKey, queueFile: join(A.dir, ANCHOR_QUEUE_FILE),
    });
    expect(restarted.queued().map((b) => b.batch_id)).toEqual(queued);

    // The chain comes back, but the first send's answer is lost: the batch is on-chain, the loop doesn't know.
    flaky.down = false;
    flaky.loseNextAnswer = true;
    const first = await A.anchoring.flush();
    expect(first).toMatchObject({ anchored: [], outage: expect.stringMatching(/answer lost/) });
    expect(await flaky.inner.getAnchor(A.id, queued[0]!)).not.toBeNull();

    // Flush: all 24 in order; the one already on-chain is recognised, not sent twice.
    const events0 = (await flaky.inner.events()).filter((e) => e.name === "BatchAnchored").length;
    const flushed = await restarted.flush();
    expect(flushed).toEqual({ anchored: queued, queued: [], outage: null, paused: false });
    const anchoredEvents = (await flaky.inner.events()).filter((e) => e.name === "BatchAnchored" && e.args.instanceId === A.id);
    // 23 new sends: the first batch was on-chain already.
    expect((await flaky.inner.events()).filter((e) => e.name === "BatchAnchored")).toHaveLength(events0 + 23);
    const ids = anchoredEvents.map((e) => String(e.args.batchId));
    expect(ids).toEqual([...ids].sort()); // monotonic: anchored in batch-id order
    expect(new Set(ids).size).toBe(ids.length); // nothing anchored twice
    expect(ids.slice(-24)).toEqual(queued);
    expect(restarted.anchored().slice(-24)).toEqual(queued);
    expect(readFileSync(join(A.dir, ANCHOR_QUEUE_FILE), "utf8").match(/"event":"anchored"/g)).toHaveLength(before + 24);

    // Every trace of the instance verifies, and a further flush does nothing.
    for (const r of A.traces.rows()) expect(await A.verifyTraceOnChain(A.traces.get(r.trace_id)!)).toBe(true);
    const calls = flaky.anchorCalls;
    expect(await restarted.flush()).toEqual({ anchored: [], queued: [], outage: null, paused: false });
    expect(flaky.anchorCalls).toBe(calls);
  });

  it("a batch id the chain holds with another root is refused, not overwritten", async () => {
    B.record(sampleDraft(2, { actor_did: B.agentDid }));
    // Someone (here: B's own key, through the adapter) already put another root under B's next id.
    const next = loopBatchId(B.anchoring.sealed().length + 1);
    const other = `0x${"ab".repeat(32)}` as const;
    await flaky.inner.anchorBatch(B.anchorKey, { instanceId: B.id, batchId: next, root: other, count: 1 });
    await expect(B.anchor()).rejects.toBeInstanceOf(ChainError);
    expect(B.anchoring.queued().map((b) => b.batch_id)).toEqual([next]);
    expect((await flaky.inner.getAnchor(B.id, next))?.root).toBe(other);
  });

  it("bad options are refused", async () => {
    await expect(Instance.create({
      root, connect: async () => flaky.adapter, name: "C", agentRole: "a", dataTypes: ["x"], anchorEvery: -1,
    })).rejects.toThrow(/anchorEvery/);
    expect(A.anchoring.seal()).toBeNull(); // nothing to seal
    A.record(sampleDraft(9, { actor_did: A.agentDid }));
    expect(() => A.anchoring.seal("b000001")).toThrow(/used already/);
  });
});
