// Instance export bundle `firmamint.export/v0` (FM-21, docs/plan.md milestone step 5; exit criteria E1, E5).
// SIMULATED / PROTOTYPE: the bundle holds SIMULATED test keys and made-up data; it is written only to a work directory
// and never committed.
//
// One JSON object: { body, signature }. The body holds everything an operator needs to run the instance elsewhere:
//   info          the public facts (instance.json at export time)
//   manifests     every signed manifest, oldest first (the last one is current)
//   data          data/<type>.jsonl per data type
//   traces        the trace rows as stored (firmamint_attestation_id null), seq 0, 1, 2, ...
//   attestations  one per trace: the Merkle proof under its batch root
//   anchor_queue  anchors.jsonl (sealed + anchored lines), so batch numbering continues after a restore
//   anchors       one receipt per anchored batch: root, count, tx, L2 block + hash, its L1 origin, and (FM-30) the
//                 anchor tx receipt with a receipts-trie proof against the L2 block header (E5)
//   keys          the SIMULATED test keys: owner, anchor (chain) and manifest (Ed25519, PKCS#8 DER hex)
// The signature is the instance's manifest key (the current manifest's public key) over the canonical JSON of body.
//
// Offline check (`verifyBundleOffline`, no chain call): the signature; the manifest chain; every trace valid, of this
// instance and linked to the one before; and for every trace: Merkle proof -> batch root -> the anchor receipt for
// that batch -> (FM-30) the receipt's BatchAnchored log -> receipts-trie proof -> the L2 header -> l2_block_hash
// (src/inclusion.ts) -> the L2 block's L1 origin (number, hash). On an OP Stack chain the inclusion proof and the L1
// origin are required; on LocalAdapter's in-memory chain there are none (null), and plain Anvil has no L1 (l1 null)
// but does carry the inclusion proof. `l1` is the L1 origin, not the batch inclusion block.
// FM-31 part 3: an anchor receipt may also carry `l1_inclusion` (src/l1-proof.ts): the batch inclusion block, with the
// L1 headers, the batcher txs proven in their transactionsRoot, their calldata or blobs (KZG-checked) and the channel
// that holds the L2 block and the anchor tx. When present it is checked offline and a failure refuses that batch,
// naming it. Part 4: `Instance.exportBundle(by, { l1Inclusion })` fills it for every anchor (the local OP devnet in CI)
// and the bundle's `l1_note` is then L1_PUBLICATION_NOTE, which the check accepts only if every anchor carries one;
// without a lookup (LocalAdapter, Anvil, OP Sepolia for now) the bundle keeps L1_REFERENCE_NOTE, as before. Outside
// the bundle stays: matching the L1 block hashes against L1, and the BatchInbox / batcher against the rollup config.
// FM-34: the format, the canonical JSON rule, what is signed and the version rule are written down in
// docs/export-format.md. A reader refuses any schema id but its own, naming it ("unsupported export version ...").

import { canonicalJson, hashCanonical, isHex32, type Hex32 } from "./canonical.js";
import { DATA_LABEL } from "./label.js";
import { verifyL1InclusionProof, type L1InclusionProof } from "./l1-proof.js";
import { verifyInclusion, type AnchorInclusion } from "./inclusion.js";
import { verifyMerkleProof } from "./merkle.js";
import {
  manifestHash, verifyManifest, verifyManifestKeySignature, type SignedManifest,
} from "./manifest.js";
import type { QueueLine } from "./anchor-loop.js";
import { attestationId, traceLeaf, validateTrace, type Attestation, type TraceEvent } from "./trace.js";

export const EXPORT_SCHEMA_ID = "firmamint.export/v0" as const;

/**
 * FM-24 (E5 scope, DJ 2026-11-25, D-20261125-19, option c): what `l1` proves and what it does not. Carried in every
 * bundle next to the anchors and checked by `verifyBundleOffline`.
 */
export const L1_REFERENCE_NOTE = "l1 = the L2 block's L1 origin: proves the L2 block was built after this L1 block (ordering); does not prove the batch was posted to L1 (publication). Batch inclusion: FM-31, parked." as const;

/**
 * FM-31 part 4: the note of a bundle whose every anchor carries an `l1_inclusion` (publication proven). The offline
 * check accepts it only if every anchor's `l1_inclusion` verifies; a bundle without them keeps L1_REFERENCE_NOTE.
 * Both notes are valid `firmamint.export/v0`: a v0 bundle written before part 4 still verifies unchanged.
 */
