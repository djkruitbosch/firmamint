// Anchoring loop per instance (FM-18, docs/plan.md milestone step 2; exit criteria E3, E5, E8). SIMULATED / PROTOTYPE.
//
// An instance's traces go on-chain as Merkle batches, sent by the instance's own anchor key (anchorBatch, FM-3/FM-4).
// Two stages, so a chain or RPC outage never stops the instance and never loses or doubles a batch:
//   1. seal: the traces not yet in a batch become one batch with the next batch id (b000001, b000002, ... monotonic,
//      so the order is fixed); its leaves and root are appended to the instance's queue file `anchors.jsonl`.
//      Sealing needs no chain, so it runs on every trigger: every `every` traces (automatic), or by hand.
//   2. flush: the sealed batches not yet anchored are sent in order. A ChainError is a refusal (the chain answered
//      "no", e.g. NotAnchorKey, E8): it is thrown and the batch stays queued. Any other error is an outage (chain or
//      RPC down): flush stops, the batch and all after it stay queued, and the instance keeps working. A batch the
//      chain already holds with the same root and count (the send went through but the answer was lost) counts as
//      anchored; with another root it is a ChainError: never anchored twice, never overwritten. FM-33: the refusal
//      `IsPaused` (the AuditAnchor owner paused anchoring, kill switch level 2) is not thrown: like an outage, flush
//      stops, `paused` is true, the batch and all after it stay queued, and a flush after the unpause sends them.
// The queue file is append-only (one canonical JSON line per event: "sealed" or "anchored") and is the loop's
// source of truth, so a restarted loop on the same directory picks up where the last one stopped. It holds trace
// ids, leaf hashes and roots only: no trace content, data or key.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import type { Caller, ChainAdapter, Receipt } from "./adapter/types.js";
import { ChainError } from "./adapter/types.js";
import { canonicalJson, type Hex32 } from "./canonical.js";
import { DATA_LABEL } from "./label.js";
import { merkleProof, merkleRoot } from "./merkle.js";
import { attestationId, traceLeaf, type TraceEvent, type TraceStore } from "./trace.js";

export const ANCHOR_QUEUE_FILE = "anchors.jsonl";

export interface SealedBatch {
  event: "sealed";
  data_label: typeof DATA_LABEL;
  instance_id: string;
  /** 1, 2, 3, ... per instance, no gaps: the anchoring order. */
  n: number;
  batch_id: string;
  trace_ids: string[];
  leaves: Hex32[];
  root: Hex32;
  sealed_at: string;
}

export interface AnchoredBatch {
  event: "anchored";
  data_label: typeof DATA_LABEL;
  instance_id: string;
  n: number;
  batch_id: string;
  root: Hex32;
  /** The tx of the send, or "already-on-chain" when the chain held it already (lost answer). */
  tx: string;
  block: number;
  anchored_at: string;
}

/** One line of the queue file. */
export type QueueLine = SealedBatch | AnchoredBatch;

export interface FlushResult {
  /** Batch ids anchored by this flush, in order. */
  anchored: string[];
  /** Batch ids still queued after it, in order. */
  queued: string[];
  /** Set when the flush stopped on an outage (the error message; never a key). */
  outage: string | null;
  /** FM-33: true when the flush stopped because the contract owner paused anchoring (IsPaused). */
  paused: boolean;
}

export interface AnchorLoopOptions {
  store: TraceStore;
  chain: ChainAdapter;
  /** The instance's own anchor key: the only sender the chain accepts for this instance (E8). */
  anchorKey: Caller;
  /** Path of the instance's queue file (`<instance dir>/anchors.jsonl`). */
  queueFile: string;
  /** Seal a batch every `every` new traces (automatic trigger); 0 = by hand only. Default 0. */
  every?: number;
  /** The instance clock (sealed_at / anchored_at); default the wall clock. */
  clock?: () => Date;
}

/** Batch ids the loop gives: b + 6 digits, so text order = anchoring order. */
export function loopBatchId(n: number): string {
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`batch number: ${n}`);
  return `b${String(n).padStart(6, "0")}`;
}

export class AnchorLoop {
  readonly #store: TraceStore;
  readonly #chain: ChainAdapter;
  readonly #anchorKey: Caller;
  readonly #file: string;
  readonly #every: number;
  readonly #clock: () => Date;
  #tail: Promise<unknown> = Promise.resolve();

