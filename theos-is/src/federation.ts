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
import type { TraceEvent } from "./trace.js";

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
  | "agent-may-not-consent" | "runtime-halted" | "data-type-not-held" | "same-instance" | `chain-${string}`;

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
