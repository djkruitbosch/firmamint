// Instance runtime (FM-16, docs/plan.md milestone step 1). SIMULATED / PROTOTYPE.
//
// One THEOS-IS instance = one directory of its own plus its own keys, and nothing shared with another instance:
//   <root>/<instance_id>/
//     instance.json   public facts only: id, chain id, owner and anchor-key addresses, manifest public key
//     manifest.json   the current signed manifest (v1.0.0 at creation; replaced by an upgrade, FM-19)
//     manifests.jsonl every signed manifest so far, oldest first (append-only; each links to the one before)
//     traces.jsonl    the instance's append-only trace store (one JSON line per trace, never rewritten)
//     data/<type>.jsonl  its own SIMULATED data, one append-only file per data type in the manifest
//     received/<from>/<type>.jsonl  copies read from another instance under a delete-on-revoke consent (FM-43);
//                     deleted when that consent is revoked (src/federation.ts), apart from the instance's own data
//     anchors.jsonl   the anchoring queue (FM-18, src/anchor-loop.ts): sealed batches (trace ids, leaf hashes, root)
//                     and which of them are anchored; append-only, so batches survive a chain outage on disk
// Federation (FM-20, src/federation.ts): a human grants / revokes another instance read access to one data type on
// the chain; a read is served only while the chain says that consent is active, and is traced on both sides.
// A runtime halt flag (FM-17, kill switch level 1, exit criterion E9) stops all of the instance's agent actions until
// a human lifts it; halt, resume and refused attempts are traced. The agents themselves live in src/agent.ts.
// Keys: an Ed25519 manifest key, an owner key and an anchor key, generated fresh per instance and held in memory
// only (never written to the directory, printed or logged). On-chain only the id, the keys' addresses, and the
// manifest's hash + version go through the ChainAdapter: never the manifest, traces or data.

import { buildInclusion } from "./inclusion.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANCHOR_QUEUE_FILE, AnchorLoop, verifyTraceOnChain, type AnchoredBatch, type SealedBatch } from "./anchor-loop.js";
import { chainKeyFromPrivateKey, newChainKey, type ChainKey } from "./adapter/keys.js";
import { ChainError, type ChainAdapter } from "./adapter/types.js";
import { canonicalJson, hashCanonical, type Hex32 } from "./canonical.js";
import { isFirmaDid, newDid, type FirmaDid } from "./did.js";
import { DATA_LABEL } from "./label.js";
import {
  MANIFEST_SCHEMA_ID, MANIFEST_SCHEMA_ID_V1, ON_REVOKE_DELETE_RECEIVED, checkManifestUpgrade, exportManifestPrivateKey,
  generateManifestKey, honoursOnRevoke, manifestHash, manifestKeyFromPrivate, onRevokeRule, signManifest, signWithManifestKey, verifyManifest, verifyManifestKeySignature,
  type InstanceManifest, type ManifestFederation, type ManifestKeyPair, type ManifestUpgradeProblem,
  type OnRevokeRule, type SignedManifest,
} from "./manifest.js";
import { approvalHash, checkHumanApproval, policyGate, type HumanApproval, type RefusalReason } from "./agent.js";
import {
  CONSENT_GRANT, CONSENT_REVOKE, FEDERATED_DELETE, FEDERATED_DELETE_OVERDUE, FEDERATED_DELETE_SCHEMA_ID,
  FEDERATED_READ, FEDERATION_REQUEST_SCHEMA_ID, FEDERATION_RESPONSE_SCHEMA_ID,
  consentSubject, federatedDeletionHash, federatedRecordHash, federationRequestHash, federationResponseHash,
  newFederationRequest,
  type ConsentRefusal, type ConsentResult, type DeleteOnRevokeResult, type DeletionRefusal, type DeletionVerifyResult,
  type FederatedDeletion, type FederatedReadResult, type FederationResponse, type ServeRefusal, type ServeResult,
  type SignedFederatedDeletion, type SignedFederationRequest,
} from "./federation.js";
import { TraceStore, validateTrace, type TraceDraft, type TraceEvent } from "./trace.js";
import {
  BundleError, EXPORT_SCHEMA_ID, L1_PUBLICATION_NOTE, L1_REFERENCE_NOTE, bundleHash, verifyBundleOffline,
  type AnchorReceipt, type ExportBody, type ExportBundle,
} from "./export.js";
import type { L1InclusionProof } from "./l1-proof.js";

const SLUG = /^[a-z][a-z0-9_.-]{0,63}$/;

/** The chain keys an instance hands to `connect` so its adapter can send for its owner and anchor key. */
export interface InstanceChainKeys {
  owner: ChainKey;
  anchor: ChainKey;
}

export interface CreateInstanceOptions {
  /** Parent directory; the instance gets `<root>/<instance_id>/`, which must not exist yet. */
  root: string;
  /** Display name; " (SIMULATED / PROTOTYPE)" is appended. */
  name: string;
  /** Data types this instance holds (slugs, unique). */
  dataTypes: string[];
  /** Role of the instance's one simulated agent (a slug). */
  agentRole: string;
  /** Salt for the owner-bound instance id (FM-11); default: the name. */
  salt?: string;
  /**
   * Connect this instance to the chain with its own keys. EvmAdapter: a connection holding only these two private
   * keys (each instance its own sender); LocalAdapter: the shared in-memory chain (it needs no keys).
   */
  connect(keys: InstanceChainKeys): Promise<ChainAdapter>;
  /** Manifest issued_at; default now. */
  issuedAt?: string;
  /** The policy gate's allow-list (manifest `policy.allowed_actions`); default DEFAULT_ALLOWED_ACTIONS. */
  allowedActions?: string[];
  /** Allowed actions that need a human approval; default DEFAULT_HUMAN_APPROVAL_REQUIRED_FOR. */
  humanApprovalRequiredFor?: string[];
  /** Anchoring trigger (FM-18): seal and send a batch every N traces; 0 = by hand only (`anchor()`). Default 0. */
  anchorEvery?: number;
  /** The instance clock: occurred_at of a trace that gives none, and the anchoring queue's times. Default now. */
  clock?: () => Date;
}

/** FM-31 part 4: options of `exportBundle`. */
export interface ExportOptions {
  /** The batch inclusion proof of one anchor receipt (reads only; `l1InclusionProvider` in src/adapter/l1-inclusion.ts). */
  l1Inclusion?: (anchor: AnchorReceipt) => Promise<L1InclusionProof>;
}

export interface RestoreOptions {
  /** The exported bundle (checked offline and against the chain before anything is written). */
  bundle: ExportBundle;
  /** Parent directory; the instance gets `<root>/<instance_id>/`, which must not exist yet or be empty. */
  root: string;
  /** The new operator's owner key (a fresh SIMULATED testnet key). */
  newOwner: ChainKey;
  /** The new operator's human DID: the actor of the `restore.instance` trace. */
  by: FirmaDid;
  /**
   * Connect with the keys the restore sends with: the new owner, the fresh anchor key, and the bundled previous owner
   * key (only for step 1 of the transfer). EvmAdapter: a connection holding these three keys.
   */
  connect(keys: InstanceChainKeys & { previousOwner: ChainKey }): Promise<ChainAdapter>;
  anchorEvery?: number;
  clock?: () => Date;
}

export const MANIFEST_HISTORY_FILE = "manifests.jsonl";

/** The policy-gate action of a manifest upgrade (FM-19). */
export const CHANGE_MANIFEST = "change-manifest";

/** What a manifest upgrade may change; the rest is carried over from the current manifest. */
export interface ManifestChanges {
  name?: string;
  workflows?: InstanceManifest["workflows"];
  /** Only additions: an upgrade never drops a data type (checkManifestUpgrade). */
  data_types?: string[];
  policy?: InstanceManifest["policy"];
  /** FM-43: delete-on-revoke rules; setting it moves the manifest to schema v1. */
  federation?: ManifestFederation;
}