export const L1_PUBLICATION_NOTE = "l1 = the L2 block's L1 origin (ordering); l1_inclusion = the L1 block whose batcher data carries the L2 block and its anchor tx, proven from the L1 headers, the batcher txs and their calldata or KZG-checked blobs (publication proven, FM-31)." as const;

/** OP Stack L2s among the allowed testnets: OP Sepolia and the local OP devnet's L2 (FM-5). */
export const OP_STACK_CHAIN_IDS: readonly number[] = Object.freeze([11155420, 2151908]);

export interface ExportedInfo {
  data_label: typeof DATA_LABEL;
  instance_id: string;
  chain_id: number;
  owner: string;
  anchor_key: string;
  manifest_public_key: `0x${string}`;
}

/** The on-chain receipt of one anchored batch, with where its block sits (E5). */
export interface AnchorReceipt {
  batch_id: string;
  root: Hex32;
  count: number;
  /** The send's tx, or "already-on-chain" (the chain held it already, FM-18). */
  tx: string;
  l2_block: number;
  l2_block_hash: Hex32 | null;
  /** The L2 block's L1 origin (L1Block predeploy), not the batch inclusion block; null with no L1. */
  l1: { number: number; hash: Hex32 } | null;
  /** FM-30: the anchor tx receipt + receipts-trie proof + L2 header (src/inclusion.ts); null on LocalAdapter. */
  inclusion: AnchorInclusion | null;
  /** FM-31 part 3: where the L2 block's data was published on L1, with the proof (src/l1-proof.ts). Optional. */
  l1_inclusion?: L1InclusionProof | null;
}

export interface ExportBody {
  schema: typeof EXPORT_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  instance_id: string;
  chain_id: number;
  exported_at: string;
  info: ExportedInfo;
  manifests: SignedManifest[];
  data: Record<string, Record<string, unknown>[]>;
  traces: TraceEvent[];
  attestations: (Attestation & { trace_id: string })[];
  anchor_queue: QueueLine[];
  /**
   * FM-24: what each anchor's `l1` proves (ordering) and does not (publication): L1_REFERENCE_NOTE; or, when every
   * anchor carries a verified `l1_inclusion` (FM-31 part 4), L1_PUBLICATION_NOTE.
   */
  l1_note: typeof L1_REFERENCE_NOTE | typeof L1_PUBLICATION_NOTE;
  anchors: AnchorReceipt[];
  /** SIMULATED test keys only (testnets). The bundle is never committed, printed or logged. */
  keys: {
    data_label: typeof DATA_LABEL;
    owner_private_key: `0x${string}`;
    anchor_private_key: `0x${string}`;
    manifest_private_key: `0x${string}`;
  };
}

export interface ExportBundle {
  body: ExportBody;
  signature: { alg: "ed25519"; public_key: `0x${string}`; signature: `0x${string}` };
}

/** The bundle's file name in a work directory (git-ignored: `*.firmamint-export.json`). */
export function bundleFileName(instanceId: string): string {
  return `${instanceId}.firmamint-export.json`;
}

/** A bundle refused by the offline check; `traceIds` names the traces that failed. */
export class BundleError extends Error {
  constructor(readonly problems: string[], readonly traceIds: string[]) {
    super(`export bundle refused: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? ` (+${problems.length - 5} more)` : ""}`);
    this.name = "BundleError";
  }
}

export interface OfflineCheck {
  ok: boolean;
  problems: string[];
  /** Traces that failed a check, in order (a tampered trace is named here). */
  traceIds: string[];
  /** Traces that verified: proof -> root -> anchor receipt -> (inclusion proof) -> L2 block -> L1 origin. */
  verified: number;
  /** FM-31: batches whose `l1_inclusion` verified (publication on L1 proven), in bundle order. */
  published: string[];
}

