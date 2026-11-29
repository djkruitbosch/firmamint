// Benchmark A workload (FM-37, method: docs/benchmark-a.md §1). SIMULATED / PROTOTYPE: synthetic operations from a
// fixed seed, testnets and local only, no value. Pure code: no chain library here (the OP clocks and the tx encoding
// live in src/adapter/op-clocks.ts). Every random choice is keccak256(seed ‖ purpose ‖ index); nothing uses Math.random.

import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { canonicalJson, type Hex32 } from "../canonical.js";
import { keccak256Bytes, keccak256Hex } from "../keccak.js";
import { DATA_LABEL } from "../label.js";
import { merkleRoot } from "../merkle.js";

export const BENCH_SEED_DEFAULT: Hex32 = keccak256Hex(Buffer.from("firmamint-bench-a/v0", "utf8"));
/** §1.1: observations per commitment. */
export const BATCH_K = 32;
/** §1.5: sender keys per run. */
export const SENDERS = 8;
/** §1.6: warm-up operations at the start of each run (in the CSV, never in a summary). */
export const WARMUP_OPS = 20;
/** Gas limits (fixed, so the worst-case cost is known before a send). */
export const GAS = { transfer: 21_000n, invalidReject: 20_000n, commitment: 250_000n, call: 200_000n } as const;

export type OpClass = "commitment" | "transfer" | "call";
export type Intended = "valid" | "invalid-reject" | "invalid-revert";
export type FaultId = "F1" | "F2" | "F3" | "F5" | "F5b";

export interface SteadyPhase { kind: "steady"; name: string; rate: number; perClass: number }
export interface FaultPhase { kind: "fault"; name: string; fault: FaultId; rate: number; beforeMs: number; outageMs: number; afterMaxMs: number }
export type Phase = SteadyPhase | FaultPhase;

export interface Profile {
  name: string; chainIds: readonly number[]; warmupRate: number; phases: Phase[];
  /** Cap of the final settle wait (default SETTLE_CAP_MS.end). OP Sepolia: C4 needs Sepolia finality plus batching. */
  endSettleCapMs?: number;
}

const FAULT = (fault: FaultId): FaultPhase => ({
  kind: "fault", name: `fault-${fault}`, fault, rate: 2, beforeMs: 30_000, outageMs: 60_000, afterMaxMs: 180_000,
});

/** §1.6 profiles. `anvil-smoke` is for the unit test on a throwaway Anvil only (tiny, no faults, not a result). */
export const PROFILES: Record<string, Profile> = {
  devnet: {
    name: "devnet", chainIds: [2151908], warmupRate: 1,
    phases: [
      { kind: "steady", name: "steady-1", rate: 1, perClass: 60 },
      { kind: "steady", name: "steady-5", rate: 5, perClass: 200 },
      { kind: "steady", name: "steady-20", rate: 20, perClass: 200 },
      FAULT("F1"), FAULT("F2"), FAULT("F3"),
    ],
  },
  "op-sepolia": {
    name: "op-sepolia", chainIds: [11155420], warmupRate: 1, endSettleCapMs: 45 * 60_000,
    phases: [{ kind: "steady", name: "steady-1", rate: 1, perClass: 100 }],
  },
  /** A3 (FM-41, docs/benchmark-a.md §8.5): the devnet profile's rates, sample sizes and faults, on the local nitro-testnode only. */
  "arbitrum-local": {
    name: "arbitrum-local", chainIds: [412346], warmupRate: 1,
    phases: [
      { kind: "steady", name: "steady-1", rate: 1, perClass: 60 },
      { kind: "steady", name: "steady-5", rate: 5, perClass: 200 },
      { kind: "steady", name: "steady-20", rate: 20, perClass: 200 },
      FAULT("F1"), FAULT("F2"), FAULT("F3"),
    ],
  },
  /** A4 (FM-42, docs/benchmark-a.md §9.5): the devnet profile's rates and sample sizes, §9.3's faults, on the local Avalanche L1 only. */
  "avalanche-local": {
    name: "avalanche-local", chainIds: [7311020], warmupRate: 1,
    phases: [
      { kind: "steady", name: "steady-1", rate: 1, perClass: 60 },
      { kind: "steady", name: "steady-5", rate: 5, perClass: 200 },
      { kind: "steady", name: "steady-20", rate: 20, perClass: 200 },
      FAULT("F2"), FAULT("F5"), FAULT("F5b"),
    ],
  },
  "anvil-smoke": {
    name: "anvil-smoke", chainIds: [31337], warmupRate: 10,
    phases: [{ kind: "steady", name: "steady-1", rate: 10, perClass: 4 }],
  },
};

