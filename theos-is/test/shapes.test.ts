import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  MANIFEST_OPTIONAL, MANIFEST_REQUIRED, TRACE_REQUIRED, TraceStore, canonicalJson, chainDid, didFromUuid, generateManifestKey,
  hashCanonical, manifestHash, newDid, parseDid, signManifest, validateManifest, validateTrace, verifyManifest,
} from "../src/index.js";
import { sampleDraft, sampleManifest } from "./fixtures.js";

const schema = (n: string) => JSON.parse(readFileSync(join(import.meta.dirname, "..", "schemas", n), "utf8"));

describe("canonical JSON", () => {
  it("sorts keys at every level and drops undefined fields", () => {
    expect(canonicalJson({ b: 1, a: { d: [1, "x"], c: null }, z: undefined })).toBe('{"a":{"c":null,"d":[1,"x"]},"b":1}');
    expect(hashCanonical({ a: 1, b: 2 })).toBe(hashCanonical({ b: 2, a: 1 }));
  });

  it("refuses values JSON can't round-trip", () => {
    expect(() => canonicalJson({ n: Number.NaN })).toThrow();
    expect(() => canonicalJson([undefined])).toThrow();
    expect(() => canonicalJson({ b: 1n })).toThrow();
  });
});

describe("DID format", () => {
  it("makes and parses did:firma:{uuid}", () => {
    const d = newDid();
    expect(d).toMatch(/^did:firma:[0-9a-f-]{36}$/);
    expect(parseDid(d)?.kind).toBe("uuid");
    expect(didFromUuid("0F8FAD5B-D9CB-469F-A165-70867728950E")).toBe("did:firma:0f8fad5b-d9cb-469f-a165-70867728950e");
  });

  it("accepts the on-chain form only on an allowed testnet", () => {
    expect(chainDid(11155420, 7n)).toBe("did:firma:11155420:7");
    expect(parseDid("did:firma:31337:42")).toEqual({ kind: "chain", did: "did:firma:31337:42", chainId: 31337, onChainId: "42" });
    expect(() => chainDid(1, "7")).toThrow(/not an allowed testnet/);
    expect(parseDid("did:firma:10:42")).toBeNull();
    expect(parseDid("did:example:123")).toBeNull();
    expect(parseDid("did:firma:not-a-uuid")).toBeNull();
  });
});

describe("instance manifest", () => {
  it("the JSON Schema and the validator require the same fields", () => {
    const s = schema("manifest.schema.json");
    expect(s.required).toEqual([...MANIFEST_REQUIRED]);
    expect(Object.keys(s.properties)).toEqual([...MANIFEST_REQUIRED, ...MANIFEST_OPTIONAL]);
    expect(s.properties.data_label.const).toBe("SIMULATED / PROTOTYPE");
  });

  it("a sample manifest is valid and is labelled SIMULATED / PROTOTYPE", () => {
    const m = sampleManifest();
    expect(validateManifest(m)).toEqual([]);
    expect(validateManifest({ ...m, data_label: "REAL" })).toContain('data_label: must be "SIMULATED / PROTOTYPE"');
    expect(validateManifest({ ...m, extra: 1 })).toContain("unknown field extra");
    expect(validateManifest({ ...m, version: "1.0" })).toContain("version: not semver x.y.z");
    // FM-17: the policy gate's allow-list is required, unique slugs.
    const POLICY_ERR = "policy: needs policy_gate true, allowed_actions and human_approval_required_for (unique slugs)";
    const { allowed_actions: _a, ...noAllow } = m.policy;
    expect(validateManifest({ ...m, policy: noAllow })).toContain(POLICY_ERR);
    expect(validateManifest({ ...m, policy: { ...m.policy, allowed_actions: ["x", "x"] } })).toContain(POLICY_ERR);
    expect(schema("manifest.schema.json").properties.policy.required).toEqual(Object.keys(m.policy));
  });

  it("is signed and verified; any change or another key fails", () => {
    const key = generateManifestKey();
    const sm = signManifest(sampleManifest(), key);
    expect(verifyManifest(sm)).toBe(true);
    expect(verifyManifest(sm, key.publicKeyHex)).toBe(true);
    expect(verifyManifest(sm, generateManifestKey().publicKeyHex)).toBe(false);
    expect(verifyManifest({ ...sm, manifest: { ...sm.manifest, name: "Settlemint Beta (SIMULATED / PROTOTYPE)" } })).toBe(false);
    const other = signManifest(sampleManifest(), generateManifestKey());
    expect(verifyManifest({ manifest: sm.manifest, signature: other.signature })).toBe(false);
    expect(verifyManifest({ ...sm, signature: { ...sm.signature, signature: "0x00" } })).toBe(false);
  });

  it("the hash ignores key order, so a v1.1 manifest links back to v1.0", () => {
    const v10 = sampleManifest();
    const shuffled = Object.fromEntries(Object.entries(v10).reverse()) as typeof v10;
    expect(manifestHash(shuffled)).toBe(manifestHash(v10));
    const v11 = { ...v10, version: "1.1.0", previous_manifest_hash: manifestHash(v10) };
    expect(validateManifest(v11)).toEqual([]);
    expect(manifestHash(v11)).not.toBe(manifestHash(v10));
  });
});