/** A proposed manifest upgrade, waiting for a human approval (FM-19). Hashes and versions only. */
export interface ManifestUpgradeProposal {
  instance_id: string;
  proposer_did: FirmaDid;
  action: typeof CHANGE_MANIFEST;
  from_hash: Hex32;
  from_version: string;
  to_hash: Hex32;
  to_version: string;
  proposal_trace_id: string;
  proposal_hash: Hex32;
  /** Always true: a manifest change is high-impact, so no manifest can switch its approval off (hard floor). */
  needs_approval: true;
  policy: { gate: "allow" | "deny"; rule: string };
}

export type ManifestUpgradeResult =
  | { status: "proposed"; proposal: ManifestUpgradeProposal }
  | { status: "done"; proposal: ManifestUpgradeProposal; trace: Readonly<TraceEvent> }
  | { status: "denied"; proposal: ManifestUpgradeProposal; trace: Readonly<TraceEvent> }
  | { status: "refused"; reason: ManifestUpgradeProblem | RefusalReason; trace: Readonly<TraceEvent> }
  | { status: "halted"; trace: Readonly<TraceEvent> };

export const DEFAULT_ALLOWED_ACTIONS: readonly string[] = Object.freeze(["log-reading", "share-data", "change-manifest"]);
export const DEFAULT_HUMAN_APPROVAL_REQUIRED_FOR: readonly string[] = Object.freeze(["share-data", "change-manifest"]);

/** Why a halt or resume was refused: only a human who is not one of the instance's agents may halt or resume. */
export class HaltError extends Error {
  constructor(readonly code: "agent-may-not-halt" | "agent-may-not-resume" | "already-halted" | "not-halted") {
    super(`runtime halt: ${code}`);
    this.name = "HaltError";
  }
}

/** What instance.json holds: public facts only, no secret. */
export interface InstanceInfo {
  data_label: typeof DATA_LABEL;
  instance_id: string;
  chain_id: number;
  owner: string;
  anchor_key: string;
  manifest_public_key: `0x${string}`;
}

