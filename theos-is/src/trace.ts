// Trace / event schema and an INSERT-only trace store (SIMULATED / PROTOTYPE). JSON Schema: schemas/trace.schema.json.
//
// THEOS v1.7.2 §14: one INSERT-only trace table, one write path for humans and agents, and a
// `firmamint_attestation_id` column present from day one (null until anchored). Because rows are never updated,
// the attestation is recorded as its own INSERT-only row and joined on read; the Merkle leaf is computed over the
// trace *without* that field, so anchoring never changes what was anchored.
// On-chain only hashes: `subject_hash` and `approval.approval_hash` are hashes of off-chain content, never content.

import { randomUUID } from "node:crypto";
import { canonicalJson, hashCanonical, isHex32, sha256, type Hex32 } from "./canonical.js";
import { DATA_LABEL } from "./label.js";
import { isFirmaDid, type FirmaDid } from "./did.js";

export const TRACE_SCHEMA_ID = "firmamint.trace/v0" as const;

export interface TraceEvent {
  schema: typeof TRACE_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  trace_id: string;
  instance_id: string;
  /** 0, 1, 2, … per instance, no gaps. */
  seq: number;
  occurred_at: string;
  actor_did: FirmaDid;
  actor_kind: "human" | "agent";
  action: string;
  /** Hash of the off-chain content acted on (salted when it is about a person). */
  subject_hash: Hex32;
  policy: { gate: "allow" | "deny"; rule: string };
  approval: { required: boolean; approver_did: FirmaDid | null; approval_hash: Hex32 | null };
  /** Leaf hash of the instance's previous trace (seq - 1), null for seq 0: a hash chain inside the instance. */
  prev_trace_hash: Hex32 | null;
  /** `fma:{instance_id}:{batch_id}:{leaf_index}` once anchored, else null. Not part of the leaf hash. */
  firmamint_attestation_id: string | null;
}

