// FM-43: delete-on-revoke. A's manifest (schema v1) asks receivers to delete what they got under a consent once it is
// revoked; B declares it honours that; after the revoke B deletes its copies and anchors a signed `federated-delete`
// trace (ids and hashes only), and A verifies it, or marks it `federated-delete-overdue` after N of B's anchors.
// Auditable compliance, not enforcement (docs/threat-model.md T4). SIMULATED / PROTOTYPE: made-up instances, humans
// and records; LocalAdapter (no network); work directories under theos-is/.work-fdel-* (git-ignored), never /tmp.

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DATA_LABEL, Instance, LocalAdapter, MANIFEST_SCHEMA_ID, MANIFEST_SCHEMA_ID_V1, checkManifestUpgrade, federatedRead,
  federatedRecordHash, generateManifestKey, newDid, signManifest, simulatedHuman, validateManifest, validateTrace,
  type ManifestFederation, type SignedFederatedDeletion, type TraceEvent,
} from "../src/index.js";

const THEOS = join(import.meta.dirname, "..");
const SECRET_VALUE = "SIMULATED-flow-reading-9182";
const TYPE = "water-readings";
const N = 2;

const actions = (rows: readonly TraceEvent[]) => rows.map((r) => `${r.action} ${r.policy.gate}/${r.policy.rule}`);
const human = simulatedHuman(newDid()); // a SIMULATED human who approves manifest upgrades
const operator = newDid(); // a SIMULATED human operator of A (grants and revokes)

const SHARER: ManifestFederation = {
  on_revoke: [{ data_type: TYPE, rule: "delete-received", delete_within_anchors: N }], honours_on_revoke: [],
};
const RECEIVER: ManifestFederation = { on_revoke: [], honours_on_revoke: ["delete-received"] };

async function toV1(i: Instance, federation: ManifestFederation): Promise<void> {
  const next = i.signManifestDraft(i.draftManifestUpgrade({ version: "1.1.0", changes: { federation } }));
  const r = await i.upgradeManifest(i.agentDid, next, (p) => human.approve(p));
  expect(r.status).toBe("done");
  expect(i.signedManifest.manifest.schema).toBe(MANIFEST_SCHEMA_ID_V1);
}

