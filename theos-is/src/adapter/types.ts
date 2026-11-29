// The ChainAdapter seam (THEOS v1.7.2 §14: chain access only through interfaces, never direct chain calls in app
// code). SIMULATED / PROTOTYPE. Implementations live in this folder only: LocalAdapter (in memory, FM-3) now; an
// adapter for FM-4's contracts on Anvil / the local OP devnet / OP Sepolia later. Nothing outside src/adapter/ may
// import a chain library (a test enforces it).
//
// What goes through it is hashes, ids and keys only, never content or personal data (docs/plan.md).

import type { Hex32 } from "../canonical.js";
import type { FirmaDid } from "../did.js";
import type { RawHeader, RawReceipt } from "../inclusion.js";
import type { Attestation, TraceEvent } from "../trace.js";

/**
 * Who sends a write. On a real chain this is the sending account (an address); in LocalAdapter any non-empty string.
 * The adapter checks it the way the contract would check msg.sender.
 */
export type Caller = string;

/** A key the chain knows: an instance's anchor key or a DID's controller key. Same form as Caller. */
export type KeyRef = string;

export interface Receipt {
  /** Transaction reference (a tx hash on a real chain; a counter in LocalAdapter). */
  tx: string;
  block: number;
}

export interface ChainEvent {
  name:
    | "InstanceRegistered" | "ManifestSet" | "DidRegistered" | "KeyRevoked"
    | "BatchAnchored" | "ConsentGranted" | "ConsentRevoked"
    | "AnchorKeySet" | "InstanceOwnershipTransferStarted" | "InstanceOwnershipTransferred"
    // FM-33: AuditAnchor's contract pause (kill switch level 2).
    | "Paused" | "Unpaused";
  block: number;
  args: Record<string, string | number | boolean>;
}

export interface InstanceRecord {
  instanceId: string;
  owner: Caller;
  anchorKey: KeyRef;
  /** Proposed new owner of a two-step transfer (FM-11), until it accepts; null if none. */
  pendingOwner: Caller | null;
  manifestHash: Hex32 | null;
  manifestVersion: string | null;
  /** Every manifest set so far, oldest first (each is a rollback point). */
  manifests: readonly { hash: Hex32; version: string; block: number }[];
}

export interface AnchorRecord {
  instanceId: string;
  batchId: string;
  root: Hex32;
  count: number;
  block: number;
}

/**
 * Where a block sits (FM-21, exit criterion E5): its hash, and on an OP Stack chain its **L1 origin** (read from the
 * L1Block predeploy at that block). The L1 origin is the L1 block the L2 block's deposits and L1 attributes come from;
 * it is NOT the L1 block whose batcher tx carried the L2 block's data (the batch inclusion block, which only the
 * op-node / a batch decoder knows; FM-30 proposal). `l1` is null on a chain with no L1 (LocalAdapter,
 * plain Anvil); `hash` is null on LocalAdapter's in-memory chain.
 */
export interface BlockRef {
  block: number;
  hash: Hex32 | null;
  l1: { number: number; hash: Hex32 } | null;
}

export interface ChainAdapter {
  /** The chain this adapter talks to; always an allowed testnet (or 0 for LocalAdapter's in-memory chain). */
  readonly chainId: number;