  constructor(o: AnchorLoopOptions) {
    const every = o.every ?? 0;
    if (!Number.isSafeInteger(every) || every < 0) throw new Error("every: integer >= 0");
    this.#store = o.store;
    this.#chain = o.chain;
    this.#anchorKey = o.anchorKey;
    this.#file = o.queueFile;
    this.#every = every;
    this.#clock = o.clock ?? (() => new Date());
    if (!existsSync(this.#file)) appendFileSync(this.#file, "");
  }

  /** Every line of the queue file, oldest first. */
  #lines(): QueueLine[] {
    return readFileSync(this.#file, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as QueueLine);
  }

  #append(line: QueueLine): void {
    appendFileSync(this.#file, `${canonicalJson(line)}\n`);
  }

  /** Every line of the queue file, oldest first (a copy; FM-21 exports it). */
  queueLines(): QueueLine[] {
    return this.#lines();
  }

  /** All sealed batches, in order. */
  sealed(): SealedBatch[] {
    return this.#lines().filter((l): l is SealedBatch => l.event === "sealed").sort((a, b) => a.n - b.n);
  }

  /** Sealed batches not anchored yet, in order: the queue. */
  queued(): SealedBatch[] {
    const done = new Set(this.#lines().filter((l) => l.event === "anchored").map((l) => l.batch_id));
    return this.sealed().filter((b) => !done.has(b.batch_id));
  }

  /** Batch ids anchored so far, in order. */
  anchored(): string[] {
    return this.#lines().filter((l): l is AnchoredBatch => l.event === "anchored").map((l) => l.batch_id);
  }

  /** The store's traces not in any sealed batch yet, oldest first. */
  unsealed(): readonly Readonly<TraceEvent>[] {
    const inBatch = new Set(this.sealed().flatMap((b) => b.trace_ids));
    return this.#store.rows().filter((r) => !inBatch.has(r.trace_id) && !this.#store.attestation(r.trace_id));
  }

  /**
   * Seal the unsealed traces into the next batch (no chain call). Null if there is nothing to seal. `batchId`
   * overrides the generated id (a slug, unused in this instance); the order stays the sealing order.
   */
  seal(batchId?: string): SealedBatch | null {
    const rows = this.unsealed();
    if (rows.length === 0) return null;
    const all = this.sealed();
    const n = (all[all.length - 1]?.n ?? 0) + 1;
    const id = batchId ?? loopBatchId(n);
    if (all.some((b) => b.batch_id === id)) throw new Error(`batch id used already: ${id}`);
    const leaves = rows.map(traceLeaf);
    const batch: SealedBatch = {
      event: "sealed", data_label: DATA_LABEL, instance_id: this.#store.instanceId, n, batch_id: id,
      trace_ids: rows.map((r) => r.trace_id), leaves, root: merkleRoot(leaves), sealed_at: this.#clock().toISOString(),
    };
    this.#append(batch);
    return batch;
  }

  /**
   * The automatic trigger, called after each recorded trace: seals a batch once `every` traces wait, then starts a
   * flush in the background (an outage leaves the batches queued; a refusal is kept in `lastError`). Never throws.
   */
  onRecorded(): void {
    if (this.#every === 0 || this.unsealed().length < this.#every) return;
    this.seal();
    void this.flush().catch((e: unknown) => { this.lastError = e; });
  }

  /** The last refusal a background flush got (a ChainError), if any. */
  lastError: unknown = null;

  /** Wait until no flush is running or waiting (tests use it after onRecorded). */
  async idle(): Promise<void> {
    await this.#tail;
  }

  /** Send the queued batches in order. One flush at a time: a second call runs after the first has ended. */
  flush(): Promise<FlushResult> {
    const run = this.#tail.then(() => this.#flush());
    this.#tail = run.catch(() => undefined);
    return run;
  }

  async #flush(): Promise<FlushResult> {
    const anchored: string[] = [];
    let outage: string | null = null;
    let paused = false;
    for (const b of this.queued()) {
      const rows = b.trace_ids.map((id) => {
        const r = this.#store.rows().find((x) => x.trace_id === id);
        if (!r) throw new Error(`queue: batch ${b.batch_id} names a trace not in the store: ${id}`);
        return r;
      });
      // The batch as queued must still be what the store holds (an append-only store never changes a row).
      if (rows.some((r, i) => traceLeaf(r) !== b.leaves[i]) || merkleRoot(b.leaves) !== b.root) {
        throw new Error(`queue: batch ${b.batch_id} does not match the trace store`);
      }
      let receipt: Receipt | null;
      try {
        receipt = await this.#send(b);
      } catch (e) {
        if (e instanceof ChainError && e.code === "IsPaused") {
          paused = true;
          break;
        }
        if (e instanceof ChainError) throw e;
        outage = e instanceof Error ? e.message : String(e);
        break;
      }
      this.#append({
        event: "anchored", data_label: DATA_LABEL, instance_id: b.instance_id, n: b.n, batch_id: b.batch_id,
        root: b.root, tx: receipt?.tx ?? "already-on-chain", block: receipt?.block ?? -1,
        anchored_at: this.#clock().toISOString(),
      });
      b.trace_ids.forEach((id, i) => this.#store.attest(id, {
        attestation_id: attestationId(b.instance_id, b.batch_id, i),
        batch_id: b.batch_id, leaf_index: i, root: b.root, proof: merkleProof(b.leaves, i),
      }));
      anchored.push(b.batch_id);
    }
    return { anchored, queued: this.queued().map((b) => b.batch_id), outage, paused };
  }

  /** anchorBatch; null if the chain held this exact batch already (a lost answer), never a second anchor. */
  async #send(b: SealedBatch): Promise<Receipt | null> {
    try {
      return await this.#chain.anchorBatch(this.#anchorKey, {
        instanceId: b.instance_id, batchId: b.batch_id, root: b.root, count: b.leaves.length,
      });
    } catch (e) {
      if (!(e instanceof ChainError) || e.code !== "BatchExists") throw e;
      const on = await this.#chain.getAnchor(b.instance_id, b.batch_id);
      if (on && on.root === b.root && on.count === b.leaves.length) return null;
      throw new ChainError(`batch ${b.batch_id} is on-chain with another root`, "BatchExists");
    }
  }
}

/**
 * Does `trace` verify on-chain? Uses the store's attestation (proof) for it and the adapter: false if the trace is
 * not from this store, differs from the stored row, or is not anchored yet.
 */
export async function verifyTraceOnChain(store: TraceStore, chain: ChainAdapter, trace: TraceEvent): Promise<boolean> {
  if (trace.instance_id !== store.instanceId) return false;
  const stored = store.get(trace.trace_id);
  const att = store.attestation(trace.trace_id);
  if (!stored || !att) return false;
  if (traceLeaf(stored) !== traceLeaf(trace)) return false;
  return chain.verifyTrace(stored, att);
}