/** Verify a bundle from the bundle alone: no chain call, no network. Never throws on bad input. */
export function verifyBundleOffline(bundle: ExportBundle): OfflineCheck {
  const problems: string[] = [];
  const bad = new Set<string>();
  const fail = (msg: string, traceId?: string) => {
    problems.push(msg);
    if (traceId) bad.add(traceId);
  };
  let verified = 0;
  const published: string[] = [];
  try {
    const b = bundle?.body;
    const refuse = (msg: string): OfflineCheck => ({ ok: false, problems: [msg], traceIds: [], verified: 0, published: [] });
    if (!b || typeof b !== "object") return refuse(`not a ${EXPORT_SCHEMA_ID} bundle: no body`);
    // FM-34 (docs/export-format.md): the version rule. A reader reads its own schema id only and names what it refuses.
    if (b.schema !== EXPORT_SCHEMA_ID) {
      return refuse(`unsupported export version ${describeSchema(b.schema)}: this reader reads ${EXPORT_SCHEMA_ID} only`);
    }
    if (b.data_label !== DATA_LABEL) return refuse(`not a ${EXPORT_SCHEMA_ID} bundle: data_label is not "${DATA_LABEL}"`);
    // Manifests: each verifies with one key, links to the one before, and is of this instance.
    const ms = Array.isArray(b.manifests) ? b.manifests : [];
    if (ms.length === 0) fail("no manifest");
    const key = ms[0]?.signature?.public_key;
    ms.forEach((m, i) => {
      if (!verifyManifest(m, key) || m.manifest.instance_id !== b.instance_id) fail(`manifest ${i}: does not verify`);
      else if (m.manifest.previous_manifest_hash !== (i === 0 ? null : manifestHash(ms[i - 1]!.manifest))) {
        fail(`manifest ${i}: not linked to the one before`);
      }
    });
    const current = ms[ms.length - 1];
    if (current && b.info?.manifest_public_key !== current.signature.public_key) fail("info: manifest key differs");
    if (b.info?.instance_id !== b.instance_id || b.info?.chain_id !== b.chain_id) fail("info: other instance or chain");
    // The bundle signature: the current manifest's key over the body.
    if (!current || bundle.signature?.alg !== "ed25519" || bundle.signature.public_key !== current.signature.public_key
      || !verifyManifestKeySignature(b, bundle.signature.signature, current.signature.public_key)) {
      fail("bundle signature does not verify with the instance's manifest key");
    }
    if (b.l1_note !== L1_REFERENCE_NOTE && b.l1_note !== L1_PUBLICATION_NOTE) {
      fail("l1_note: missing or not the FM-24 wording (L1 origin = ordering, not publication) or the FM-31 one (publication proven)");
    }
    // Anchor receipts, by batch.
    const needL1 = OP_STACK_CHAIN_IDS.includes(b.chain_id);
    const receipts = new Map<string, AnchorReceipt>();
    const unproven = new Set<string>();
    for (const r of Array.isArray(b.anchors) ? b.anchors : []) {
      const okShape = r && typeof r.batch_id === "string" && isHex32(r.root) && Number.isSafeInteger(r.count) && r.count > 0
        && Number.isSafeInteger(r.l2_block) && r.l2_block >= 0 && (r.l2_block_hash === null || isHex32(r.l2_block_hash))
        && (r.l1 === null || (Number.isSafeInteger(r.l1?.number) && isHex32(r.l1?.hash)));
      if (!okShape) { fail(`anchor ${String(r?.batch_id)}: malformed receipt`); continue; }
      if (needL1 && (r.l1 === null || r.l2_block_hash === null)) fail(`anchor ${r.batch_id}: no L2 block hash / L1 reference`);
      if (needL1 && !r.inclusion) fail(`anchor ${r.batch_id}: no anchor tx inclusion proof`);
      if (r.inclusion) {
        const why = r.l2_block_hash === null
          ? ["no L2 block hash to check the header against"]
          : verifyInclusion(r.inclusion, {
            instanceId: b.instance_id, batchId: r.batch_id, root: r.root, count: r.count, l2Block: r.l2_block, l2BlockHash: r.l2_block_hash,
          });
        for (const w of why) fail(`anchor ${r.batch_id}: ${w}`);
        if (why.length) unproven.add(r.batch_id);
      } else if (needL1) {
        unproven.add(r.batch_id);
      }
      if (r.l1_inclusion !== undefined && r.l1_inclusion !== null) {
        const why = !r.inclusion || r.l2_block_hash === null
          ? ["l1_inclusion without the anchor tx inclusion proof (FM-30) to tie it to"]
          : verifyL1InclusionProof(r.l1_inclusion, {
            l2ChainId: b.chain_id, l2Block: r.l2_block, l2BlockHash: r.l2_block_hash, l2HeaderRlp: r.inclusion.header_rlp,
            l2TxIndex: r.inclusion.tx_index, anchorTx: /^0x[0-9a-fA-F]{64}$/.test(r.tx) ? r.tx : null,
          });
        for (const w of why) fail(`anchor ${r.batch_id}: ${w}`);
        if (why.length) unproven.add(r.batch_id);
        else published.push(r.batch_id);
      }
      receipts.set(r.batch_id, r);
    }
    // Traces: valid, linked, and each one under an anchored root.
    const atts = new Map((Array.isArray(b.attestations) ? b.attestations : []).map((a) => [a.trace_id, a]));
    const traces = Array.isArray(b.traces) ? b.traces : [];
    let prev: Hex32 | null = null;
    traces.forEach((t, i) => {
      const id = typeof t?.trace_id === "string" ? t.trace_id : `#${i}`;
      const errs = validateTrace(t);
      if (errs.length) { fail(`trace ${id}: invalid (${errs[0]})`, id); prev = null; return; }
      if (t.instance_id !== b.instance_id || t.seq !== i || t.firmamint_attestation_id !== null) fail(`trace ${id}: not row ${i} of this instance`, id);
      if (i > 0 && prev !== null && t.prev_trace_hash !== prev) fail(`trace ${id}: does not link to the trace before`, id);
      const leaf = traceLeaf(t);
      prev = leaf;
      const a = atts.get(t.trace_id);
      if (!a) { fail(`trace ${id}: not anchored`, id); return; }
      const r = receipts.get(a.batch_id);
      if (!r) { fail(`trace ${id}: no anchor receipt for batch ${a.batch_id}`, id); return; }
      if (a.attestation_id !== attestationId(b.instance_id, a.batch_id, a.leaf_index) || a.root !== r.root
        || !Number.isSafeInteger(a.leaf_index) || a.leaf_index < 0 || a.leaf_index >= r.count) {
        fail(`trace ${id}: attestation does not match the anchor receipt`, id);
        return;
      }
      if (!Array.isArray(a.proof) || !verifyMerkleProof(leaf, a.proof, r.root)) {
        fail(`trace ${id}: Merkle proof does not lead to the anchored root of batch ${a.batch_id}`, id);
        return;
      }
      if (needL1 && (r.l1 === null || r.l2_block_hash === null)) return;
      if (unproven.has(a.batch_id)) { fail(`trace ${id}: batch ${a.batch_id} has no valid anchor tx inclusion proof`, id); return; }
      verified++;
    });
    if (atts.size !== traces.length) fail("attestations: not one per trace");
    if (typeof b.keys?.owner_private_key !== "string" || typeof b.keys?.anchor_private_key !== "string"
      || typeof b.keys?.manifest_private_key !== "string" || b.keys.data_label !== DATA_LABEL) {
      fail("keys: missing or not marked SIMULATED");
    }
    if (b.l1_note === L1_PUBLICATION_NOTE) {
      // FM-31 part 4: "publication proven" is claimed for every anchor, so every anchor must carry a verified l1_inclusion.
      const anchors = Array.isArray(b.anchors) ? b.anchors : [];
      if (anchors.length === 0) fail("l1_note says publication proven, but the bundle has no anchors");
      for (const r of anchors) {
        if (r && (r.l1_inclusion === undefined || r.l1_inclusion === null)) fail(`anchor ${String(r.batch_id)}: l1_note says publication proven, but it has no l1_inclusion`);
      }
    }
  } catch (e) {
    fail(`bundle unreadable: ${e instanceof Error ? e.message : String(e)}`);
  }
  return { ok: problems.length === 0, problems, traceIds: [...bad], verified, published };
}

/** The refused schema value for an error message: quoted, at most 80 characters, or its type if not a string. */
function describeSchema(schema: unknown): string {
  if (typeof schema !== "string") return `(schema ${schema === undefined ? "missing" : `is ${schema === null ? "null" : typeof schema}`})`;
  return JSON.stringify(schema.length > 80 ? `${schema.slice(0, 80)}…` : schema);
}

/** Hash of a bundle (what a restore trace names; never the content). */
export function bundleHash(bundle: ExportBundle): Hex32 {
  return hashCanonical({ body_hash: hashCanonical(bundle.body), signature: bundle.signature.signature });
}

/** The bundle as one canonical JSON text (what goes into the bundle file). */
export function serializeBundle(bundle: ExportBundle): string {
  return `${canonicalJson(bundle)}\n`;
}