  /**
   * The instance id `registrant` gets for `salt` (FM-11, InstanceRegistry.instanceIdFor): derived from registrant +
   * salt, so nobody can claim another operator's id first. The id is a uuid (the off-chain `instance_id`) and stays
   * the same after an owner transfer. Pure: no chain call.
   */
  instanceIdFor(registrant: Caller, salt: string): string;
  /**
   * Register instance `instanceIdFor(caller, salt)`; the caller becomes its owner. `anchorKey` may only post anchors
   * and must differ from the owner (docs/plan.md).
   */
  registerInstance(caller: Caller, a: { salt: string; anchorKey: KeyRef }): Promise<Receipt & { instanceId: string }>;
  /**
   * Owner only, step 1 of an operator handover: propose `newOwner` (null cancels). The new owner must not be a key
   * of the instance. Handover: the anchor key stays the old operator's, so after accepting, the new owner revokes it
   * (`revokeKey`) and rotates (`setAnchorKey`); likewise for DID controller keys the old operator holds.
   */
  transferInstanceOwnership(caller: Caller, a: { instanceId: string; newOwner: Caller | null }): Promise<Receipt>;
  /** Step 2: the proposed owner accepts and becomes the owner; the instance id does not change. */
  acceptInstanceOwnership(caller: Caller, a: { instanceId: string }): Promise<Receipt>;
  /**
   * Owner only: set a new anchor key after the current one is revoked (key compromise, rotation, handover). The new
   * key must be fresh for this instance (never one of its keys) and differ from the owner and a proposed owner.
   */
  setAnchorKey(caller: Caller, a: { instanceId: string; newKey: KeyRef }): Promise<Receipt>;
  /** Owner only: set the hash + version of the instance's signed manifest (the manifest stays off-chain). */
  setManifest(caller: Caller, a: { instanceId: string; manifestHash: Hex32; version: string }): Promise<Receipt>;
  /**
   * Owner only: register a DID of this instance with its controller key. The controller key must differ from the
   * owner, the anchor key and a proposed owner (KeyInUse).
   */
  registerDid(caller: Caller, a: { instanceId: string; did: FirmaDid; controllerKey: KeyRef }): Promise<Receipt>;
  /** Owner only: revoke a key of this instance (its anchor key or a DID controller key). Revocation is final. */
  revokeKey(caller: Caller, a: { instanceId: string; key: KeyRef }): Promise<Receipt>;
  /** The instance's anchor key only (not revoked): post the Merkle root of one batch of traces. */
  anchorBatch(caller: Caller, a: { instanceId: string; batchId: string; root: Hex32; count: number }): Promise<Receipt>;
  /**
   * The AuditAnchor owner only (kill switch level 2, FM-33): pause anchoring for every instance. While paused,
   * anchorBatch is refused with `IsPaused` (the loop keeps the batch queued); pausing twice is refused with `IsPaused`.
   */
  pauseAnchoring(caller: Caller): Promise<Receipt>;
  /** The AuditAnchor owner only: lift the pause (refused with `NotPaused` when not paused). */
  unpauseAnchoring(caller: Caller): Promise<Receipt>;
  /** Owner of `from` only: grant instance `to` access to one data type of `from`. */
  grantConsent(caller: Caller, a: { from: string; to: string; dataType: string }): Promise<Receipt>;
  /** Owner of `from` only: revoke that consent. */
  revokeConsent(caller: Caller, a: { from: string; to: string; dataType: string }): Promise<Receipt>;
  /** Read-only: does `trace` sit, with this proof, under a root the chain holds for its instance and batch? */
  verifyTrace(trace: TraceEvent, attestation: Attestation): Promise<boolean>;

  // Reads.
  getInstance(instanceId: string): Promise<InstanceRecord | null>;
  getAnchor(instanceId: string, batchId: string): Promise<AnchorRecord | null>;
  hasConsent(from: string, to: string, dataType: string): Promise<boolean>;
  isKeyRevoked(instanceId: string, key: KeyRef): Promise<boolean>;
  events(): Promise<readonly ChainEvent[]>;
  /** Read-only (FM-33): is anchoring paused by the AuditAnchor owner? */
  anchoringPaused(): Promise<boolean>;
  /** Read-only (FM-33): the AuditAnchor owner (the one caller that may pause and unpause). */
  anchorOwner(): Promise<Caller>;
  /** Read-only: the block's hash and L1 reference (FM-21: the export bundle's anchor receipts). */
  blockRef(block: number): Promise<BlockRef>;
  /**
   * Read-only (FM-30, E5): the block's header and all its receipts as the RPC returns them, plus the AuditAnchor
   * address, so the export can prove the anchor tx's receipt against the header (src/inclusion.ts). null on a chain
   * with no blocks or receipts (LocalAdapter's in-memory chain).
   */
  blockReceipts(block: number): Promise<{ header: RawHeader; receipts: RawReceipt[]; anchorContract: string } | null>;
}

/** The InstanceRegistry / AuditAnchor custom error a refusal matches, so adapters refuse the same way. */
export type ChainErrorCode =
  | "ZeroValue" | "InstanceExists" | "UnknownInstance" | "NotOwner" | "AnchorKeyIsOwner" | "VersionUsed" | "DidExists"
  | "KeyRevokedAlready" | "UnknownKey" | "SameInstance" | "ConsentExists" | "NoConsent" | "AnchorKeyActive"
  | "KeyInUse" | "NotPendingOwner" | "NotAnchorKey" | "AnchorKeyRevoked"
  | "BatchExists" | "IsPaused" | "NotPaused";

/** A write the chain refused (on a real chain: a revert). `code` names the contract error, if there is one. */
export class ChainError extends Error {
  readonly code: ChainErrorCode | undefined;
  constructor(message: string, code?: ChainErrorCode) {
    super(message);
    this.name = "ChainError";
    this.code = code;
  }
}
