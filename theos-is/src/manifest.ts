// Signed instance manifest (SIMULATED / PROTOTYPE). The manifest itself stays off-chain in the instance's own
// storage; only its hash and version go on-chain (ChainAdapter.setManifest). JSON Schema: schemas/manifest.schema.json.

import { createPrivateKey, createPublicKey, generateKeyPairSync, sign, verify, type KeyObject } from "node:crypto";
import { canonicalJson, hashCanonical, isHex32, type Hex32 } from "./canonical.js";
import { DATA_LABEL } from "./label.js";
import { isFirmaDid, type FirmaDid } from "./did.js";

export const MANIFEST_SCHEMA_ID = "firmamint.manifest/v0" as const;

export interface ManifestAgent {
  did: FirmaDid;
  role: string;
}

export interface ManifestWorkflow {
  id: string;
  version: string;
}

export interface InstanceManifest {
  schema: typeof MANIFEST_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  instance_id: string;
  /** Semantic version, e.g. "1.0.0"; a new version is a new manifest with `previous_manifest_hash` set. */
  version: string;
  name: string;
  operator_did: FirmaDid;
  issued_at: string;
  agents: ManifestAgent[];
  workflows: ManifestWorkflow[];
  /** Data types this instance holds and may federate (consents name one of these). */
  data_types: string[];
  policy: {
    policy_gate: true;
    /** The actions the policy gate lets this instance's agents run (deny by default, FM-17). */
    allowed_actions: string[];
    /** Allowed actions that also need a human approval before they run. */
    human_approval_required_for: string[];
  };
  previous_manifest_hash: Hex32 | null;
}

export interface ManifestSignature {
  alg: "ed25519";
  /** Raw 32-byte Ed25519 public key, 0x hex. */
  public_key: `0x${string}`;
  /** 64-byte signature over the canonical JSON of `manifest`, 0x hex. */
  signature: `0x${string}`;
}

export interface SignedManifest {
  manifest: InstanceManifest;
  signature: ManifestSignature;
}

/** The required top-level fields, in the order of the JSON Schema (a test keeps both in sync). */
export const MANIFEST_REQUIRED = [
  "schema", "data_label", "instance_id", "version", "name", "operator_did", "issued_at",
  "agents", "workflows", "data_types", "policy", "previous_manifest_hash",
] as const;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SLUG = /^[a-z][a-z0-9_.-]{0,63}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