export class Instance {
  readonly id: string;
  readonly dir: string;
  readonly chain: ChainAdapter;
  readonly agentDid: FirmaDid;
  readonly #keys: InstanceChainKeys;
  readonly #manifestKey: ManifestKeyPair;
  readonly #traces: TraceStore;
  readonly #clock: () => Date;
  readonly #anchoring: AnchorLoop;
  #signed: SignedManifest;
  readonly #history: SignedManifest[];
  #pendingUpgrade: { proposal: ManifestUpgradeProposal; next: SignedManifest } | null = null;
  #halted = false;
  /** Consents this instance granted, by `<to>/<data type>`: who granted and the grant row's hash (FM-20). */
  readonly #grants = new Map<string, { by: FirmaDid; grantHash: Hex32 }>();
  /** Request ids this instance has answered (served or refused), so a request can't be replayed. */
  readonly #seenRequests = new Set<string>();
  /** FM-43, sharer side: hashes of the records served per `<to>/<type>` since the grant (in memory, like #grants). */
  readonly #sent = new Map<string, Set<Hex32>>();
  /** FM-43, sharer side: deletions owed after a revoke, per `<to>/<type>`. */
  readonly #owedDeletes = new Map<string, {
    consent_id: Hex32; to: string; data_type: string; revoke_block: number; within: number; hashes: Hex32[];
    status: "pending" | "verified" | "overdue";
  }>();
  /** FM-43, receiver side: copies held under a delete-on-revoke consent, per `<from>/<type>`. */
  readonly #received = new Map<string, { from: string; data_type: string; rule: OnRevokeRule; hashes: Set<Hex32> }>();
  /** FM-43, receiver side: the deletions done, per `<from>/<type>`, newest last. */
  readonly #deletions = new Map<string, { deletion: FederatedDeletion; trace_id: string }[]>();

  private constructor(a: {
    id: string; dir: string; chain: ChainAdapter; keys: InstanceChainKeys; manifestKey: ManifestKeyPair;
    signed: SignedManifest; anchorEvery: number; clock: () => Date;
    /** A restore (FM-21): the manifest history and the trace store from the bundle. */
    history?: SignedManifest[]; traces?: TraceStore;
  }) {
    this.id = a.id;
    this.dir = a.dir;
    this.chain = a.chain;
    this.#keys = a.keys;
    this.#manifestKey = a.manifestKey;
    this.#signed = a.signed;
    this.#history = a.history ? structuredClone(a.history) : [a.signed];
    this.agentDid = a.signed.manifest.agents[0]!.did;
    this.#traces = a.traces ?? new TraceStore(a.id);
    this.#clock = a.clock;
    this.#anchoring = new AnchorLoop({
      store: this.#traces, chain: a.chain, anchorKey: a.keys.anchor.address, queueFile: join(a.dir, ANCHOR_QUEUE_FILE),
      every: a.anchorEvery, clock: a.clock,
    });
  }

  /**
   * Create a fresh instance: new keys, its own directory, a signed manifest v1.0.0, then `registerInstance` and
   * `setManifest` (hash + version) through the adapter.
   */
  static async create(o: CreateInstanceOptions): Promise<Instance> {
    if (!o.name.trim()) throw new Error("name: empty");
    if (!SLUG.test(o.agentRole)) throw new Error("agentRole: not a slug");
    if (o.dataTypes.length === 0 || o.dataTypes.some((t) => !SLUG.test(t)) || new Set(o.dataTypes).size !== o.dataTypes.length) {
      throw new Error("dataTypes: one or more unique slugs");
    }
    const anchorEvery = o.anchorEvery ?? 0;
    if (!Number.isSafeInteger(anchorEvery) || anchorEvery < 0) throw new Error("anchorEvery: integer >= 0");
    const clock = o.clock ?? (() => new Date());
    const keys: InstanceChainKeys = { owner: newChainKey(), anchor: newChainKey() };
    const manifestKey = generateManifestKey();
    const chain = await o.connect(keys);
    const salt = o.salt ?? o.name;
    const id = chain.instanceIdFor(keys.owner.address, salt);
    const dir = join(o.root, id);
    if (existsSync(dir)) throw new Error(`instance directory exists already: ${dir}`);

    const manifest: InstanceManifest = {
      schema: MANIFEST_SCHEMA_ID,
      data_label: DATA_LABEL,
      instance_id: id,
      version: "1.0.0",
      name: `${o.name} (${DATA_LABEL})`,
      operator_did: newDid(),
      issued_at: o.issuedAt ?? clock().toISOString(),
      agents: [{ did: newDid(), role: o.agentRole }],
      workflows: [{ id: "simulated-log", version: "0.1.0" }],
      data_types: [...o.dataTypes],
      policy: {
        policy_gate: true,
        allowed_actions: [...(o.allowedActions ?? DEFAULT_ALLOWED_ACTIONS)],
        human_approval_required_for: [...(o.humanApprovalRequiredFor ?? DEFAULT_HUMAN_APPROVAL_REQUIRED_FOR)],
      },
      previous_manifest_hash: null,
    };
    const signed = signManifest(manifest, manifestKey);

    mkdirSync(join(dir, "data"), { recursive: true, mode: 0o700 });
    const info: InstanceInfo = {
      data_label: DATA_LABEL, instance_id: id, chain_id: chain.chainId, owner: keys.owner.address,
      anchor_key: keys.anchor.address, manifest_public_key: manifestKey.publicKeyHex,
    };
    writeFileSync(join(dir, "instance.json"), `${JSON.stringify(info, null, 2)}\n`, { flag: "wx" });
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(signed, null, 2)}\n`, { flag: "wx" });
    writeFileSync(join(dir, MANIFEST_HISTORY_FILE), `${canonicalJson(signed)}\n`, { flag: "wx" });
    writeFileSync(join(dir, "traces.jsonl"), "", { flag: "wx" });
    writeFileSync(join(dir, ANCHOR_QUEUE_FILE), "", { flag: "wx" });
    for (const t of o.dataTypes) writeFileSync(join(dir, "data", `${t}.jsonl`), "", { flag: "wx" });

    const reg = await chain.registerInstance(keys.owner.address, { salt, anchorKey: keys.anchor.address });
    if (reg.instanceId !== id) throw new Error("registerInstance gave another id than instanceIdFor");
    await chain.setManifest(keys.owner.address, { instanceId: id, manifestHash: manifestHash(manifest), version: manifest.version });

    return new Instance({ id, dir, chain, keys, manifestKey, signed, anchorEvery, clock });
  }

  // ---- Export and restore (FM-21, docs/plan.md milestone step 5; exit criteria E1, E5, E7) ----
  //
  // export   a human (never an agent) exports: `export.instance` row, then every trace is sealed and anchored (the
  //          export row too), so the bundle's every trace verifies offline. Refused while traces are still queued
  //          (chain down). The bundle (src/export.ts) is signed with the manifest key and holds SIMULATED keys.
  // restore  into `<root>/<instance_id>/`, which must not exist or be empty, under a new operator (a new owner key):
  //          1. the bundle's offline check (signature, manifests, every trace's proof -> receipt -> L2 -> L1);
  //          2. every trace against the on-chain anchors (adapter reads only), and the instance record and receipts;
  //          3. FM-11's two-step transfer: the bundled owner key proposes, the new owner accepts;
  //          4. the new owner revokes the old anchor key, then sets a fresh one (so the old one can't anchor, E7);
  //          5. the files are written and a `restore.instance` row is traced; the caller then anchors a new batch.
  //          A step already done on the chain (a restore run that stopped half-way) is not repeated.
  // Not carried over: the in-memory federation grants and seen request ids (FM-20), the delete-on-revoke state (FM-43:
  // served hashes, owed deletions, received copies under received/) and the halt flag; the new
  // operator grants consent again if needed.

  /**
   * Export this instance as one signed `firmamint.export/v0` bundle; see the flow above. FM-31 part 4: with
   * `l1Inclusion` (an OP Stack chain with an op-node, e.g. the local devnet), every anchor receipt also gets its
   * `l1_inclusion` (the batch inclusion block and its proof) and the bundle's note says "publication proven"; a lookup
   * that fails makes the export throw, naming the batch, so a bundle never claims publication it can't prove.
   */
  async exportBundle(by: FirmaDid, opts: ExportOptions = {}): Promise<ExportBundle> {
    if (this.isAgent(by)) throw new Error("export: only a human operator may export an instance");
    this.record({
      actor_did: by, actor_kind: "human", action: "export.instance",
      subject_hash: hashCanonical({ instance_id: this.id, action: "export.instance", manifest: this.manifestHash, data_label: DATA_LABEL }),
      policy: { gate: "allow", rule: "human-export" }, approval: { required: false, approver_did: null, approval_hash: null },
    });
    await this.anchor();
    if (this.#anchoring.queued().length > 0 || this.#anchoring.unsealed().length > 0) {
      throw new Error("export: some traces are not anchored yet (chain down?); try again when the chain answers");
    }
    const lines = this.#anchoring.queueLines();
    const anchors: AnchorReceipt[] = [];
    for (const l of lines.filter((x): x is AnchoredBatch => x.event === "anchored")) {
      const on = await this.chain.getAnchor(this.id, l.batch_id);
      if (!on || on.root !== l.root) throw new Error(`export: batch ${l.batch_id} is not on-chain as queued`);
      const ref = await this.chain.blockRef(on.block);
      // FM-30 (E5): the anchor tx's receipt with its trie proof against the L2 header, where the chain has blocks.
      const blk = await this.chain.blockReceipts(on.block);
      const inclusion = blk
        ? buildInclusion(blk.header, blk.receipts, {
          anchorContract: blk.anchorContract, root: on.root, batchId: l.batch_id, tx: l.tx === "already-on-chain" ? undefined : l.tx,
        })
        : null;
      anchors.push({
        batch_id: l.batch_id, root: on.root, count: on.count, tx: l.tx, l2_block: on.block, l2_block_hash: ref.hash, l1: ref.l1, inclusion,
      });
    }
    if (opts.l1Inclusion) {
      if (anchors.length === 0) throw new Error("export: l1Inclusion asked for, but the instance has no anchored batch");
      for (const a of anchors) {
        try {
          a.l1_inclusion = await opts.l1Inclusion(a);
        } catch (e) {
          throw new Error(`export: batch ${a.batch_id}: no L1 inclusion proof (${e instanceof Error ? e.message : String(e)})`);
        }
      }
    }
    const rows = this.#traces.rows();
    const body: ExportBody = {
      schema: EXPORT_SCHEMA_ID, data_label: DATA_LABEL, instance_id: this.id, chain_id: this.chain.chainId,
      exported_at: this.#clock().toISOString(), info: this.readInfo(), manifests: structuredClone(this.#history),
      data: Object.fromEntries(this.#signed.manifest.data_types.map((t) => [t, this.readStoredData(t)])),
      traces: structuredClone(rows) as TraceEvent[],
      attestations: rows.map((r) => ({ trace_id: r.trace_id, ...structuredClone(this.#traces.attestation(r.trace_id)!) })),
      anchor_queue: lines, l1_note: opts.l1Inclusion ? L1_PUBLICATION_NOTE : L1_REFERENCE_NOTE, anchors,
      keys: {
        data_label: DATA_LABEL, owner_private_key: this.#keys.owner.privateKey,
        anchor_private_key: this.#keys.anchor.privateKey, manifest_private_key: exportManifestPrivateKey(this.#manifestKey),
      },
    };
    return {
      body,
      signature: { alg: "ed25519", public_key: this.manifestPublicKey, signature: signWithManifestKey(body, this.#manifestKey) },
    };
  }

  /** Restore an exported instance under a new operator; see the flow above. Throws BundleError naming bad traces. */
  static async restore(o: RestoreOptions): Promise<Instance> {
    const check = verifyBundleOffline(o.bundle);
    if (!check.ok) throw new BundleError(check.problems, check.traceIds);
    const b = o.bundle.body;
    const traces = TraceStore.load(b.instance_id, b.traces, b.attestations);
    const dir = join(o.root, b.instance_id);
    if (existsSync(dir) && readdirSync(dir).length > 0) throw new Error(`restore: ${dir} is not a clean, empty directory`);
    const previousOwner = chainKeyFromPrivateKey(b.keys.owner_private_key);
    if (previousOwner.address !== b.info.owner) throw new Error("restore: the bundled owner key is not the instance's owner");
    if (o.newOwner.address === previousOwner.address) throw new Error("restore: the new operator must use a new owner key");
    const manifestKey = manifestKeyFromPrivate(b.keys.manifest_private_key);
    if (manifestKey.publicKeyHex !== b.info.manifest_public_key) throw new Error("restore: the bundled manifest key does not match");
    const anchor = newChainKey();
    const anchorEvery = o.anchorEvery ?? 0;
    const clock = o.clock ?? (() => new Date());
    const chain = await o.connect({ owner: o.newOwner, anchor, previousOwner });
    if (chain.chainId !== b.chain_id) throw new Error(`restore: bundle is for chain ${b.chain_id}, adapter is on ${chain.chainId}`);

    // 2. The chain (reads only): the instance, its current manifest, every receipt and every trace.
    const signed = b.manifests[b.manifests.length - 1]!;
    const rec = await chain.getInstance(b.instance_id);
    if (!rec) throw new Error("restore: the instance is not on this chain");
    if (rec.owner !== previousOwner.address && rec.owner !== o.newOwner.address) throw new Error("restore: the instance has another owner on-chain");
    if (rec.manifestHash !== manifestHash(signed.manifest)) throw new Error("restore: the on-chain manifest is not the bundle's current one");
    for (const r of b.anchors) {
      const on = await chain.getAnchor(b.instance_id, r.batch_id);
      if (!on || on.root !== r.root || on.count !== r.count || on.block !== r.l2_block) {
        throw new Error(`restore: anchor receipt of batch ${r.batch_id} does not match the chain`);
      }
    }
    const failed: string[] = [];
    for (const row of traces.rows()) {
      if (!(await chain.verifyTrace(traces.get(row.trace_id)!, traces.attestation(row.trace_id)!))) failed.push(row.trace_id);
    }
    if (failed.length) throw new BundleError(failed.map((id) => `trace ${id}: does not verify on-chain`), failed);

    // 3. Two-step owner transfer (FM-11), then 4. the old anchor key revoked and a fresh one set.
    if (rec.owner === previousOwner.address) {
      if (rec.pendingOwner !== o.newOwner.address) {
        await chain.transferInstanceOwnership(previousOwner.address, { instanceId: b.instance_id, newOwner: o.newOwner.address });
      }
      await chain.acceptInstanceOwnership(o.newOwner.address, { instanceId: b.instance_id });
    }
    const now = await chain.getInstance(b.instance_id);
    for (const k of new Set([b.info.anchor_key, now!.anchorKey])) {
      if (!(await chain.isKeyRevoked(b.instance_id, k))) await chain.revokeKey(o.newOwner.address, { instanceId: b.instance_id, key: k });
    }
    await chain.setAnchorKey(o.newOwner.address, { instanceId: b.instance_id, newKey: anchor.address });

    // 5. The instance's files, from the bundle.
    mkdirSync(join(dir, "data"), { recursive: true, mode: 0o700 });
    const info: InstanceInfo = {
      data_label: DATA_LABEL, instance_id: b.instance_id, chain_id: chain.chainId, owner: o.newOwner.address,
      anchor_key: anchor.address, manifest_public_key: manifestKey.publicKeyHex,
    };
    writeFileSync(join(dir, "instance.json"), `${JSON.stringify(info, null, 2)}\n`, { flag: "wx" });
    writeFileSync(join(dir, "manifest.json"), `${JSON.stringify(signed, null, 2)}\n`, { flag: "wx" });
    writeFileSync(join(dir, MANIFEST_HISTORY_FILE), b.manifests.map((m) => `${canonicalJson(m)}\n`).join(""), { flag: "wx" });
    writeFileSync(join(dir, "traces.jsonl"), traces.rows().map((r) => `${canonicalJson(r)}\n`).join(""), { flag: "wx" });
    writeFileSync(join(dir, ANCHOR_QUEUE_FILE), b.anchor_queue.map((l) => `${canonicalJson(l)}\n`).join(""), { flag: "wx" });
    for (const t of signed.manifest.data_types) {
      const recs = b.data[t] ?? [];
      writeFileSync(join(dir, "data", `${t}.jsonl`), recs.map((r) => `${canonicalJson(r)}\n`).join(""), { flag: "wx" });
    }
    const inst = new Instance({
      id: b.instance_id, dir, chain, keys: { owner: o.newOwner, anchor }, manifestKey, signed, anchorEvery, clock,
      history: b.manifests, traces,
    });
    inst.record({
      actor_did: o.by, actor_kind: "human", action: "restore.instance", subject_hash: bundleHash(o.bundle),
      policy: { gate: "allow", rule: "human-restore" }, approval: { required: false, approver_did: null, approval_hash: null },
    });
    return inst;
  }

  /** The owner's address (sends registry writes for this instance). */
  get owner(): string {
    return this.#keys.owner.address;
  }

  /** The anchor key's address (may only post anchors). */
  get anchorKey(): string {
    return this.#keys.anchor.address;
  }

  /** The manifest signing key's raw Ed25519 public key. */
  get manifestPublicKey(): `0x${string}` {
    return this.#manifestKey.publicKeyHex;
  }

  /** The current signed manifest (in memory). */
  get signedManifest(): SignedManifest {
    return this.#signed;
  }

  get manifestHash(): Hex32 {
    return manifestHash(this.#signed.manifest);
  }

  get traces(): TraceStore {
    return this.#traces;
  }

  /** Every signed manifest of this instance so far, oldest first (a copy). */
  get manifestHistory(): readonly SignedManifest[] {
    return structuredClone(this.#history);
  }

  /** The lines of manifests.jsonl, parsed. */
  readStoredManifestHistory(): SignedManifest[] {
    return readFileSync(join(this.dir, MANIFEST_HISTORY_FILE), "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l) as SignedManifest);
  }

  /** The signed manifest as stored in this instance's directory. */
  readStoredManifest(): SignedManifest {
    return JSON.parse(readFileSync(join(this.dir, "manifest.json"), "utf8")) as SignedManifest;
  }

  /** The public facts in instance.json. */
  readInfo(): InstanceInfo {
    return JSON.parse(readFileSync(join(this.dir, "instance.json"), "utf8")) as InstanceInfo;
  }

  /**
   * The stored manifest verifies with this instance's key, and the chain holds its hash (sha256 of the canonical
   * JSON) and version as the instance's current manifest, owned by this instance's owner.
   */
  async verifyOnChain(): Promise<boolean> {
    const stored = this.readStoredManifest();
    if (!verifyManifest(stored, this.manifestPublicKey)) return false;
    if (stored.manifest.instance_id !== this.id) return false;
    const rec = await this.chain.getInstance(this.id);
    return rec !== null && rec.owner === this.owner && rec.manifestHash === manifestHash(stored.manifest)
      && rec.manifestVersion === stored.manifest.version;
  }

  /**
   * Append a trace (the one write path for humans and agents) to the store and to traces.jsonl, then run the
   * anchoring trigger (FM-18). Never waits for or fails on the chain: an outage only leaves batches queued.
   */
  record(draft: TraceDraft): Readonly<TraceEvent> {
    const row = this.#traces.append({ ...draft, occurred_at: draft.occurred_at ?? this.#clock().toISOString() });
    appendFileSync(join(this.dir, "traces.jsonl"), `${canonicalJson(row)}\n`);
    this.#anchoring.onRecorded();
    return row;
  }

  /** Append one SIMULATED record to this instance's own data for `dataType` (append-only). */
  putData(dataType: string, record: Record<string, unknown>): void {
    if (!this.#signed.manifest.data_types.includes(dataType)) throw new Error(`data type not in the manifest: ${dataType}`);
    appendFileSync(join(this.dir, "data", `${dataType}.jsonl`), `${canonicalJson({ ...record, data_label: DATA_LABEL })}\n`);
  }

  /** The lines of traces.jsonl, parsed. */
  readStoredTraces(): TraceEvent[] {
    return readFileSync(join(this.dir, "traces.jsonl"), "utf8").split("\n").filter(Boolean)
      .map((l) => JSON.parse(l) as TraceEvent);
  }

  /** True while the runtime halt flag is set: no agent action runs (src/agent.ts checks it before every step). */
  get halted(): boolean {
    return this.#halted;
  }

  /** True if `did` is one of the agents in this instance's manifest. */
  isAgent(did: string): boolean {
    return this.#signed.manifest.agents.some((a) => a.did === did);
  }

  /** Set the runtime halt flag (kill switch level 1). Only a human, never one of the instance's agents; traced. */
  halt(by: FirmaDid, occurredAt?: string): Readonly<TraceEvent> {
    return this.#setHalt(true, by, occurredAt);
  }

  /** Lift the runtime halt flag. Only a human, never one of the instance's agents; traced. */
  resume(by: FirmaDid, occurredAt?: string): Readonly<TraceEvent> {
    return this.#setHalt(false, by, occurredAt);
  }

  #setHalt(halt: boolean, by: FirmaDid, occurredAt?: string): Readonly<TraceEvent> {
    const action = halt ? "runtime.halt" : "runtime.resume";
    const subject = hashCanonical({ instance_id: this.id, action, data_label: DATA_LABEL });
    const agent = this.isAgent(by);
    const refused: HaltError["code"] | null = agent ? (halt ? "agent-may-not-halt" : "agent-may-not-resume")
      : this.#halted === halt ? (halt ? "already-halted" : "not-halted") : null;
    const draft = {
      actor_did: by, actor_kind: agent ? "agent" as const : "human" as const, action, subject_hash: subject,
      policy: refused ? { gate: "deny" as const, rule: refused } : { gate: "allow" as const, rule: "human-kill-switch" },
      approval: { required: false, approver_did: null, approval_hash: null }, occurred_at: occurredAt,
    };
    const row = this.record(draft);
    if (refused) throw new HaltError(refused);
    this.#halted = halt;
    return row;
  }

  // ---- Manifest upgrade (FM-19, docs/plan.md milestone step 3) ----
  //
  // propose  `propose.change-manifest` row (subject: the new manifest's hash). The new manifest must be a valid
  //          upgrade (checkManifestUpgrade: signed with this instance's manifest key, linked to the current one via
  //          previous_manifest_hash, higher version); if not: `refuse.change-manifest` row (rule = the problem), end.
  //          Then `gate.change-manifest` row: the CURRENT manifest's policy decides allow / deny. Allowed, it always
  //          needs a human approval (a hard floor, like a send that leaves the instance).
  // execute  no valid approval: `refuse.change-manifest` row, end. Valid: `approve.change-manifest` row (the human),
  //          then `setManifest` (hash + version) with the owner key, and only after the chain took it: manifest.json
  //          and manifests.jsonl, the in-memory manifest (the agent runs under it from its next step), and the
  //          `change-manifest` row carrying the approval. A chain error leaves the old manifest in place and throws.
  // While halted, both steps are refused with a `halted.change-manifest` row.

  /** A draft of the next manifest: the current one with `changes`, linked to it, unsigned. */
  draftManifestUpgrade(a: { version: string; changes?: ManifestChanges; issuedAt?: string }): InstanceManifest {
    const cur = structuredClone(this.#signed.manifest);
    const c = structuredClone(a.changes ?? {});
    return {
      ...cur,
      ...(c.name !== undefined ? { name: c.name } : {}),
      ...(c.workflows !== undefined ? { workflows: c.workflows } : {}),
      ...(c.data_types !== undefined ? { data_types: c.data_types } : {}),
      ...(c.policy !== undefined ? { policy: c.policy } : {}),
      ...(c.federation !== undefined ? { schema: MANIFEST_SCHEMA_ID_V1, federation: c.federation } : {}),
      version: a.version,
      issued_at: a.issuedAt ?? this.#clock().toISOString(),
      previous_manifest_hash: manifestHash(this.#signed.manifest),
    };
  }

  /** Sign a manifest of this instance with its manifest key (the key never leaves the instance). */
  signManifestDraft(m: InstanceManifest): SignedManifest {
    if (m.instance_id !== this.id) throw new Error("signManifestDraft: not this instance's manifest");
    return signManifest(m, this.#manifestKey);
  }

  /** Propose `next` as the instance's new manifest; see the flow above. `by` is the agent or a human operator. */
  proposeManifestUpgrade(by: FirmaDid, next: SignedManifest): ManifestUpgradeResult {
    if (this.#pendingUpgrade) throw new Error("proposeManifestUpgrade: an upgrade is still pending (execute it first)");
    const actor_kind = this.isAgent(by) ? "agent" as const : "human" as const;
    const noApproval = { required: false, approver_did: null, approval_hash: null };
    if (this.#halted) return { status: "halted", trace: this.#upgradeHaltedRow(by) };

    const problem = checkManifestUpgrade(this.#signed, next, this.manifestPublicKey);
    // The hash of what was proposed, even if it is not a valid manifest (never the content itself).
    const to_hash = hashCanonical(next?.manifest ?? null);
    const proposeRow = this.record({
      actor_did: by, actor_kind, action: `propose.${CHANGE_MANIFEST}`, subject_hash: to_hash,
      policy: { gate: "allow", rule: "may-propose" }, approval: noApproval,
    });
    if (problem) {
      const trace = this.record({
        actor_did: by, actor_kind, action: `refuse.${CHANGE_MANIFEST}`, subject_hash: to_hash,
        policy: { gate: "deny", rule: problem }, approval: noApproval,
      });
      return { status: "refused", reason: problem, trace };
    }
    const g = policyGate(this.#signed.manifest.policy, CHANGE_MANIFEST, false);
    const policy = g.gate === "deny" ? { gate: g.gate, rule: g.rule }
      : { gate: g.gate, rule: g.needsApproval ? g.rule : "change-manifest-needs-human-approval" };
    const proposal: ManifestUpgradeProposal = {
      instance_id: this.id, proposer_did: by, action: CHANGE_MANIFEST,
      from_hash: manifestHash(this.#signed.manifest), from_version: this.#signed.manifest.version,
      to_hash: manifestHash(next.manifest), to_version: next.manifest.version,
      proposal_trace_id: proposeRow.trace_id, proposal_hash: "0x", needs_approval: true, policy,
    };
    proposal.proposal_hash = hashCanonical({ ...proposal, proposal_hash: undefined, data_label: DATA_LABEL });
    const gateRow = this.record({
      actor_did: by, actor_kind, action: `gate.${CHANGE_MANIFEST}`, subject_hash: proposal.proposal_hash, policy,
      approval: noApproval,
    });
    if (policy.gate === "deny") return { status: "denied", proposal, trace: gateRow };
    this.#pendingUpgrade = { proposal, next: structuredClone(next) };
    return { status: "proposed", proposal: structuredClone(proposal) };
  }

  /** Run the pending upgrade with a human approval for exactly this proposal; see the flow above. */
  async executeManifestUpgrade(p: ManifestUpgradeProposal, approval?: HumanApproval): Promise<ManifestUpgradeResult> {
    const pending = this.#pendingUpgrade;
    if (!pending || p.proposal_hash !== pending.proposal.proposal_hash) {
      throw new Error("executeManifestUpgrade: not the pending upgrade");
    }
    const { proposal, next } = pending;
    const by = proposal.proposer_did;
    const actor_kind = this.isAgent(by) ? "agent" as const : "human" as const;
    const noApproval = { required: false, approver_did: null, approval_hash: null };
    if (this.#halted) return { status: "halted", trace: this.#upgradeHaltedRow(by) };

    const reason = checkHumanApproval(this, by, proposal, approval);
    if (reason) {
      this.#pendingUpgrade = null;
      const trace = this.record({
        actor_did: by, actor_kind, action: `refuse.${CHANGE_MANIFEST}`,
        subject_hash: approval ? approvalHash(approval) : proposal.proposal_hash,
        policy: { gate: "deny", rule: reason }, approval: noApproval,
      });
      return { status: "refused", reason, trace };
    }
    const h = approvalHash(approval!);
    this.record({
      actor_did: approval!.approver_did, actor_kind: "human", action: `approve.${CHANGE_MANIFEST}`, subject_hash: h,
      policy: { gate: "allow", rule: "human-approval" }, approval: noApproval,
    });
    this.#pendingUpgrade = null;
    // The chain first: if it refuses or is down, the instance keeps its current manifest.
    await this.chain.setManifest(this.owner, {
      instanceId: this.id, manifestHash: proposal.to_hash, version: proposal.to_version,
    });
    writeFileSync(join(this.dir, "manifest.json"), `${JSON.stringify(next, null, 2)}\n`);
    appendFileSync(join(this.dir, MANIFEST_HISTORY_FILE), `${canonicalJson(next)}\n`);
    this.#signed = next;
    this.#history.push(structuredClone(next));
    const trace = this.record({
      actor_did: by, actor_kind, action: CHANGE_MANIFEST, subject_hash: proposal.to_hash, policy: proposal.policy,
      approval: { required: true, approver_did: approval!.approver_did, approval_hash: h },
    });
    return { status: "done", proposal, trace };
  }

  /** Propose `next` and, if the gate allows it, execute it with whatever `approver` gives for the proposal. */
  async upgradeManifest(
    by: FirmaDid, next: SignedManifest, approver?: (p: ManifestUpgradeProposal) => HumanApproval | undefined,
  ): Promise<ManifestUpgradeResult> {
    const r = this.proposeManifestUpgrade(by, next);
    if (r.status !== "proposed") return r;
    return this.executeManifestUpgrade(r.proposal, approver?.(r.proposal));
  }

  #upgradeHaltedRow(by: FirmaDid): Readonly<TraceEvent> {
    return this.record({
      actor_did: by, actor_kind: this.isAgent(by) ? "agent" : "human", action: `halted.${CHANGE_MANIFEST}`,
      subject_hash: hashCanonical({ instance_id: this.id, action: CHANGE_MANIFEST, data_label: DATA_LABEL }),
      policy: { gate: "deny", rule: "runtime-halted" }, approval: { required: false, approver_did: null, approval_hash: null },
    });
  }

  // ---- Federation consent and reads (FM-20, docs/plan.md milestone step 4); the flow is in src/federation.ts ----

  /** A human grants instance `to` read access to one data type of this instance: `grantConsent` with the owner key. */
  grantConsent(by: FirmaDid, to: string, dataType: string, opts: { peerManifest?: SignedManifest } = {})
    : Promise<ConsentResult> {
    return this.#consent(CONSENT_GRANT, by, to, dataType, opts.peerManifest);
  }

  /** A human revokes that consent: `revokeConsent` with the owner key. Works while halted. */
  revokeConsent(by: FirmaDid, to: string, dataType: string): Promise<ConsentResult> {
    return this.#consent(CONSENT_REVOKE, by, to, dataType);
  }

  async #consent(
    action: typeof CONSENT_GRANT | typeof CONSENT_REVOKE, by: FirmaDid, to: string, dataType: string,
    peerManifest?: SignedManifest,
  ): Promise<ConsentResult> {
    const agent = this.isAgent(by);
    const subject = consentSubject(this.id, to, dataType);
    const draft = (gate: "allow" | "deny", rule: string): TraceDraft => ({
      actor_did: by, actor_kind: agent ? "agent" : "human", action: gate === "allow" ? action : `refuse.${action}`,
      subject_hash: subject, policy: { gate, rule }, approval: { required: false, approver_did: null, approval_hash: null },
    });
    const refused: ConsentRefusal | null = agent ? "agent-may-not-consent"
      : this.#halted && action === CONSENT_GRANT ? "runtime-halted"
      : to === this.id ? "same-instance"
      : !this.#signed.manifest.data_types.includes(dataType) ? "data-type-not-held" : null;
    if (refused) return { status: "refused", reason: refused, trace: this.record(draft("deny", refused)) };
    // FM-43: a type with an on-revoke rule is granted only to an instance whose on-chain manifest honours it.
    const rule = onRevokeRule(this.#signed.manifest, dataType);
    if (action === CONSENT_GRANT && rule) {
      const peer: ConsentRefusal | null = !(await this.#peerManifestOnChain(to, peerManifest)) ? "peer-manifest-not-verified"
        : !honoursOnRevoke(peerManifest!.manifest, rule.rule) ? "peer-does-not-honour-on-revoke" : null;
      if (peer) return { status: "refused", reason: peer, trace: this.record(draft("deny", peer)) };
    }
    let receipt;
    try {
      const a = { from: this.id, to, dataType };
      receipt = action === CONSENT_GRANT ? await this.chain.grantConsent(this.owner, a) : await this.chain.revokeConsent(this.owner, a);
    } catch (e) {
      if (!(e instanceof ChainError)) throw e; // chain down: nothing changed, nothing to trace as done
      const reason: ConsentRefusal = `chain-${(e.code ?? "refused").replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}`;
      return { status: "refused", reason, trace: this.record(draft("deny", reason)) };
    }
    const trace = this.record(draft("allow", "human-consent-decision"));
    const key = `${to}/${dataType}`;
    if (action === CONSENT_GRANT) this.#grants.set(key, { by, grantHash: hashCanonical(trace) });
    else {
      this.#grants.delete(key);
      // FM-43: what was served under this consent is now owed a deletion, if the type has a rule.
      const sent = [...(this.#sent.get(key) ?? [])].sort();
      this.#sent.delete(key);
      if (rule && sent.length) {
        this.#owedDeletes.set(key, {
          consent_id: subject, to, data_type: dataType, revoke_block: receipt.block, within: rule.delete_within_anchors,
          hashes: sent, status: "pending",
        });
      }
    }
    return { status: "done", receipt, trace };
  }

  /** Requester side, step 1: sign a request to instance `to` for one data type and trace it. */
  requestFederatedRead(by: FirmaDid, to: string, dataType: string)
    : { status: "requested"; request: SignedFederationRequest; trace: Readonly<TraceEvent> }
    | { status: "halted"; trace: Readonly<TraceEvent> } {
    const actor_kind = this.isAgent(by) ? "agent" as const : "human" as const;
    const noApproval = { required: false, approver_did: null, approval_hash: null };
    if (this.#halted) {
      return { status: "halted", trace: this.record({
        actor_did: by, actor_kind, action: `halted.${FEDERATED_READ}`, subject_hash: consentSubject(to, this.id, dataType),
        policy: { gate: "deny", rule: "runtime-halted" }, approval: noApproval,
      }) };
    }
    const request = newFederationRequest({ from: this.id, to, dataType, by, at: this.#clock().toISOString() });
    const trace = this.record({
      actor_did: by, actor_kind, action: `request.${FEDERATED_READ}`, subject_hash: federationRequestHash(request),
      policy: { gate: "allow", rule: "may-request" }, approval: noApproval,
    });
    return {
      status: "requested", trace,
      request: { request, manifest: structuredClone(this.#signed), signature: signWithManifestKey(request, this.#manifestKey) },
    };
  }

  /**
   * Server side: serve one data type to the requester only if the request verifies against the requester's on-chain
   * manifest hash and the chain says consent from this instance to the requester for that type is active. Traced.
   */
  async serveFederatedRead(signed: SignedFederationRequest): Promise<ServeResult> {
    const req = signed?.request;
    const subject = hashCanonical(req ?? null);
    const refuse = (reason: ServeRefusal): ServeResult => ({ status: "refused", reason, trace: this.record({
      actor_did: this.agentDid, actor_kind: "agent", action: `refuse.${FEDERATED_READ}`, subject_hash: subject,
      policy: { gate: "deny", rule: reason }, approval: { required: false, approver_did: null, approval_hash: null },
    }) });
    if (this.#halted) return refuse("runtime-halted");
    if (!req || req.schema !== FEDERATION_REQUEST_SCHEMA_ID || req.data_label !== DATA_LABEL
      || typeof req.request_id !== "string" || !isFirmaDid(req.requester_did) || typeof req.data_type !== "string") {
      return refuse("request-invalid");
    }
    if (req.to_instance !== this.id || req.from_instance === this.id) return refuse("wrong-instance");
    if (!(await this.#verifyPeer(req.from_instance, signed.manifest, req, signed.signature))) {
      return refuse("requester-not-verified");
    }
    if (this.#seenRequests.has(req.request_id)) return refuse("request-replayed");
    this.#seenRequests.add(req.request_id);
    if (!this.#signed.manifest.data_types.includes(req.data_type)) return refuse("data-type-not-held");
    // The authority: the chain, read now (never a local flag).
    if (!(await this.chain.hasConsent(this.id, req.from_instance, req.data_type))) return refuse("no-consent");
    // The human decision behind the consent; without it nothing leaves the instance.
    const grant = this.#grants.get(`${req.from_instance}/${req.data_type}`);
    if (!grant) return refuse("no-grant-trace");

    const response: FederationResponse = {
      schema: FEDERATION_RESPONSE_SCHEMA_ID, data_label: DATA_LABEL, request_hash: federationRequestHash(req),
      from_instance: this.id, to_instance: req.from_instance, data_type: req.data_type,
      records: this.readStoredData(req.data_type),
    };
    const sentKey = `${req.from_instance}/${req.data_type}`;
    const sent = this.#sent.get(sentKey) ?? new Set<Hex32>();
    for (const r of response.records) sent.add(federatedRecordHash(r));
    this.#sent.set(sentKey, sent);
    const trace = this.record({
      actor_did: this.agentDid, actor_kind: "agent", action: `serve.${FEDERATED_READ}`,
      subject_hash: federationResponseHash(response), policy: { gate: "allow", rule: "consent-on-chain" },
      approval: { required: true, approver_did: grant.by, approval_hash: grant.grantHash },
    });
    return {
      status: "served", trace,
      response: { response, manifest: structuredClone(this.#signed), signature: signWithManifestKey(response, this.#manifestKey) },
    };
  }

  /** Requester side, step 2: check the server's answer against its on-chain manifest hash and trace the outcome. */
  async receiveFederatedRead(signed: SignedFederationRequest, served: ServeResult): Promise<FederatedReadResult> {
    const req = signed.request;
    const actor_kind = this.isAgent(req.requester_did) ? "agent" as const : "human" as const;
    const noApproval = { required: false, approver_did: null, approval_hash: null };
    const refuse = (reason: ServeRefusal | "response-not-verified"): FederatedReadResult => ({
      status: "refused", reason, served, trace: this.record({
        actor_did: req.requester_did, actor_kind, action: `refuse.${FEDERATED_READ}`,
        subject_hash: federationRequestHash(req), policy: { gate: "deny", rule: reason }, approval: noApproval,
      }),
    });
    if (served.status === "refused") return refuse(served.reason);
    const r = served.response.response;
    const ok = r.schema === FEDERATION_RESPONSE_SCHEMA_ID && r.data_label === DATA_LABEL
      && r.request_hash === federationRequestHash(req) && r.from_instance === req.to_instance
      && r.to_instance === this.id && r.data_type === req.data_type && Array.isArray(r.records)
      && await this.#verifyPeer(req.to_instance, served.response.manifest, r, served.response.signature);
    if (!ok) return refuse("response-not-verified");
    // FM-43: under a delete-on-revoke rule the copy is kept apart from the instance's own data, so it can be deleted.
    const rule = onRevokeRule(served.response.manifest.manifest, r.data_type);
    if (rule) this.#storeReceived(r.from_instance, r.data_type, rule, r.records);
    const trace = this.record({
      actor_did: req.requester_did, actor_kind, action: FEDERATED_READ, subject_hash: federationResponseHash(r),
      policy: { gate: "allow", rule: "consent-on-chain" }, approval: noApproval,
    });
    return { status: "read", records: structuredClone(r.records), trace, served };
  }

  /** A peer's signed manifest is valid, for that instance, and the one the chain holds as its current manifest. */
  async #peerManifestOnChain(instanceId: string, sm: SignedManifest | undefined): Promise<boolean> {
    if (!sm || !verifyManifest(sm) || sm.manifest.instance_id !== instanceId) return false;
    const rec = await this.chain.getInstance(instanceId);
    return rec !== null && rec.manifestHash === manifestHash(sm.manifest);
  }

  // ---- Delete on revoke (FM-43); the flow is in src/federation.ts ----

  #receivedFile(from: string, dataType: string): string {
    return join(this.dir, "received", from, `${dataType}.jsonl`);
  }

  #storeReceived(from: string, dataType: string, rule: OnRevokeRule, records: Record<string, unknown>[]): void {
    const key = `${from}/${dataType}`;
    const held = this.#received.get(key) ?? { from, data_type: dataType, rule, hashes: new Set<Hex32>() };
    held.rule = rule;
    mkdirSync(join(this.dir, "received", from), { recursive: true, mode: 0o700 });
    for (const rec of records) {
      const h = federatedRecordHash(rec);
      if (held.hashes.has(h)) continue;
      held.hashes.add(h);
      appendFileSync(this.#receivedFile(from, dataType), `${canonicalJson(rec)}\n`);
    }
    this.#received.set(key, held);
  }

  /** Receiver side: the copies held under a delete-on-revoke consent from `from` (parsed, for tests and checks). */
  readReceivedData(from: string, dataType: string): Record<string, unknown>[] {
    const f = this.#receivedFile(from, dataType);
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  /**
   * Receiver side, run by the instance's agent (e.g. on every loop tick): for each consent it holds copies under with
   * a delete-on-revoke rule, read the chain; if the consent is gone, delete the copies and trace `federated-delete`.
   * While halted nothing is deleted (a `halted.federated-delete` row); the sharer will then see it as overdue.
   */
  async deleteOnRevoke(): Promise<DeleteOnRevokeResult[]> {
    const out: DeleteOnRevokeResult[] = [];
    let events: Awaited<ReturnType<ChainAdapter["events"]>> | null = null;
    for (const [key, held] of [...this.#received]) {
      if (held.hashes.size === 0 || held.rule.rule !== ON_REVOKE_DELETE_RECEIVED) continue;
      if (await this.chain.hasConsent(held.from, this.id, held.data_type)) continue;
      const consent_id = consentSubject(held.from, this.id, held.data_type);
      const noApproval = { required: false, approver_did: null, approval_hash: null };
      if (this.#halted) {
        out.push({ status: "halted", trace: this.record({
          actor_did: this.agentDid, actor_kind: "agent", action: `halted.${FEDERATED_DELETE}`, subject_hash: consent_id,
          policy: { gate: "deny", rule: "runtime-halted" }, approval: noApproval,
        }) });
        continue;
      }
      events ??= await this.chain.events();
      const revoke = events.filter((e) => e.name === "ConsentRevoked" && e.args.from === held.from
        && e.args.to === this.id && e.args.dataType === held.data_type).at(-1);
      if (!revoke) continue; // no revoke event (yet) on this adapter's view: try again on the next tick
      const record_hashes = [...held.hashes].sort();
      const deletion: FederatedDeletion = {
        schema: FEDERATED_DELETE_SCHEMA_ID, data_label: DATA_LABEL, consent_id, from_instance: held.from,
        to_instance: this.id, data_type: held.data_type, record_hashes, count: record_hashes.length,
        revoke_block: revoke.block,
      };
      rmSync(this.#receivedFile(held.from, held.data_type), { force: true });
      this.#received.delete(key);
      const trace = this.record({
        actor_did: this.agentDid, actor_kind: "agent", action: FEDERATED_DELETE, subject_hash: federatedDeletionHash(deletion),
        policy: { gate: "allow", rule: "on-revoke-delete-received" }, approval: noApproval,
      });
      this.#deletions.set(key, [...(this.#deletions.get(key) ?? []), { deletion, trace_id: trace.trace_id }]);
      out.push({ status: "deleted", deletion: structuredClone(deletion), trace });
    }
    return out;
  }

  /**
   * Receiver side: the signed proof of the latest deletion of copies from `from` for `dataType`, once its trace is
   * anchored (null before that, or if there was no deletion). Ids and hashes only.
   */
  federatedDeletionProof(from: string, dataType: string): SignedFederatedDeletion | null {
    const d = this.#deletions.get(`${from}/${dataType}`)?.at(-1);
    if (!d) return null;
    const trace = this.#traces.get(d.trace_id);
    const att = this.#traces.attestation(d.trace_id);
    if (!trace || !att) return null;
    const deletion = structuredClone(d.deletion);
    return {
      deletion, trace, attestation: structuredClone(att) as SignedFederatedDeletion["attestation"],
      manifest: structuredClone(this.#signed), signature: signWithManifestKey({ deletion, trace }, this.#manifestKey),
    };
  }

  /** Sharer side: the deletions owed after a revoke and their state (ids and hashes; a copy). */
  owedDeletions(): { consent_id: Hex32; to: string; data_type: string; revoke_block: number; within: number;
    count: number; status: "pending" | "verified" | "overdue" }[] {
    return [...this.#owedDeletes.values()].map(({ hashes, ...o }) => ({ ...o, count: hashes.length }));
  }

  /** B's anchors (batch id and block) after `block`, oldest first, from the chain's events. */
  async #anchorsAfter(instanceId: string, block: number): Promise<{ batchId: string; block: number }[]> {
    return (await this.chain.events())
      .filter((e) => e.name === "BatchAnchored" && e.args.instanceId === instanceId && e.block > block)
      .map((e) => ({ batchId: String(e.args.batchId), block: e.block }));
  }

  /**
   * Sharer side: check a receiver's deletion proof (see src/federation.ts) and trace `verify.federated-delete` or
   * `refuse.federated-delete`. Only hashes are compared; the statement never holds content.
   */
  async verifyFederatedDelete(proof: SignedFederatedDeletion): Promise<DeletionVerifyResult> {
    const d = proof?.deletion;
    const noApproval = { required: false, approver_did: null, approval_hash: null };
    const subject = hashCanonical(d ?? null);
    const refuse = (reason: DeletionRefusal): DeletionVerifyResult => ({ status: "refused", reason, trace: this.record({
      actor_did: this.agentDid, actor_kind: "agent", action: `refuse.${FEDERATED_DELETE}`, subject_hash: subject,
      policy: { gate: "deny", rule: reason }, approval: noApproval,
    }) });
    if (!d || d.schema !== FEDERATED_DELETE_SCHEMA_ID || d.data_label !== DATA_LABEL || typeof d.to_instance !== "string"
      || typeof d.data_type !== "string" || !Array.isArray(d.record_hashes) || !Number.isSafeInteger(d.revoke_block)
      || !proof.trace || !proof.attestation) {
      return refuse("deletion-invalid");
    }
    if (d.from_instance !== this.id || d.to_instance === this.id) return refuse("wrong-instance");
    const owed = this.#owedDeletes.get(`${d.to_instance}/${d.data_type}`);
    if (!owed || owed.status === "verified") return refuse("no-revoke-pending");
    if (!(await this.#peerManifestOnChain(d.to_instance, proof.manifest))
      || !verifyManifestKeySignature({ deletion: d, trace: proof.trace }, proof.signature, proof.manifest.signature.public_key)) {
      return refuse("signer-not-verified");
    }
    const t = proof.trace;
    if (validateTrace(t).length || t.instance_id !== d.to_instance || t.action !== FEDERATED_DELETE
      || t.subject_hash !== federatedDeletionHash(d) || d.consent_id !== owed.consent_id
      || d.revoke_block !== owed.revoke_block) {
      return refuse("trace-mismatch");
    }
    if (!(await this.chain.verifyTrace(t, proof.attestation))) return refuse("not-anchored");
    const anchors = await this.#anchorsAfter(d.to_instance, owed.revoke_block);
    const at = anchors.findIndex((a) => a.batchId === proof.attestation.batch_id);
    if (at < 0 || at >= owed.within) return refuse("anchored-too-late");
    const listed = new Set(d.record_hashes);
    if (d.count !== d.record_hashes.length || listed.size !== d.record_hashes.length
      || owed.hashes.some((h) => !listed.has(h))) {
      return refuse("hashes-incomplete");
    }
    owed.status = "verified";
    return { status: "verified", trace: this.record({
      actor_did: this.agentDid, actor_kind: "agent", action: `verify.${FEDERATED_DELETE}`, subject_hash: subject,
      policy: { gate: "allow", rule: "deletion-verified" }, approval: noApproval,
    }) };
  }

  /**
   * Sharer side, run on every loop tick: each owed deletion still pending once the receiver has anchored N batches
   * after the revoke gets a `federated-delete-overdue` row (deny/deletion-overdue, subject = the consent id).
   */
  async checkFederatedDeletes(): Promise<Readonly<TraceEvent>[]> {
    const out: Readonly<TraceEvent>[] = [];
    for (const owed of this.#owedDeletes.values()) {
      if (owed.status !== "pending") continue;
      if ((await this.#anchorsAfter(owed.to, owed.revoke_block)).length < owed.within) continue;
      owed.status = "overdue";
      out.push(this.record({
        actor_did: this.agentDid, actor_kind: "agent", action: FEDERATED_DELETE_OVERDUE, subject_hash: owed.consent_id,
        policy: { gate: "deny", rule: "deletion-overdue" }, approval: { required: false, approver_did: null, approval_hash: null },
      }));
    }
    return out;
  }

  /**
   * A peer instance's message verifies: its signed manifest is valid and for that instance, the chain holds that
   * manifest's hash as the instance's current one, and the payload is signed with the manifest's key.
   */
  async #verifyPeer(instanceId: string, sm: SignedManifest, payload: unknown, signature: string): Promise<boolean> {
    if (!sm || !verifyManifest(sm) || sm.manifest.instance_id !== instanceId) return false;
    if (!verifyManifestKeySignature(payload, signature, sm.signature.public_key)) return false;
    const rec = await this.chain.getInstance(instanceId);
    return rec !== null && rec.manifestHash === manifestHash(sm.manifest);
  }

  /** The lines of data/<type>.jsonl, parsed (this instance's own SIMULATED data). */
  readStoredData(dataType: string): Record<string, unknown>[] {
    if (!this.#signed.manifest.data_types.includes(dataType)) throw new Error(`data type not in the manifest: ${dataType}`);
    const f = join(this.dir, "data", `${dataType}.jsonl`);
    if (!existsSync(f)) return [];
    return readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
  }

  /** The instance's anchoring loop (queue, flush, state); its sender is always this instance's anchor key. */
  get anchoring(): AnchorLoop {
    return this.#anchoring;
  }

  /**
   * By hand: seal the traces not in a batch yet as one batch (id `batchId`, or the next b000001-style id), then send
   * every queued batch in order. Null if there was nothing to seal. `anchored` is false while the chain is down
   * (the batch stays queued on disk); a refusal by the chain (ChainError) is thrown.
   */
  async anchor(batchId?: string): Promise<{ batchId: string; root: Hex32; count: number; anchored: boolean } | null> {
    const b: SealedBatch | null = this.#anchoring.seal(batchId);
    await this.#anchoring.flush();
    if (!b) return null;
    return { batchId: b.batch_id, root: b.root, count: b.leaves.length, anchored: this.#anchoring.anchored().includes(b.batch_id) };
  }

  /** Does this trace of the instance verify on-chain (its stored proof against the anchored root)? */
  verifyTraceOnChain(trace: TraceEvent): Promise<boolean> {
    return verifyTraceOnChain(this.#traces, this.chain, trace);
  }
}
