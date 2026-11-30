// Federation consent and the federated read path (FM-20, docs/plan.md milestone step 4, exit criteria E2 and E8).
// SIMULATED / PROTOTYPE: made-up instances, data and humans; no network besides the ChainAdapter.
//
// The chain is the authority. Instance A grants B read access to one data type of A (`grantConsent`, owner of A only)
// and revokes it (`revokeConsent`). On-chain sit only the two instance ids and the data type (the EvmAdapter sends
// them as bytes32 hashes); never the data. A serves a read only if, at that moment, `chain.hasConsent(A, B, type)` is
// true: an adapter read, never a local flag.
//
// A federated read, traced on both sides:
//   B  `request.federated-read`  B signs a request with its manifest key (subject: the request hash). The request
//                                carries B's current signed manifest; A checks that its hash is B's manifest hash on
//                                the chain, so the chain tells A that the request really comes from B.
//   A  `serve.federated-read`    (allow/consent-on-chain) or `refuse.federated-read` (deny/<reason>); a served read
//                                carries, as its approval, the human who granted the consent and the grant row's hash.
//                                The response holds A's records of that type and is signed with A's manifest key.
//   B  `federated-read`          (allow) after B checked the response against A's on-chain manifest hash, or
//                                `refuse.federated-read` (deny/<reason>) when A refused or the response doesn't verify.
// Grant and revoke are human decisions (never one of the instance's agents) and traced as `consent-grant` /
// `consent-revoke`, or `refuse.consent-grant` / `refuse.consent-revoke`. A runtime halt (FM-17) stops grants, requests
// and serving; a revoke still works while halted (it only reduces what leaves the instance).

import { randomUUID } from "node:crypto";
import { hashCanonical, type Hex32 } from "./canonical.js";
import type { FirmaDid } from "./did.js";
import { DATA_LABEL } from "./label.js";
import type { SignedManifest } from "./manifest.js";
import type { Instance } from "./instance.js";
import type { Receipt } from "./adapter/types.js";
import type { Attestation, TraceEvent } from "./trace.js";

export const FEDERATION_REQUEST_SCHEMA_ID = "firmamint.federation-request/v0" as const;
export const FEDERATION_RESPONSE_SCHEMA_ID = "firmamint.federation-response/v0" as const;

/** Trace actions (with the `request.`, `serve.`, `refuse.` and `halted.` prefixes). */
export const FEDERATED_READ = "federated-read";
export const CONSENT_GRANT = "consent-grant";
export const CONSENT_REVOKE = "consent-revoke";

/** What B asks A for. Ids, one data type and a nonce; no content. */
export interface FederationRequest {
  schema: typeof FEDERATION_REQUEST_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  request_id: string;
  /** The requester (B). */
  from_instance: string;
  /** The instance asked (A). */
  to_instance: string;
  data_type: string;
  requester_did: FirmaDid;
  requested_at: string;
}

export interface SignedFederationRequest {
  request: FederationRequest;
  /** The requester's current signed manifest; its hash must be the requester's manifest hash on the chain. */
  manifest: SignedManifest;
  /** Ed25519 over the request's canonical JSON, with the key in `manifest.signature.public_key`. */
  signature: `0x${string}`;
}

/** What A sends back for a served read. The records are A's SIMULATED data of that type. */
export interface FederationResponse {
  schema: typeof FEDERATION_RESPONSE_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  request_hash: Hex32;
  /** The server (A). */
  from_instance: string;
  /** The requester (B). */
  to_instance: string;
  data_type: string;
  records: Record<string, unknown>[];
}

export interface SignedFederationResponse {
  response: FederationResponse;
  manifest: SignedManifest;
  signature: `0x${string}`;
}

/** Why the server refused a read. Each is also the `refuse.federated-read` row's policy rule. */
export type ServeRefusal =
  | "runtime-halted" | "request-invalid" | "wrong-instance" | "requester-not-verified" | "request-replayed"
  | "data-type-not-held" | "no-consent" | "no-grant-trace";

/** Why the requester refused a response (besides the server's own refusal). */
export type ReceiveRefusal = "response-not-verified";

export type ServeResult =
  | { status: "served"; response: SignedFederationResponse; trace: Readonly<TraceEvent> }
  | { status: "refused"; reason: ServeRefusal; trace: Readonly<TraceEvent> };

export type FederatedReadResult =
  | { status: "read"; records: Record<string, unknown>[]; trace: Readonly<TraceEvent>; served: ServeResult }
  | { status: "refused"; reason: ServeRefusal | ReceiveRefusal; trace: Readonly<TraceEvent>; served: ServeResult | null }
  | { status: "halted"; trace: Readonly<TraceEvent> };

/** Why a grant or revoke was refused: by an agent, while halted, a data type the instance doesn't hold, or the chain. */
export type ConsentRefusal =
  | "agent-may-not-consent" | "runtime-halted" | "data-type-not-held" | "same-instance" | `chain-${string}`
  // FM-43: a type with an on-revoke rule needs the receiver's on-chain manifest, and that it honours the rule.
  | "peer-manifest-not-verified" | "peer-does-not-honour-on-revoke";

export type ConsentResult =
  | { status: "done"; receipt: Receipt; trace: Readonly<TraceEvent> }
  | { status: "refused"; reason: ConsentRefusal; trace: Readonly<TraceEvent> };