/** Structural check matching schemas/manifest.schema.json. Returns the list of problems (empty = valid). */
export function validateManifest(m: unknown): string[] {
  const errs: string[] = [];
  if (typeof m !== "object" || m === null || Array.isArray(m)) return ["manifest: not an object"];
  const o = m as Record<string, unknown>;
  for (const k of MANIFEST_REQUIRED) if (!(k in o)) errs.push(`missing ${k}`);
  const allowed = new Set<string>(MANIFEST_REQUIRED);
  for (const k of Object.keys(o)) if (!allowed.has(k)) errs.push(`unknown field ${k}`);
  if (o.schema !== MANIFEST_SCHEMA_ID) errs.push("schema: wrong id");
  if (o.data_label !== DATA_LABEL) errs.push(`data_label: must be "${DATA_LABEL}"`);
  if (typeof o.instance_id !== "string" || !UUID.test(o.instance_id)) errs.push("instance_id: not a uuid");
  if (typeof o.version !== "string" || !SEMVER.test(o.version)) errs.push("version: not semver x.y.z");
  if (typeof o.name !== "string" || o.name.length < 1 || o.name.length > 120) errs.push("name: 1-120 chars");
  if (!isFirmaDid(o.operator_did)) errs.push("operator_did: not a did:firma");
  if (typeof o.issued_at !== "string" || !ISO.test(o.issued_at)) errs.push("issued_at: not ISO-8601 UTC");
  if (!Array.isArray(o.agents)) errs.push("agents: not an array");
  else o.agents.forEach((a, i) => {
    const r = a as Record<string, unknown> | null;
    if (!r || typeof r !== "object" || !isFirmaDid(r.did) || typeof r.role !== "string" || !SLUG.test(r.role)
      || Object.keys(r).length !== 2) errs.push(`agents[${i}]: needs exactly did and role`);
  });
  if (!Array.isArray(o.workflows)) errs.push("workflows: not an array");
  else o.workflows.forEach((w, i) => {
    const r = w as Record<string, unknown> | null;
    if (!r || typeof r !== "object" || typeof r.id !== "string" || !SLUG.test(r.id) || typeof r.version !== "string"
      || !SEMVER.test(r.version) || Object.keys(r).length !== 2) errs.push(`workflows[${i}]: needs exactly id and version`);
  });
  if (!Array.isArray(o.data_types) || o.data_types.some((t) => typeof t !== "string" || !SLUG.test(t))
    || new Set(o.data_types).size !== o.data_types.length) errs.push("data_types: unique slugs");
  const p = o.policy as Record<string, unknown> | null;
  const slugs = (v: unknown) => Array.isArray(v) && v.every((t) => typeof t === "string" && SLUG.test(t))
    && new Set(v).size === v.length;
  if (!p || typeof p !== "object" || p.policy_gate !== true || !slugs(p.allowed_actions)
    || !slugs(p.human_approval_required_for) || Object.keys(p).length !== 3) {
    errs.push("policy: needs policy_gate true, allowed_actions and human_approval_required_for (unique slugs)");
  }
  if (o.previous_manifest_hash !== null && !isHex32(o.previous_manifest_hash)) {
    errs.push("previous_manifest_hash: null or 0x + 64 hex");
  }
  return errs;
}

export function assertManifest(m: unknown): asserts m is InstanceManifest {
  const errs = validateManifest(m);
  if (errs.length) throw new Error(`invalid manifest: ${errs.join("; ")}`);
}

/** The hash that goes on-chain: sha256 over the manifest's canonical JSON. */
export function manifestHash(m: InstanceManifest): Hex32 {
  return hashCanonical(m);
}

export interface ManifestKeyPair {
  privateKey: KeyObject;
  publicKeyHex: `0x${string}`;
}

/** A fresh Ed25519 key pair, in memory only (never written to a file). */
export function generateManifestKey(): ManifestKeyPair {
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  return { privateKey, publicKeyHex: rawPublicKeyHex(publicKey) };
}

/**
 * The manifest key's private key as PKCS#8 DER hex (FM-21: only for the SIMULATED test keys of an export bundle,
 * which is never committed). Never print or log it.
 */
export function exportManifestPrivateKey(key: ManifestKeyPair): `0x${string}` {
  return `0x${key.privateKey.export({ type: "pkcs8", format: "der" }).toString("hex")}`;
}

/** The key pair back from `exportManifestPrivateKey`'s hex; refuses anything that is not an Ed25519 key. */
export function manifestKeyFromPrivate(hex: string): ManifestKeyPair {
  if (typeof hex !== "string" || !/^0x([0-9a-f]{2})+$/.test(hex)) throw new Error("manifest key: not hex (value not shown)");
  const privateKey = createPrivateKey({ key: Buffer.from(hex.slice(2), "hex"), format: "der", type: "pkcs8" });
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("manifest key: not ed25519");
  return { privateKey, publicKeyHex: rawPublicKeyHex(createPublicKey(privateKey)) };
}

function rawPublicKeyHex(pub: KeyObject): `0x${string}` {
  const der = pub.export({ type: "spki", format: "der" });
  return `0x${der.subarray(der.length - 32).toString("hex")}`;
}

// SPKI DER prefix for a raw Ed25519 public key (RFC 8410).
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function publicKeyFromHex(hex: string): KeyObject {
  if (!/^0x[0-9a-f]{64}$/.test(hex)) throw new Error("public_key: not 32 bytes hex");
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(hex.slice(2), "hex")]),
    format: "der",
    type: "spki",
  });
}