function u256(i: number): Buffer {
  const b = Buffer.alloc(32);
  b.writeBigUInt64BE(BigInt(i), 24);
  return b;
}

/** keccak256(seed ‖ purpose ‖ uint256(index)), as bytes. */
export function draw(seed: Hex32, purpose: string, index: number): Uint8Array {
  return keccak256Bytes(Buffer.concat([Buffer.from(seed.slice(2), "hex"), Buffer.from(purpose, "utf8"), u256(index)]));
}
export const drawHex = (seed: Hex32, purpose: string, index: number): Hex32 => `0x${Buffer.from(draw(seed, purpose, index)).toString("hex")}`;
const drawInt = (seed: Hex32, purpose: string, index: number, mod: number): number =>
  Number(BigInt(drawHex(seed, purpose, index)) % BigInt(mod));

// ---- §1.2 synthetic signed observations -------------------------------------------------------------------------

export interface Observation { label: typeof DATA_LABEL; sensor: string; seq: number; t: number; value: number }

export interface CommitmentBatch { root: Hex32; count: number; obsTotal: number; obsDropped: number; plannedDropped: number }

/** The simulated sensor key s (never holds funds, never signs a tx). */
export function sensorKey(seed: Hex32, s: number): Uint8Array {
  return draw(seed, "sensor", s);
}

/** Leaf = sha256(0x00 ‖ canonical(observation) ‖ signature): the repo's leaf rule (merkle.ts), so a leaf is never an inner node. */
export function observationLeaf(obs: Observation, sig: Uint8Array): Hex32 {
  return `0x${createHash("sha256").update(Buffer.from([0x00])).update(canonicalJson(obs), "utf8").update(sig).digest("hex")}`;
}

function obsDigest(obs: Observation): Uint8Array {
  return keccak256Bytes(Buffer.from(canonicalJson(obs), "utf8"));
}

/**
 * Batch `b` of a run: K observations from sensor b mod 8 (seq = b·K + k), each signed; 1 % (by the seed, over the whole
 * run) get one signature byte flipped. Every signature is checked; invalid ones are dropped before the root is built.
 */
export function commitmentBatch(seed: Hex32, b: number, runStartSec: number): CommitmentBatch {
  const s = b % SENDERS;
  const key = sensorKey(seed, s);
  const pub = secp256k1.getPublicKey(key, true);
  const leaves: Hex32[] = [];
  let planned = 0;
  let dropped = 0;
  for (let k = 0; k < BATCH_K; k++) {
    const seq = Math.floor(b / SENDERS) * BATCH_K + k;
    const obs: Observation = {
      label: DATA_LABEL, sensor: `sim-sensor-${s}`, seq, t: runStartSec + seq, value: drawInt(seed, `value-${s}`, seq, 10_000),
    };
    const digest = obsDigest(obs);
    const sig = secp256k1.sign(digest, key, { prehash: false });
    const globalIndex = b * BATCH_K + k;
    if (drawInt(seed, "obs-invalid", globalIndex, 100) === 0) {
      planned++;
      const at = drawInt(seed, "obs-flip", globalIndex, sig.length);
      sig[at] = sig[at]! ^ 0xff;
    }
    let ok = false;
    try {
      ok = secp256k1.verify(sig, digest, pub, { prehash: false });
    } catch {
      ok = false;
    }
    if (!ok) {
      dropped++;
      continue;
    }
    leaves.push(observationLeaf(obs, sig));
  }
  return { root: merkleRoot(leaves), count: leaves.length, obsTotal: BATCH_K, obsDropped: dropped, plannedDropped: planned };
}