describe("trace events (INSERT-only)", () => {
  it("the JSON Schema and the validator require the same fields", () => {
    const s = schema("trace.schema.json");
    expect(s.required).toEqual([...TRACE_REQUIRED]);
    expect(Object.keys(s.properties)).toEqual([...TRACE_REQUIRED]);
  });

  it("append fills seq, hash chain, label and a null firmamint_attestation_id", () => {
    const store = new TraceStore(sampleManifest().instance_id);
    const a = store.append(sampleDraft(0));
    const b = store.append(sampleDraft(1));
    expect(a.seq).toBe(0);
    expect(a.prev_trace_hash).toBeNull();
    expect(b.seq).toBe(1);
    expect(b.prev_trace_hash).toMatch(/^0x[0-9a-f]{64}$/);
    expect(a.firmamint_attestation_id).toBeNull();
    expect(a.data_label).toBe("SIMULATED / PROTOTYPE");
    expect(validateTrace(b)).toEqual([]);
    expect(store.verifyChain()).toBe(true);
  });

  it("stored rows can't be changed and there is no update or delete", () => {
    const store = new TraceStore(sampleManifest().instance_id);
    const row = store.append(sampleDraft(0));
    expect(() => { (row as { action: string }).action = "edited"; }).toThrow(TypeError);
    expect(() => { (row.policy as { gate: string }).gate = "deny"; }).toThrow(TypeError);
    expect(store.rows()[0]!.action).toBe("log-reading");
    const api = Object.getOwnPropertyNames(TraceStore.prototype);
    expect(api.filter((n) => /update|delete|remove|set|clear/i.test(n))).toEqual([]);
  });

  it("one write path for humans and agents; no actor approves its own action", () => {
    const store = new TraceStore(sampleManifest().instance_id);
    const human = newDid();
    store.append(sampleDraft(0, { actor_did: human, actor_kind: "human", action: "approve-share" }));
    const agent = newDid();
    const approval = { required: true, approver_did: human, approval_hash: hashCanonical({ simulated: true }) };
    expect(store.append(sampleDraft(1, { actor_did: agent, action: "share-data", approval })).approval.approver_did).toBe(human);
    expect(() => store.append(sampleDraft(2, { actor_did: agent, approval: { ...approval, approver_did: agent } })))
      .toThrow(/can't approve its own action/);
    expect(() => store.append(sampleDraft(3, { approval: { required: true, approver_did: null, approval_hash: null } })))
      .toThrow(/required but not given/);
    expect(store.size).toBe(2);
  });

  it("rejects content where a hash belongs", () => {
    const store = new TraceStore(sampleManifest().instance_id);
    expect(() => store.append(sampleDraft(0, { subject_hash: "Well 7 read 12.3 m3" as `0x${string}` }))).toThrow(/subject_hash/);
  });
});
