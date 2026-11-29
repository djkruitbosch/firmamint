// LocalAdapter: an in-memory ChainAdapter with the rules of FM-4/FM-11's contracts (InstanceRegistry, AuditAnchor):
// owner-bound instance ids, anchor key rotation, two-step owner transfer. SIMULATED / PROTOTYPE.
// No network, no chain library: used by unit tests and the two-instance simulation until FM-4/FM-5 land.

import { canonicalJson, isHex32, sha256, type Hex32 } from "../canonical.js";
import { isFirmaDid, type FirmaDid } from "../did.js";
import { verifyMerkleProof } from "../merkle.js";
import { parseAttestationId, traceLeaf, validateTrace, type Attestation, type TraceEvent } from "../trace.js";
import {
  ChainError, type AnchorRecord, type BlockRef, type Caller, type ChainAdapter, type ChainEvent, type InstanceRecord, type KeyRef,
  type Receipt,
} from "./types.js";

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SLUG = /^[a-z][a-z0-9_.-]{0,63}$/;

interface Instance {
  owner: Caller;
  anchorKey: KeyRef;
  pendingOwner: Caller | null;
  /** Every key this instance has used (anchor keys and DID controller keys); only these can be revoked. */
  keys: Set<KeyRef>;
  manifests: { hash: Hex32; version: string; block: number }[];
  dids: Map<FirmaDid, KeyRef>;
  revoked: Set<KeyRef>;
}

/** LocalAdapter's default AuditAnchor owner (FM-33): a plain caller string, as every LocalAdapter caller is. */
export const LOCAL_ANCHOR_OWNER = "local-anchor-owner";

export class LocalAdapter implements ChainAdapter {
  /** 0: an in-memory chain, not a network. */
  readonly chainId = 0;
  #block = 0;
  #instances = new Map<string, Instance>();
  #anchors = new Map<string, AnchorRecord>();
  #consents = new Set<string>();
  /** did => instance id: a DID belongs to exactly one instance (InstanceRegistry.didInstance). */
  #didOwner = new Map<FirmaDid, string>();
  #events: ChainEvent[] = [];
  /** FM-33: AuditAnchor's owner (the kill switch, level 2) and its pause flag. */
  readonly #anchorOwner: Caller;
  #paused = false;

  /** `anchorOwner`: the caller that plays AuditAnchor's owner (its deployer); default "local-anchor-owner". */
  constructor(o: { anchorOwner?: Caller } = {}) {
    this.#anchorOwner = o.anchorOwner ?? LOCAL_ANCHOR_OWNER;
    need(this.#anchorOwner, "anchorOwner");
  }

  /**
   * A uuid (version 8) from sha256 of the canonical JSON [registrant, salt]: same registrant + salt, same id; another
   * registrant, another id (FM-11). The contract uses keccak256(abi.encode(registrant, salt)); an on-chain adapter
   * maps its bytes32 id to the off-chain uuid the same way (first 16 bytes, version and variant bits set).
   */
  instanceIdFor(registrant: Caller, salt: string): string {
    need(registrant, "registrant");
    need(salt, "salt");
    const h = Buffer.from(sha256(canonicalJson(["firmamint.instance-id/v0", registrant, salt])).slice(2, 34), "hex");
    h[6] = (h[6]! & 0x0f) | 0x80;
    h[8] = (h[8]! & 0x3f) | 0x80;
    const x = h.toString("hex");
    return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
  }

  async registerInstance(caller: Caller, a: { salt: string; anchorKey: KeyRef }): Promise<Receipt & { instanceId: string }> {
    need(caller, "caller");
    need(a.salt, "salt");
    need(a.anchorKey, "anchorKey");
    const instanceId = this.instanceIdFor(caller, a.salt);
    if (this.#instances.has(instanceId)) throw new ChainError("instance already registered", "InstanceExists");
    if (a.anchorKey === caller) {
      throw new ChainError("anchor key must differ from the owner (admin keys separate)", "AnchorKeyIsOwner");
    }
    this.#instances.set(instanceId, {
      owner: caller, anchorKey: a.anchorKey, pendingOwner: null, keys: new Set([a.anchorKey]), manifests: [],
      dids: new Map(), revoked: new Set(),
    });
    const r = this.#emit("InstanceRegistered", { instanceId, owner: caller, anchorKey: a.anchorKey });
    return { ...r, instanceId };
  }