// ---- §1.3 / §1.4 operation plan ---------------------------------------------------------------------------------

export interface PlannedOp {
  opIndex: number;
  phase: string;
  opClass: OpClass;
  intended: Intended;
  sender: number;
  /** Offset of t_due from the phase start (ms). */
  dueOffsetMs: number;
  /** commitment: instance (ring) and batch; call: manifest hash and version. */
  instance: number;
  batchId?: Hex32;
  batchIndex?: number;
  manifestHash?: Hex32;
  version?: Hex32;
}

const CLASSES: readonly OpClass[] = ["commitment", "transfer", "call"];

/** Sender j owns instance j and is the anchor key of instance (j − 1) mod 8 (§1.1 ring). */
export const ownedInstance = (j: number) => j;
export const anchoredInstance = (j: number) => (j + SENDERS - 1) % SENDERS;

/** The class of op i (§1.3). */
export const classOf = (seed: Hex32, i: number): OpClass => CLASSES[drawInt(seed, "class", i, 3)]!;
/** Is op i picked as invalid (§1.4)? */
export const pickedInvalid = (seed: Hex32, i: number): boolean => drawInt(seed, "invalid", i, 100) === 0;

/**
 * Plans ops for one phase starting at global index `start`. Steady phases: ops until every class has `perClass` valid
 * ones (classes already full are skipped, so the order stays seeded), plus the invalid ones picked on the way (at least
 * one per steady phase, alternating reject / revert). Fault phases and the warm-up: `count` ops, valid or invalid as drawn.
 */
export function planPhase(
  seed: Hex32, start: number, phase: string, rate: number, opts: { perClass?: number; count?: number }, invalidCounter: { n: number },
  batchCounter: { n: number },
): PlannedOp[] {
  const out: PlannedOp[] = [];
  const valid: Record<OpClass, number> = { commitment: 0, transfer: 0, call: 0 };
  let invalidInPhase = 0;
  const full = () => opts.perClass !== undefined && CLASSES.every((c) => valid[c] >= opts.perClass!);
  const steady = opts.perClass !== undefined;
  for (let i = start; steady ? !full() : out.length < opts.count!; i++) {
    const n = out.length;
    const sender = i % SENDERS;
    let opClass = classOf(seed, i);
    // A class already full gives its slot to the first class that is not (the order stays seeded).
    if (steady && valid[opClass] >= opts.perClass!) opClass = CLASSES.find((c) => valid[c] < opts.perClass!)!;
    let intended: Intended = "valid";
    // At least one invalid op per steady phase: if this op would close the phase without one, it becomes the invalid one.
    const lastSlot = steady && invalidInPhase === 0 && CLASSES.every((c) => valid[c] + (c === opClass ? 1 : 0) >= opts.perClass!);
    if (pickedInvalid(seed, i) || lastSlot) {
      intended = invalidCounter.n % 2 === 0 ? "invalid-reject" : "invalid-revert";
      invalidCounter.n++;
      invalidInPhase++;
      opClass = intended === "invalid-reject" ? "transfer" : "commitment";
    }
    if (intended === "valid") valid[opClass]++;
    const op: PlannedOp = { opIndex: i, phase, opClass, intended, sender, dueOffsetMs: Math.round((n * 1000) / rate), instance: 0 };
    if (opClass === "commitment") {
      op.instance = intended === "invalid-revert" ? ownedInstance(sender) : anchoredInstance(sender);
      op.batchIndex = batchCounter.n++;
      op.batchId = drawHex(seed, "batch", i);
    } else if (opClass === "call") {
      op.instance = ownedInstance(sender);
      op.manifestHash = drawHex(seed, "manifest", i);
      op.version = drawHex(seed, "version", i);
    }
    out.push(op);
  }
  return out;
}

/** Instance salt of bench instance j for this seed (registerInstance(salt_j, anchorKey)). */
export const instanceSalt = (seed: Hex32, j: number): Hex32 => drawHex(seed, "instance", j);