/** The trace subject of a consent: the hash of (from, to, data type); the same tuple the chain holds. */
export function consentSubject(from: string, to: string, dataType: string): Hex32 {
  return hashCanonical({ from_instance: from, to_instance: to, data_type: dataType, data_label: DATA_LABEL });
}

export function federationRequestHash(r: FederationRequest): Hex32 {
  return hashCanonical(r);
}

export function federationResponseHash(r: FederationResponse): Hex32 {
  return hashCanonical(r);
}

/** A fresh, unsigned request from `from` to `to` for one data type. */
export function newFederationRequest(a: {
  from: string; to: string; dataType: string; by: FirmaDid; at: string;
}): FederationRequest {
  return {
    schema: FEDERATION_REQUEST_SCHEMA_ID, data_label: DATA_LABEL, request_id: randomUUID(), from_instance: a.from,
    to_instance: a.to, data_type: a.dataType, requester_did: a.by, requested_at: a.at,
  };
}

/**
 * B reads one data type from A: B signs and traces the request, A decides with the chain's consent and traces it, B
 * checks the response and traces the outcome. In this simulation both instances run in one process; across machines
 * only the signed request and response would travel.
 */
export async function federatedRead(
  requester: Instance, server: Instance, dataType: string, by: FirmaDid = requester.agentDid,
): Promise<FederatedReadResult> {
  const req = requester.requestFederatedRead(by, server.id, dataType);
  if (req.status === "halted") return req;
  const served = await server.serveFederatedRead(req.request);
  return requester.receiveFederatedRead(req.request, served);
}

// ---- Delete on revoke (FM-43): auditable compliance, not enforcement (docs/threat-model.md T4) ----
//
// A's manifest (schema v1) can carry, per data type, `on_revoke: "delete-received"` with `delete_within_anchors: N`;
// B's manifest declares that it honours that rule, and A refuses a grant to an instance whose on-chain manifest doesn't.
//   B  stores what it reads under such a consent (received/<A>/<type>.jsonl, apart from its own data). When the chain
//      says the consent is gone (`hasConsent` false; the `ConsentRevoked` event gives the revoke block), B deletes
//      those copies and writes a `federated-delete` trace whose subject is the hash of a `FederatedDeletion`: ids and
//      the received records' hashes only, never content. The trace is anchored like any other.
//   A  keeps the hashes of the records it served under the consent. With B's signed deletion proof (the statement,
//      the trace, its attestation, B's manifest), A checks the signer against B's on-chain manifest hash, the trace
//      against B's anchored root, that the batch was anchored within B's first N anchors after the revoke, and that
//      the statement covers every hash A sent: `verify.federated-delete`, or `refuse.federated-delete` (deny/<reason>).
//   A  with no valid deletion within N of B's anchors after the revoke: `federated-delete-overdue` (deny/deletion-overdue).
// Nothing here can stop B keeping a copy outside the instance; the trace proves B's instance deleted, the overdue row
// makes a missing deletion visible.

export const FEDERATED_DELETE = "federated-delete";
export const FEDERATED_DELETE_OVERDUE = "federated-delete-overdue";
export const FEDERATED_DELETE_SCHEMA_ID = "firmamint.federated-delete/v0" as const;

/** The hash of one record received under a consent (what both sides compare; never the record itself). */
export function federatedRecordHash(record: Record<string, unknown>): Hex32 {
  return hashCanonical({ federated_record: record, data_label: DATA_LABEL });
}

/** B's deletion statement: ids and hashes only. Its hash is the `federated-delete` trace's subject. */
export interface FederatedDeletion {
  schema: typeof FEDERATED_DELETE_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  /** `consentSubject(from, to, data_type)`: the consent id, the same tuple the chain holds. */
  consent_id: Hex32;
  /** The sharer (A). */
  from_instance: string;
  /** The receiver that deleted (B). */
  to_instance: string;
  data_type: string;
  /** The hashes (`federatedRecordHash`) of every record B deleted, sorted, unique. */
  record_hashes: Hex32[];
  count: number;
  /** The block of the on-chain `ConsentRevoked` event B acted on. */
  revoke_block: number;
}

export function federatedDeletionHash(d: FederatedDeletion): Hex32 {
  return hashCanonical(d);
}

/** What B hands A: the statement, B's anchored trace with its proof, B's manifest, and B's signature over both. */
export interface SignedFederatedDeletion {
  deletion: FederatedDeletion;
  trace: TraceEvent;
  attestation: Attestation;
  manifest: SignedManifest;
  /** Ed25519 over the canonical JSON of `{ deletion, trace }`, with B's manifest key. */
  signature: `0x${string}`;
}

/** Why A refused a deletion proof. Each is also the `refuse.federated-delete` row's policy rule. */
export type DeletionRefusal =
  | "deletion-invalid" | "wrong-instance" | "no-revoke-pending" | "signer-not-verified" | "trace-mismatch"
  | "not-anchored" | "anchored-too-late" | "hashes-incomplete";

export type DeletionVerifyResult =
  | { status: "verified"; trace: Readonly<TraceEvent> }
  | { status: "refused"; reason: DeletionRefusal; trace: Readonly<TraceEvent> };

/** B's outcome for one consent it held copies under. */
export type DeleteOnRevokeResult =
  | { status: "deleted"; deletion: FederatedDeletion; trace: Readonly<TraceEvent> }
  | { status: "halted"; trace: Readonly<TraceEvent> };