  async transferInstanceOwnership(caller: Caller, a: { instanceId: string; newOwner: Caller | null }): Promise<Receipt> {
    const inst = this.#owned(caller, a.instanceId);
    if (a.newOwner !== null) {
      need(a.newOwner, "newOwner");
      if (inst.keys.has(a.newOwner)) throw new ChainError("new owner is a key of this instance", "KeyInUse");
    }
    inst.pendingOwner = a.newOwner;
    return this.#emit("InstanceOwnershipTransferStarted", {
      instanceId: a.instanceId, owner: caller, pendingOwner: a.newOwner ?? "",
    });
  }

  async acceptInstanceOwnership(caller: Caller, a: { instanceId: string }): Promise<Receipt> {
    const inst = this.#instances.get(a.instanceId);
    if (!inst || inst.pendingOwner === null || inst.pendingOwner !== caller) {
      throw new ChainError("only the proposed owner may accept", "NotPendingOwner");
    }
    // A key added after the proposal (e.g. a DID controller) must still not become the owner.
    if (inst.keys.has(caller)) throw new ChainError("proposed owner is a key of this instance", "KeyInUse");
    const previousOwner = inst.owner;
    inst.owner = caller;
    inst.pendingOwner = null;
    return this.#emit("InstanceOwnershipTransferred", { instanceId: a.instanceId, previousOwner, newOwner: caller });
  }

  async setAnchorKey(caller: Caller, a: { instanceId: string; newKey: KeyRef }): Promise<Receipt> {
    const inst = this.#owned(caller, a.instanceId);
    need(a.newKey, "newKey");
    const previousKey = inst.anchorKey;
    if (!inst.revoked.has(previousKey)) throw new ChainError("revoke the current anchor key first", "AnchorKeyActive");
    if (a.newKey === caller) {
      throw new ChainError("anchor key must differ from the owner (admin keys separate)", "AnchorKeyIsOwner");
    }
    if (inst.keys.has(a.newKey) || a.newKey === inst.pendingOwner) {
      throw new ChainError("new anchor key is already a key of this instance or its proposed owner", "KeyInUse");
    }
    inst.anchorKey = a.newKey;
    inst.keys.add(a.newKey);
    return this.#emit("AnchorKeySet", { instanceId: a.instanceId, previousKey, newKey: a.newKey });
  }

  async setManifest(caller: Caller, a: { instanceId: string; manifestHash: Hex32; version: string }): Promise<Receipt> {
    const inst = this.#owned(caller, a.instanceId);
    if (!isHex32(a.manifestHash)) throw new ChainError("manifestHash: not 32 bytes hex");
    if (!SEMVER.test(a.version)) throw new ChainError("version: not semver");
    if (inst.manifests.some((m) => m.version === a.version)) {
      throw new ChainError(`version ${a.version} already set`, "VersionUsed");
    }
    const r = this.#emit("ManifestSet", { instanceId: a.instanceId, manifestHash: a.manifestHash, version: a.version });
    inst.manifests.push({ hash: a.manifestHash, version: a.version, block: r.block });
    return r;
  }

  async registerDid(caller: Caller, a: { instanceId: string; did: FirmaDid; controllerKey: KeyRef }): Promise<Receipt> {
    const inst = this.#owned(caller, a.instanceId);
    if (!isFirmaDid(a.did)) throw new ChainError("did: not a did:firma");
    need(a.controllerKey, "controllerKey");
    if (this.#didOwner.has(a.did)) throw new ChainError("did already registered", "DidExists");
    if (inst.revoked.has(a.controllerKey)) throw new ChainError("controller key is revoked", "KeyRevokedAlready");
    if (a.controllerKey === caller || a.controllerKey === inst.anchorKey || a.controllerKey === inst.pendingOwner) {
      throw new ChainError("controller key is the owner, the anchor key or the proposed owner", "KeyInUse");
    }
    inst.dids.set(a.did, a.controllerKey);
    inst.keys.add(a.controllerKey);
    this.#didOwner.set(a.did, a.instanceId);
    return this.#emit("DidRegistered", { instanceId: a.instanceId, did: a.did, controllerKey: a.controllerKey });
  }

  async revokeKey(caller: Caller, a: { instanceId: string; key: KeyRef }): Promise<Receipt> {
    const inst = this.#owned(caller, a.instanceId);
    if (!inst.keys.has(a.key)) throw new ChainError("key is not a key of this instance", "UnknownKey");
    if (inst.revoked.has(a.key)) throw new ChainError("key already revoked", "KeyRevokedAlready");
    inst.revoked.add(a.key);
    return this.#emit("KeyRevoked", { instanceId: a.instanceId, key: a.key });
  }

  async anchorBatch(caller: Caller, a: { instanceId: string; batchId: string; root: Hex32; count: number }): Promise<Receipt> {
    // Same order as AuditAnchor.anchorBatch: the pause first.
    if (this.#paused) throw new ChainError("anchoring is paused by the contract owner", "IsPaused");
    const inst = this.#instance(a.instanceId);
    if (caller !== inst.anchorKey) throw new ChainError("only the instance's anchor key may anchor", "NotAnchorKey");
    if (inst.revoked.has(caller)) throw new ChainError("anchor key is revoked", "AnchorKeyRevoked");
    if (!SLUG.test(a.batchId) && !/^[0-9]{1,20}$/.test(a.batchId)) throw new ChainError("batchId: slug or number");
    if (!isHex32(a.root)) throw new ChainError("root: not 32 bytes hex");
    if (!Number.isSafeInteger(a.count) || a.count < 1) throw new ChainError("count: >= 1");
    const k = `${a.instanceId}/${a.batchId}`;
    if (this.#anchors.has(k)) throw new ChainError("batch already anchored", "BatchExists");
    const r = this.#emit("BatchAnchored", { instanceId: a.instanceId, batchId: a.batchId, root: a.root, count: a.count });
    this.#anchors.set(k, { instanceId: a.instanceId, batchId: a.batchId, root: a.root, count: a.count, block: r.block });
    return r;
  }

  async pauseAnchoring(caller: Caller): Promise<Receipt> {
    if (caller !== this.#anchorOwner) throw new ChainError("only the contract owner", "NotOwner");
    if (this.#paused) throw new ChainError("anchoring is paused by the contract owner", "IsPaused");
    this.#paused = true;
    return this.#emit("Paused", { by: caller });
  }

  async unpauseAnchoring(caller: Caller): Promise<Receipt> {
    if (caller !== this.#anchorOwner) throw new ChainError("only the contract owner", "NotOwner");
    if (!this.#paused) throw new ChainError("anchoring is not paused", "NotPaused");
    this.#paused = false;
    return this.#emit("Unpaused", { by: caller });
  }

  async anchoringPaused(): Promise<boolean> {
    return this.#paused;
  }

  async anchorOwner(): Promise<Caller> {
    return this.#anchorOwner;
  }

  async grantConsent(caller: Caller, a: { from: string; to: string; dataType: string }): Promise<Receipt> {
    this.#consentArgs(caller, a);
    const k = `${a.from}/${a.to}/${a.dataType}`;
    if (this.#consents.has(k)) throw new ChainError("consent already granted", "ConsentExists");
    this.#consents.add(k);
    return this.#emit("ConsentGranted", { from: a.from, to: a.to, dataType: a.dataType });
  }

  async revokeConsent(caller: Caller, a: { from: string; to: string; dataType: string }): Promise<Receipt> {
    this.#consentArgs(caller, a);
    const k = `${a.from}/${a.to}/${a.dataType}`;
    if (!this.#consents.delete(k)) throw new ChainError("no such consent", "NoConsent");
    return this.#emit("ConsentRevoked", { from: a.from, to: a.to, dataType: a.dataType });
  }

  async verifyTrace(trace: TraceEvent, att: Attestation): Promise<boolean> {
    if (validateTrace(trace).length) return false;
    const id = parseAttestationId(att.attestation_id);
    if (!id || id.instanceId !== trace.instance_id || id.batchId !== att.batch_id || id.leafIndex !== att.leaf_index) return false;
    if (trace.firmamint_attestation_id !== null && trace.firmamint_attestation_id !== att.attestation_id) return false;
    const anchor = this.#anchors.get(`${trace.instance_id}/${att.batch_id}`);
    if (!anchor || anchor.root !== att.root || att.leaf_index >= anchor.count) return false;
    return verifyMerkleProof(traceLeaf(trace), att.proof, anchor.root);
  }

  async getInstance(instanceId: string): Promise<InstanceRecord | null> {
    const i = this.#instances.get(instanceId);
    if (!i) return null;
    const last = i.manifests[i.manifests.length - 1];
    return {
      instanceId, owner: i.owner, anchorKey: i.anchorKey, pendingOwner: i.pendingOwner,
      manifestHash: last?.hash ?? null, manifestVersion: last?.version ?? null,
      manifests: i.manifests.map((m) => ({ ...m })),
    };
  }

  async getAnchor(instanceId: string, batchId: string): Promise<AnchorRecord | null> {
    const a = this.#anchors.get(`${instanceId}/${batchId}`);
    return a ? { ...a } : null;
  }

  async hasConsent(from: string, to: string, dataType: string): Promise<boolean> {
    return this.#consents.has(`${from}/${to}/${dataType}`);
  }

  async isKeyRevoked(instanceId: string, key: KeyRef): Promise<boolean> {
    return this.#instances.get(instanceId)?.revoked.has(key) ?? false;
  }

  /** The in-memory chain has blocks (counters) but no block hashes and no L1. */
  /** No blocks or receipts in memory: the export carries no inclusion proof (FM-30). */
  async blockReceipts(_block: number): Promise<null> {
    return null;
  }

  async blockRef(block: number): Promise<BlockRef> {
    if (!Number.isSafeInteger(block) || block < 1 || block > this.#block) throw new ChainError(`no block ${block}`);
    return { block, hash: null, l1: null };
  }

  async events(): Promise<readonly ChainEvent[]> {
    return this.#events.map((e) => ({ ...e, args: { ...e.args } }));
  }

  #instance(instanceId: string): Instance {
    const i = this.#instances.get(instanceId);
    if (!i) throw new ChainError("unknown instance", "UnknownInstance");
    return i;
  }

  #owned(caller: Caller, instanceId: string): Instance {
    const i = this.#instance(instanceId);
    if (caller !== i.owner) throw new ChainError("only the instance owner", "NotOwner");
    return i;
  }

  #consentArgs(caller: Caller, a: { from: string; to: string; dataType: string }): void {
    this.#owned(caller, a.from);
    this.#instance(a.to);
    if (a.from === a.to) throw new ChainError("consent to itself", "SameInstance");
    if (!SLUG.test(a.dataType)) throw new ChainError("dataType: slug");
  }

  #emit(name: ChainEvent["name"], args: ChainEvent["args"]): Receipt {
    const block = ++this.#block;
    this.#events.push({ name, block, args });
    return { tx: `local-${block}`, block };
  }
}

function need(v: unknown, what: string): void {
  if (typeof v !== "string" || v.length === 0) throw new ChainError(`${what}: required`);
}