export function signManifest(m: InstanceManifest, key: ManifestKeyPair): SignedManifest {
  assertManifest(m);
  const sig = sign(null, Buffer.from(canonicalJson(m)), key.privateKey);
  return {
    manifest: m,
    signature: {
      alg: "ed25519",
      public_key: rawPublicKeyHex(createPublicKey(key.privateKey)),
      signature: `0x${sig.toString("hex")}`,
    },
  };
}

/**
 * Sign any payload's canonical JSON with an instance's manifest key (Ed25519), e.g. a federation request or response
 * (FM-20). The signer is identified by its signed manifest, whose hash the chain holds.
 */
export function signWithManifestKey(payload: unknown, key: ManifestKeyPair): `0x${string}` {
  return `0x${sign(null, Buffer.from(canonicalJson(payload)), key.privateKey).toString("hex")}`;
}

/** Verify a `signWithManifestKey` signature. Returns false for any failure; never throws on bad input. */
export function verifyManifestKeySignature(payload: unknown, signatureHex: string, publicKeyHex: string): boolean {
  try {
    if (!/^0x[0-9a-f]{128}$/.test(signatureHex)) return false;
    return verify(null, Buffer.from(canonicalJson(payload)), publicKeyFromHex(publicKeyHex),
      Buffer.from(signatureHex.slice(2), "hex"));
  } catch {
    return false;
  }
}

/** Compare two semver x.y.z strings: negative if a < b, 0 if equal, positive if a > b. */
export function compareSemver(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Why a manifest upgrade is refused (FM-19); each is also the trace's policy rule. */
export type ManifestUpgradeProblem =
  | "manifest-invalid" | "manifest-wrong-key" | "manifest-not-linked" | "manifest-other-instance"
  | "manifest-version-not-higher" | "manifest-agents-changed" | "manifest-data-types-removed";

/**
 * Check that `next` is a valid upgrade of `current` (FM-19, docs/plan.md step 3): signed with the instance's manifest
 * key, `previous_manifest_hash` = the hash of `current`, same instance, a higher version, the same agents, and no data
 * type removed (an instance's data stays). Returns the first problem, or null if the upgrade is valid.
 */
export function checkManifestUpgrade(
  current: SignedManifest, next: SignedManifest, manifestPublicKeyHex: string,
): ManifestUpgradeProblem | null {
  if (validateManifest(next?.manifest).length) return "manifest-invalid";
  if (!verifyManifest(next, manifestPublicKeyHex)) return "manifest-wrong-key";
  const c = current.manifest;
  const n = next.manifest;
  if (n.previous_manifest_hash !== manifestHash(c)) return "manifest-not-linked";
  if (n.instance_id !== c.instance_id) return "manifest-other-instance";
  if (compareSemver(n.version, c.version) <= 0) return "manifest-version-not-higher";
  if (canonicalJson(n.agents) !== canonicalJson(c.agents)) return "manifest-agents-changed";
  if (c.data_types.some((t) => !n.data_types.includes(t))) return "manifest-data-types-removed";
  return null;
}

/**
 * Verify a signed manifest: valid shape, a good signature, and (if given) the expected signer key.
 * Returns false for any failure; never throws on bad input.
 */
export function verifyManifest(sm: SignedManifest, expectedPublicKeyHex?: string): boolean {
  try {
    if (validateManifest(sm.manifest).length) return false;
    if (sm.signature.alg !== "ed25519") return false;
    if (expectedPublicKeyHex !== undefined && sm.signature.public_key !== expectedPublicKeyHex.toLowerCase()) return false;
    if (!/^0x[0-9a-f]{128}$/.test(sm.signature.signature)) return false;
    return verify(
      null,
      Buffer.from(canonicalJson(sm.manifest)),
      publicKeyFromHex(sm.signature.public_key),
      Buffer.from(sm.signature.signature.slice(2), "hex"),
    );
  } catch {
    return false;
  }
}