/** Fresh A (sharer, v1 with the rule) and B (receiver, v1, honours it) on one chain; B has read A's records once. */
async function granted(root: string, chain: LocalAdapter, tag: string): Promise<{ A: Instance; B: Instance }> {
  const connect = async () => chain;
  const A = await Instance.create({ root, connect, name: `Instance A ${tag}`, agentRole: "steward-agent", dataTypes: [TYPE] });
  const B = await Instance.create({ root, connect, name: `Instance B ${tag}`, agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
  await toV1(A, SHARER);
  await toV1(B, RECEIVER);
  A.putData(TYPE, { simulated: true, value: SECRET_VALUE });
  expect(await A.grantConsent(operator, B.id, TYPE, { peerManifest: B.signedManifest })).toMatchObject({ status: "done" });
  expect(await federatedRead(B, A, TYPE)).toMatchObject({ status: "read" });
  return { A, B };
}

/** B anchors one batch with one SIMULATED trace of its own in it (moves B's anchor count on). */
async function otherAnchor(B: Instance): Promise<void> {
  B.record({
    actor_did: B.agentDid, actor_kind: "agent", action: "log-reading", subject_hash: federatedRecordHash({ simulated: true, n: Math.random() }),
    policy: { gate: "allow", rule: "allowed-action" }, approval: { required: false, approver_did: null, approval_hash: null },
  });
  expect(await B.anchor()).toMatchObject({ anchored: true });
}

describe("delete on revoke (FM-43)", () => {
  let root: string;
  let chain: LocalAdapter;

  beforeAll(() => {
    root = mkdtempSync(join(THEOS, ".work-fdel-"));
    chain = new LocalAdapter();
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("manifest v1: federation only in v1, rules only for held types, and an upgrade can't drop it", async () => {
    const connect = async () => chain;
    const X = await Instance.create({ root, connect, name: "Instance X", agentRole: "steward-agent", dataTypes: [TYPE] });
    const v0 = X.signedManifest.manifest;
    expect(v0.schema).toBe(MANIFEST_SCHEMA_ID);
    expect(validateManifest({ ...v0, federation: SHARER })).toContain("federation: only in schema v1");
    expect(validateManifest({ ...v0, schema: MANIFEST_SCHEMA_ID_V1 })).toContain(
      "federation: needs on_revoke (data_type, rule, delete_within_anchors) and honours_on_revoke");
    expect(validateManifest({ ...v0, schema: MANIFEST_SCHEMA_ID_V1, federation: SHARER })).toEqual([]);
    const bad = (f: unknown) => validateManifest({ ...v0, schema: MANIFEST_SCHEMA_ID_V1, federation: f }).length > 0;
    expect(bad({ ...SHARER, on_revoke: [{ data_type: "work-orders", rule: "delete-received", delete_within_anchors: 1 }] })).toBe(true);
    expect(bad({ ...SHARER, on_revoke: [{ data_type: TYPE, rule: "keep", delete_within_anchors: 1 }] })).toBe(true);
    expect(bad({ ...SHARER, on_revoke: [{ data_type: TYPE, rule: "delete-received", delete_within_anchors: 0 }] })).toBe(true);
    expect(bad({ ...SHARER, on_revoke: [...SHARER.on_revoke, ...SHARER.on_revoke] })).toBe(true);
    expect(bad({ ...RECEIVER, honours_on_revoke: ["delete-received", "delete-received"] })).toBe(true);

    await toV1(X, SHARER);
    // Signed and on-chain like every manifest change: the chain holds the v1 manifest's hash.
    expect(await X.verifyOnChain()).toBe(true);
    const key = generateManifestKey();
    const cur = signManifest(X.signedManifest.manifest, key);
    const { federation: _f, ...rest } = X.draftManifestUpgrade({ version: "1.2.0" });
    const back = signManifest({ ...rest, schema: MANIFEST_SCHEMA_ID }, key);
    expect(checkManifestUpgrade(cur, back, key.publicKeyHex)).toBe("manifest-federation-removed");
  });

  it("a grant of a type with a rule needs the receiver's on-chain manifest, and that it honours the rule", async () => {
    const connect = async () => chain;
    const A = await Instance.create({ root, connect, name: "Instance A grant", agentRole: "steward-agent", dataTypes: [TYPE, "work-orders"] });
    const B = await Instance.create({ root, connect, name: "Instance B grant", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
    const C = await Instance.create({ root, connect, name: "Instance C grant", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
    await toV1(A, SHARER);
    const bV0 = B.signedManifest;
    await toV1(B, RECEIVER);
    expect(await A.grantConsent(operator, B.id, TYPE)).toMatchObject({ status: "refused", reason: "peer-manifest-not-verified" });
    // B's old manifest is no longer the one on the chain.
    expect(await A.grantConsent(operator, B.id, TYPE, { peerManifest: bV0 }))
      .toMatchObject({ status: "refused", reason: "peer-manifest-not-verified" });
    // C's manifest for B's id: refused.
    expect(await A.grantConsent(operator, B.id, TYPE, { peerManifest: C.signedManifest }))
      .toMatchObject({ status: "refused", reason: "peer-manifest-not-verified" });
    // C (v0) doesn't honour delete-received.
    expect(await A.grantConsent(operator, C.id, TYPE, { peerManifest: C.signedManifest }))
      .toMatchObject({ status: "refused", reason: "peer-does-not-honour-on-revoke" });
    expect(await chain.hasConsent(A.id, C.id, TYPE)).toBe(false);
    // A type with no rule is granted as before (FM-20), no manifest needed.
    expect(await A.grantConsent(operator, C.id, "work-orders")).toMatchObject({ status: "done" });
    expect(await A.grantConsent(operator, B.id, TYPE, { peerManifest: B.signedManifest })).toMatchObject({ status: "done" });
    expect(actions(A.traces.rows()).filter((a) => a.includes("consent-grant"))).toEqual([
      "refuse.consent-grant deny/peer-manifest-not-verified", "refuse.consent-grant deny/peer-manifest-not-verified",
      "refuse.consent-grant deny/peer-manifest-not-verified", "refuse.consent-grant deny/peer-does-not-honour-on-revoke",
      "consent-grant allow/human-consent-decision", "consent-grant allow/human-consent-decision",
    ]);
  });

  it("grant, read, revoke: B deletes and anchors federated-delete, A verifies it; no content in any trace", async () => {
    const { A, B } = await granted(root, chain, "ok");
    expect(B.readReceivedData(A.id, TYPE)).toEqual([{ simulated: true, value: SECRET_VALUE, data_label: DATA_LABEL }]);
    // Consent still active: nothing to delete.
    expect(await B.deleteOnRevoke()).toEqual([]);
    expect(await A.revokeConsent(operator, B.id, TYPE)).toMatchObject({ status: "done" });
    expect(A.owedDeletions()).toMatchObject([{ to: B.id, data_type: TYPE, within: N, count: 1, status: "pending" }]);

    const del = await B.deleteOnRevoke();
    expect(del).toHaveLength(1);
    expect(del[0]).toMatchObject({ status: "deleted", deletion: { from_instance: A.id, to_instance: B.id, count: 1 } });
    expect(B.readReceivedData(A.id, TYPE)).toEqual([]);
    expect(existsSync(join(B.dir, "received", A.id, `${TYPE}.jsonl`))).toBe(false);
    expect(await B.deleteOnRevoke()).toEqual([]); // nothing left to delete
    expect(B.federatedDeletionProof(A.id, TYPE)).toBeNull(); // not anchored yet
    await B.anchor();
    const proof = B.federatedDeletionProof(A.id, TYPE)!;
    expect(proof.trace.firmamint_attestation_id).toMatch(/^fma:/);

    const v = await A.verifyFederatedDelete(proof);
    expect(v.status).toBe("verified");
    expect(A.owedDeletions()[0]!.status).toBe("verified");
    expect(await A.checkFederatedDeletes()).toEqual([]);
    // The trace table: federated-delete on B, a verified row on A.
    expect(actions(B.traces.rows()).filter((a) => a.includes("federated-delete"))).toEqual([
      "federated-delete allow/on-revoke-delete-received",
    ]);
    expect(actions(A.traces.rows()).slice(-1)).toEqual(["verify.federated-delete allow/deletion-verified"]);
    // A second copy of the same proof is not owed any more.
    expect(await A.verifyFederatedDelete(proof)).toMatchObject({ status: "refused", reason: "no-revoke-pending" });

    // No content anywhere: not in the statement, not in any trace on either side.
    for (const r of [...A.traces.rows(), ...B.traces.rows()]) expect(validateTrace(r)).toEqual([]);
    expect(JSON.stringify(proof)).not.toContain(SECRET_VALUE);
    expect(readFileSync(join(A.dir, "traces.jsonl"), "utf8")).not.toContain(SECRET_VALUE);
    expect(readFileSync(join(B.dir, "traces.jsonl"), "utf8")).not.toContain(SECRET_VALUE);
    expect(JSON.stringify(await chain.events())).not.toContain(SECRET_VALUE);
  });

  it("B doesn't delete: after N of B's anchors A shows federated-delete-overdue", async () => {
    const { A, B } = await granted(root, chain, "overdue");
    await A.revokeConsent(operator, B.id, TYPE);
    await otherAnchor(B);
    expect(await A.checkFederatedDeletes()).toEqual([]); // 1 of N
    await otherAnchor(B);
    const rows = await A.checkFederatedDeletes();
    expect(actions(rows)).toEqual(["federated-delete-overdue deny/deletion-overdue"]);
    expect(rows[0]!.subject_hash).toBe(A.owedDeletions()[0]!.consent_id);
    expect(A.owedDeletions()[0]!.status).toBe("overdue");
    expect(await A.checkFederatedDeletes()).toEqual([]); // once
    expect(B.readReceivedData(A.id, TYPE)).toHaveLength(1); // the copy is still there: compliance, not enforcement

    // A deletion that comes after the deadline doesn't count.
    await B.deleteOnRevoke();
    await B.anchor();
    expect(await A.verifyFederatedDelete(B.federatedDeletionProof(A.id, TYPE)!))
      .toMatchObject({ status: "refused", reason: "anchored-too-late" });
  });

  it("a forged or incomplete deletion proof is refused (wrong hashes, wrong signer, not anchored)", async () => {
    const { A, B } = await granted(root, chain, "forged");
    // A serves a second record whose response never reaches B (B requested, A served, B never received it).
    A.putData(TYPE, { simulated: true, value: "SIMULATED-second-record" });
    const req = B.requestFederatedRead(B.agentDid, A.id, TYPE);
    if (req.status !== "requested") throw new Error("request");
    expect(await A.serveFederatedRead(req.request)).toMatchObject({ status: "served" });
    await A.revokeConsent(operator, B.id, TYPE);
    expect(A.owedDeletions()[0]!.count).toBe(2);
    await B.deleteOnRevoke();
    await B.anchor();
    const proof = B.federatedDeletionProof(A.id, TYPE)!;
    const C = await Instance.create({
      root, connect: async () => chain, name: "Instance C forged", agentRole: "ledger-agent", dataTypes: ["harvest-logs"],
    });
    const forged = (f: (p: SignedFederatedDeletion) => void) => { const p = structuredClone(proof); f(p); return p; };
    const reasons = [];
    for (const p of [
      forged((p) => { p.deletion.record_hashes.push(federatedRecordHash({ simulated: true })); p.deletion.count++; }),
      forged((p) => { p.manifest = C.signedManifest; }),
      forged((p) => { p.signature = `0x${"00".repeat(64)}`; }),
      forged((p) => { p.attestation = { ...p.attestation, proof: [] , root: `0x${"11".repeat(32)}` }; }),
      forged((p) => { p.deletion.from_instance = C.id; }),
      forged((p) => { (p as { deletion: unknown }).deletion = null; }),
      proof, // honest, but it covers one record of the two A sent
    ]) {
      const r = await A.verifyFederatedDelete(p);
      expect(r.status).toBe("refused");
      if (r.status === "refused") reasons.push(r.reason);
    }
    expect(reasons).toEqual([
      "signer-not-verified", "signer-not-verified", "signer-not-verified", "not-anchored", "wrong-instance",
      "deletion-invalid", "hashes-incomplete",
    ]);
    expect(actions(A.traces.rows()).slice(-1)).toEqual(["refuse.federated-delete deny/hashes-incomplete"]);
    expect(A.owedDeletions()[0]!.status).toBe("pending");
  });

  it("a halted B deletes nothing (halted.federated-delete); A then sees it overdue", async () => {
    const { A, B } = await granted(root, chain, "halted");
    await A.revokeConsent(operator, B.id, TYPE);
    B.halt(newDid());
    expect(await B.deleteOnRevoke()).toMatchObject([{ status: "halted" }]);
    expect(actions(B.traces.rows()).slice(-1)).toEqual(["halted.federated-delete deny/runtime-halted"]);
    expect(B.readReceivedData(A.id, TYPE)).toHaveLength(1);
    await otherAnchor(B);
    await otherAnchor(B);
    expect(actions(await A.checkFederatedDeletes())).toEqual(["federated-delete-overdue deny/deletion-overdue"]);
  });
});