export const TRACE_REQUIRED = [
  "schema", "data_label", "trace_id", "instance_id", "seq", "occurred_at", "actor_did", "actor_kind", "action",
  "subject_hash", "policy", "approval", "prev_trace_hash", "firmamint_attestation_id",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SLUG = /^[a-z][a-z0-9_.-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;
const ATTESTATION_ID = /^fma:[0-9a-f-]{36}:[a-z0-9_.-]{1,64}:(0|[1-9]\d{0,8})$/;

export function validateTrace(t: unknown): string[] {
  const errs: string[] = [];
  if (typeof t !== "object" || t === null || Array.isArray(t)) return ["trace: not an object"];
  const o = t as Record<string, unknown>;
  for (const k of TRACE_REQUIRED) if (!(k in o)) errs.push(`missing ${k}`);
  const allowed = new Set<string>(TRACE_REQUIRED);
  for (const k of Object.keys(o)) if (!allowed.has(k)) errs.push(`unknown field ${k}`);
  if (o.schema !== TRACE_SCHEMA_ID) errs.push("schema: wrong id");
  if (o.data_label !== DATA_LABEL) errs.push(`data_label: must be "${DATA_LABEL}"`);
  if (typeof o.trace_id !== "string" || !UUID.test(o.trace_id)) errs.push("trace_id: not a uuid");
  if (typeof o.instance_id !== "string" || !UUID.test(o.instance_id)) errs.push("instance_id: not a uuid");
  if (!Number.isSafeInteger(o.seq) || (o.seq as number) < 0) errs.push("seq: integer >= 0");
  if (typeof o.occurred_at !== "string" || !ISO.test(o.occurred_at)) errs.push("occurred_at: not ISO-8601 UTC");
  if (!isFirmaDid(o.actor_did)) errs.push("actor_did: not a did:firma");
  if (o.actor_kind !== "human" && o.actor_kind !== "agent") errs.push("actor_kind: human or agent");
  if (typeof o.action !== "string" || !SLUG.test(o.action)) errs.push("action: slug");
  if (!isHex32(o.subject_hash)) errs.push("subject_hash: 0x + 64 hex");
  const p = o.policy as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || (p.gate !== "allow" && p.gate !== "deny") || typeof p.rule !== "string"
    || !SLUG.test(p.rule) || Object.keys(p).length !== 2) errs.push("policy: needs gate and rule");
  const a = o.approval as Record<string, unknown> | null;
  if (!a || typeof a !== "object" || typeof a.required !== "boolean" || Object.keys(a).length !== 3
    || !(a.approver_did === null || isFirmaDid(a.approver_did))
    || !(a.approval_hash === null || isHex32(a.approval_hash))) {
    errs.push("approval: needs required, approver_did, approval_hash");
  } else if (a.required) {
    if (a.approver_did === null || a.approval_hash === null) errs.push("approval: required but not given");
    else if (a.approver_did === o.actor_did) errs.push("approval: an actor can't approve its own action");
  }
  if (o.prev_trace_hash !== null && !isHex32(o.prev_trace_hash)) errs.push("prev_trace_hash: null or 0x + 64 hex");
  if (o.seq === 0 && o.prev_trace_hash !== null) errs.push("prev_trace_hash: must be null at seq 0");
  if (typeof o.seq === "number" && o.seq > 0 && o.prev_trace_hash === null) errs.push("prev_trace_hash: missing");
  if (o.firmamint_attestation_id !== null
    && (typeof o.firmamint_attestation_id !== "string" || !ATTESTATION_ID.test(o.firmamint_attestation_id))) {
    errs.push("firmamint_attestation_id: null or fma:{instance}:{batch}:{index}");
  }
  return errs;
}

const LEAF = Buffer.from([0x00]);

/** The Merkle leaf of a trace: sha256(0x00 || canonical JSON without firmamint_attestation_id). */
export function traceLeaf(t: TraceEvent): Hex32 {
  const { firmamint_attestation_id: _omit, ...rest } = t;
  return sha256(Buffer.concat([LEAF, Buffer.from(canonicalJson(rest))]));
}

export function attestationId(instanceId: string, batchId: string, leafIndex: number): string {
  return `fma:${instanceId}:${batchId}:${leafIndex}`;
}

export function parseAttestationId(id: string): { instanceId: string; batchId: string; leafIndex: number } | null {
  if (!ATTESTATION_ID.test(id)) return null;
  const [, instanceId, batchId, idx] = id.split(":");
  return { instanceId: instanceId!, batchId: batchId!, leafIndex: Number(idx) };
}

/** What a caller writes: the store fills trace_id, seq, prev_trace_hash, labels and firmamint_attestation_id. */
export type TraceDraft = Pick<TraceEvent, "actor_did" | "actor_kind" | "action" | "subject_hash" | "policy" | "approval">
  & { occurred_at?: string };

export interface Attestation {
  attestation_id: string;
  batch_id: string;
  leaf_index: number;
  root: Hex32;
  proof: Hex32[];
}

/**
 * One instance's INSERT-only trace store. Rows are frozen on insert; there is no update or delete.
 * `append` is the single write path for humans and agents alike.
 */
export class TraceStore {
  readonly instanceId: string;
  #rows: Readonly<TraceEvent>[] = [];
  #attestations = new Map<string, Readonly<Attestation>>();

  constructor(instanceId: string) {
    if (!UUID.test(instanceId)) throw new Error("TraceStore: instance id is not a uuid");
    this.instanceId = instanceId;
  }

  append(draft: TraceDraft): Readonly<TraceEvent> {
    const prev = this.#rows[this.#rows.length - 1];
    const row: TraceEvent = {
      schema: TRACE_SCHEMA_ID,
      data_label: DATA_LABEL,
      trace_id: randomUUID(),
      instance_id: this.instanceId,
      seq: this.#rows.length,
      occurred_at: draft.occurred_at ?? new Date().toISOString(),
      actor_did: draft.actor_did,
      actor_kind: draft.actor_kind,
      action: draft.action,
      subject_hash: draft.subject_hash,
      policy: { ...draft.policy },
      approval: { ...draft.approval },
      prev_trace_hash: prev ? traceLeaf(prev) : null,
      firmamint_attestation_id: null,
    };
    const errs = validateTrace(row);
    if (errs.length) throw new Error(`invalid trace: ${errs.join("; ")}`);
    const frozen = deepFreeze(row);
    this.#rows.push(frozen);
    return frozen;
  }

  /**
   * A store rebuilt from rows and attestations kept elsewhere (FM-21: a restored instance). Every row must be valid,
   * of this instance, and link to the one before it; each attestation must name a row. Throws, naming the trace.
   */
  static load(
    instanceId: string, rows: readonly TraceEvent[], attestations: readonly (Attestation & { trace_id: string })[],
  ): TraceStore {
    const s = new TraceStore(instanceId);
    for (const [i, r] of rows.entries()) {
      const errs = validateTrace(r);
      if (errs.length) throw new Error(`trace ${String(r?.trace_id)}: ${errs.join("; ")}`);
      if (r.instance_id !== instanceId || r.seq !== i || r.firmamint_attestation_id !== null
        || r.prev_trace_hash !== (i === 0 ? null : traceLeaf(s.#rows[i - 1]!))) {
        throw new Error(`trace ${r.trace_id}: not the next row of instance ${instanceId}`);
      }
      s.#rows.push(deepFreeze(structuredClone(r)));
    }
    for (const { trace_id, ...a } of attestations) s.attest(trace_id, a);
    return s;
  }

  get size(): number {
    return this.#rows.length;
  }

  /** Rows as stored (attestation id null), oldest first. */
  rows(): readonly Readonly<TraceEvent>[] {
    return [...this.#rows];
  }

  /** Records an attestation for a stored trace; INSERT-only (a second attestation for the same trace is refused). */
  attest(traceId: string, a: Attestation): void {
    if (!this.#rows.some((r) => r.trace_id === traceId)) throw new Error(`attest: unknown trace ${traceId}`);
    if (this.#attestations.has(traceId)) throw new Error(`attest: trace ${traceId} is already attested`);
    this.#attestations.set(traceId, deepFreeze({ ...a, proof: [...a.proof] }));
  }

  attestation(traceId: string): Readonly<Attestation> | undefined {
    return this.#attestations.get(traceId);
  }

  /** The trace with firmamint_attestation_id joined in (a copy; the stored row stays unchanged). */
  get(traceId: string): TraceEvent | undefined {
    const r = this.#rows.find((x) => x.trace_id === traceId);
    if (!r) return undefined;
    return { ...r, policy: { ...r.policy }, approval: { ...r.approval },
      firmamint_attestation_id: this.#attestations.get(traceId)?.attestation_id ?? null };
  }

  /** True if every row links to the one before it (detects a row changed or removed outside the store). */
  verifyChain(): boolean {
    return this.#rows.every((r, i) => r.seq === i && r.prev_trace_hash === (i === 0 ? null : traceLeaf(this.#rows[i - 1]!)));
  }
}

function deepFreeze<T>(o: T): Readonly<T> {
  if (o && typeof o === "object") {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** Hash of an off-chain content object (what goes in subject_hash / approval_hash). Salt it when about a person. */
export function contentHash(content: unknown, salt?: string): Hex32 {
  return hashCanonical(salt === undefined ? { content } : { content, salt });
}
