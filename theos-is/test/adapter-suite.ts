// The ChainAdapter test suite, run against every adapter (FM-15, exit criterion E10): LocalAdapter in
// test/chain.test.ts, EvmAdapter on a fresh Anvil in test/evm.test.ts. Same calls, same results.
// SIMULATED / PROTOTYPE: actors are made-up names (LocalAdapter) or fresh throwaway testnet keys (EvmAdapter).

import { randomUUID } from "node:crypto";
import { beforeEach, describe, expect, it } from "vitest";
import {
  ChainError, TraceStore, anchorPending, generateManifestKey, manifestHash, merkleRoot, newDid, sha256, signManifest,
  traceLeaf, verifyManifest, type ChainAdapter, type Hex32,
} from "../src/index.js";
import { sampleDraft, sampleManifest } from "./fixtures.js";

/** Every actor (caller or key) the suite uses. An adapter harness maps each name to a caller of its kind. */
export const ACTORS = [
  "owner-a", "anchor-a", "owner-b", "anchor-b", "owner-a2", "anchor-a2", "anchor-b2", "anchor-a-rotated", "ctrl-x",
  "ctrl-1", "ctrl-a", "ctrl-b", "late-key", "k", "c", "o", "x", "not-a-key",
] as const;
export type ActorName = (typeof ACTORS)[number];

export interface Harness {
  chain: ChainAdapter;
  /** The caller / key for an actor name; the same name gives the same actor within one test. */
  who(name: ActorName): string;
}

const leaf = (i: number): Hex32 => sha256(`SIMULATED leaf ${i}`);

/** Registers the shared tests; `fresh` gives a new, empty chain for every test. */
export function adapterSuite(label: string, fresh: () => Promise<Harness>): void {
  describe(`ChainAdapter suite: ${label}`, () => {
    let chain: ChainAdapter;
    let who: Harness["who"];
    let OWNER_A: string, ANCHOR_A: string, OWNER_B: string, ANCHOR_B: string;
    let A: string;
    let B: string;

    beforeEach(async () => {
      ({ chain, who } = await fresh());
      [OWNER_A, ANCHOR_A, OWNER_B, ANCHOR_B] = [who("owner-a"), who("anchor-a"), who("owner-b"), who("anchor-b")];
      A = (await chain.registerInstance(OWNER_A, { salt: "instance-a (SIMULATED)", anchorKey: ANCHOR_A })).instanceId;
      B = (await chain.registerInstance(OWNER_B, { salt: "instance-b (SIMULATED)", anchorKey: ANCHOR_B })).instanceId;
    });

    it("registers instances once, with a separate anchor key", async () => {
      await expect(chain.registerInstance(OWNER_A, { salt: "instance-a (SIMULATED)", anchorKey: who("x") }))
        .rejects.toMatchObject({ code: "InstanceExists" });
      await expect(chain.registerInstance(who("o"), { salt: randomUUID(), anchorKey: who("o") })).rejects.toThrow(/differ/);
      await expect(chain.registerInstance(who("o"), { salt: "", anchorKey: who("k") })).rejects.toThrow(/salt/);
      expect((await chain.getInstance(A))?.owner).toBe(OWNER_A);
      expect((await chain.getInstance(A))?.pendingOwner).toBeNull();
    });

    it("derives the instance id from owner + salt (FM-11): two owners, same salt, different ids", async () => {
      const salt = "shared-salt (SIMULATED)";
      expect(chain.instanceIdFor(OWNER_A, salt)).toBe(chain.instanceIdFor(OWNER_A, salt));
      expect(chain.instanceIdFor(OWNER_A, salt)).not.toBe(chain.instanceIdFor(OWNER_B, salt));
      expect(chain.instanceIdFor(OWNER_A, salt)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const ra = await chain.registerInstance(OWNER_A, { salt, anchorKey: who("anchor-a2") });
      const rb = await chain.registerInstance(OWNER_B, { salt, anchorKey: who("anchor-b2") });
      expect(ra.instanceId).toBe(chain.instanceIdFor(OWNER_A, salt));
      expect(rb.instanceId).toBe(chain.instanceIdFor(OWNER_B, salt));
      expect(ra.instanceId).not.toBe(rb.instanceId);
      expect((await chain.getInstance(rb.instanceId))?.owner).toBe(OWNER_B);
      // The id is a uuid, so a TraceStore can use it as instance_id.
      expect(new TraceStore(ra.instanceId).instanceId).toBe(ra.instanceId);
    });

    it("rotates the anchor key after revoke: old key refused, new key anchors", async () => {
      const root = merkleRoot([leaf(0)]);
      const NEW = who("anchor-a-rotated");
      await expect(chain.setAnchorKey(OWNER_A, { instanceId: A, newKey: NEW })).rejects.toMatchObject({ code: "AnchorKeyActive" });
      await chain.revokeKey(OWNER_A, { instanceId: A, key: ANCHOR_A });
      await expect(chain.setAnchorKey(OWNER_A, { instanceId: A, newKey: OWNER_A })).rejects.toMatchObject({ code: "AnchorKeyIsOwner" });
      await expect(chain.setAnchorKey(OWNER_A, { instanceId: A, newKey: ANCHOR_A })).rejects.toMatchObject({ code: "KeyInUse" });
      await chain.setAnchorKey(OWNER_A, { instanceId: A, newKey: NEW });
      expect((await chain.getInstance(A))?.anchorKey).toBe(NEW);
      await expect(chain.anchorBatch(ANCHOR_A, { instanceId: A, batchId: "1", root, count: 1 })).rejects.toMatchObject({ code: "NotAnchorKey" });
      await chain.anchorBatch(NEW, { instanceId: A, batchId: "1", root, count: 1 });
      // The old key stays revoked and can't be revoked twice; the new key can be revoked like any instance key.
      expect(await chain.isKeyRevoked(A, ANCHOR_A)).toBe(true);
      await expect(chain.revokeKey(OWNER_A, { instanceId: A, key: ANCHOR_A })).rejects.toMatchObject({ code: "KeyRevokedAlready" });
      const ev = (await chain.events()).filter((e) => e.name === "AnchorKeySet");
      expect(ev.map((e) => e.args)).toEqual([{ instanceId: A, previousKey: ANCHOR_A, newKey: NEW }]);
    });

    it("a controller key can't later become the anchor key", async () => {
      await chain.registerDid(OWNER_A, { instanceId: A, did: newDid(), controllerKey: who("ctrl-x") });
      await chain.revokeKey(OWNER_A, { instanceId: A, key: ANCHOR_A });
      await expect(chain.setAnchorKey(OWNER_A, { instanceId: A, newKey: who("ctrl-x") }))
        .rejects.toMatchObject({ code: "KeyInUse" });
    });

    it("transfers ownership in two steps; the id stays, the new owner rotates the old anchor key", async () => {
      const NEW_OWNER = who("owner-a2");
      await chain.transferInstanceOwnership(OWNER_A, { instanceId: A, newOwner: NEW_OWNER });
      expect((await chain.getInstance(A))?.pendingOwner).toBe(NEW_OWNER);
      // Not yet accepted: the old owner still rules, the new one can't.
      expect((await chain.getInstance(A))?.owner).toBe(OWNER_A);
      await expect(chain.revokeKey(NEW_OWNER, { instanceId: A, key: ANCHOR_A })).rejects.toMatchObject({ code: "NotOwner" });
      await expect(chain.acceptInstanceOwnership(OWNER_B, { instanceId: A })).rejects.toMatchObject({ code: "NotPendingOwner" });
      await chain.acceptInstanceOwnership(NEW_OWNER, { instanceId: A });
      const rec = await chain.getInstance(A);
      expect(rec?.owner).toBe(NEW_OWNER);
      expect(rec?.pendingOwner).toBeNull();
      await expect(chain.acceptInstanceOwnership(NEW_OWNER, { instanceId: A })).rejects.toMatchObject({ code: "NotPendingOwner" });
      await expect(chain.setManifest(OWNER_A, { instanceId: A, manifestHash: sha256("m"), version: "1.0.0" }))
        .rejects.toMatchObject({ code: "NotOwner" });
      // Handover: the new owner revokes the old operator's anchor key and rotates it.
      await chain.revokeKey(NEW_OWNER, { instanceId: A, key: ANCHOR_A });
      await chain.setAnchorKey(NEW_OWNER, { instanceId: A, newKey: who("anchor-a2") });
      await chain.anchorBatch(who("anchor-a2"), { instanceId: A, batchId: "1", root: merkleRoot([leaf(0)]), count: 1 });
      const names = (await chain.events()).map((e) => e.name);
      expect(names).toContain("InstanceOwnershipTransferStarted");
      expect(names).toContain("InstanceOwnershipTransferred");
    });

    it("a transfer can be cancelled, and can't go to a key of the instance", async () => {
      await expect(chain.transferInstanceOwnership(OWNER_A, { instanceId: A, newOwner: ANCHOR_A }))
        .rejects.toMatchObject({ code: "KeyInUse" });
      await chain.transferInstanceOwnership(OWNER_A, { instanceId: A, newOwner: who("owner-a2") });
      await chain.transferInstanceOwnership(OWNER_A, { instanceId: A, newOwner: null });
      await expect(chain.acceptInstanceOwnership(who("owner-a2"), { instanceId: A }))
        .rejects.toMatchObject({ code: "NotPendingOwner" });
      // A key registered after the proposal still can't accept.
      await chain.transferInstanceOwnership(OWNER_A, { instanceId: A, newOwner: who("late-key") });
      await expect(chain.registerDid(OWNER_A, { instanceId: A, did: newDid(), controllerKey: who("late-key") }))
        .rejects.toMatchObject({ code: "KeyInUse" });
    });

    it("non-owners can't rotate or transfer", async () => {
      await chain.revokeKey(OWNER_A, { instanceId: A, key: ANCHOR_A });
      await expect(chain.setAnchorKey(OWNER_B, { instanceId: A, newKey: who("k") })).rejects.toMatchObject({ code: "NotOwner" });
      await expect(chain.setAnchorKey(ANCHOR_A, { instanceId: A, newKey: who("k") })).rejects.toMatchObject({ code: "NotOwner" });
      await expect(chain.transferInstanceOwnership(OWNER_B, { instanceId: A, newOwner: OWNER_B }))
        .rejects.toMatchObject({ code: "NotOwner" });
      await expect(chain.transferInstanceOwnership(OWNER_A, { instanceId: randomUUID(), newOwner: OWNER_B }))
        .rejects.toMatchObject({ code: "UnknownInstance" });
    });

    it("refuses a DID controller key = owner, anchor key or proposed owner (KeyInUse)", async () => {
      await expect(chain.registerDid(OWNER_A, { instanceId: A, did: newDid(), controllerKey: OWNER_A }))
        .rejects.toMatchObject({ code: "KeyInUse" });
      await expect(chain.registerDid(OWNER_A, { instanceId: A, did: newDid(), controllerKey: ANCHOR_A }))
        .rejects.toMatchObject({ code: "KeyInUse" });
      await chain.transferInstanceOwnership(OWNER_A, { instanceId: A, newOwner: who("owner-a2") });
      await expect(chain.registerDid(OWNER_A, { instanceId: A, did: newDid(), controllerKey: who("owner-a2") }))
        .rejects.toMatchObject({ code: "KeyInUse" });
      // A DID belongs to one instance only.
      const did = newDid();
      await chain.registerDid(OWNER_A, { instanceId: A, did, controllerKey: who("ctrl-a") });
      await expect(chain.registerDid(OWNER_B, { instanceId: B, did, controllerKey: who("ctrl-b") }))
        .rejects.toMatchObject({ code: "DidExists" });
    });

    it("sets manifest hash + version (both versions visible); only the owner can", async () => {
      const key = generateManifestKey();
      const v10 = signManifest(sampleManifest({ instance_id: A }), key);
      expect(verifyManifest(v10, key.publicKeyHex)).toBe(true);
      await chain.setManifest(OWNER_A, { instanceId: A, manifestHash: manifestHash(v10.manifest), version: "1.0.0" });
      const v11 = { ...v10.manifest, version: "1.1.0", previous_manifest_hash: manifestHash(v10.manifest) };
      await chain.setManifest(OWNER_A, { instanceId: A, manifestHash: manifestHash(v11), version: "1.1.0" });
      const rec = await chain.getInstance(A);
      expect(rec?.manifestVersion).toBe("1.1.0");
      expect(rec?.manifests.map((m) => m.version)).toEqual(["1.0.0", "1.1.0"]);
      await expect(chain.setManifest(OWNER_B, { instanceId: A, manifestHash: manifestHash(v11), version: "2.0.0" }))
        .rejects.toThrow(/only the instance owner/);
      await expect(chain.setManifest(OWNER_A, { instanceId: A, manifestHash: manifestHash(v11), version: "1.1.0" }))
        .rejects.toThrow(/already set/);
    });

    it("registers DIDs and revokes keys; only the owner can", async () => {
      const did = newDid();
      await chain.registerDid(OWNER_A, { instanceId: A, did, controllerKey: who("ctrl-1") });
      await expect(chain.registerDid(OWNER_B, { instanceId: A, did: newDid(), controllerKey: who("c") })).rejects.toThrow(ChainError);
      await expect(chain.revokeKey(OWNER_B, { instanceId: A, key: who("ctrl-1") })).rejects.toThrow(ChainError);
      await chain.revokeKey(OWNER_A, { instanceId: A, key: who("ctrl-1") });
      expect(await chain.isKeyRevoked(A, who("ctrl-1"))).toBe(true);
      await expect(chain.revokeKey(OWNER_A, { instanceId: A, key: who("not-a-key") })).rejects.toThrow(/not a key/);
    });

    it("anchors a batch of traces; each trace verifies with its proof", async () => {
      const store = new TraceStore(A);
      for (let i = 0; i < 5; i++) store.append(sampleDraft(i));
      const res = await anchorPending(store, chain, ANCHOR_A, "1");
      expect(res?.count).toBe(5);
      expect((await chain.getAnchor(A, "1"))?.root).toBe(res?.root);
      for (const row of store.rows()) {
        const t = store.get(row.trace_id)!;
        const att = store.attestation(row.trace_id)!;
        expect(t.firmamint_attestation_id).toBe(att.attestation_id);
        expect(row.firmamint_attestation_id).toBeNull();
        expect(await chain.verifyTrace(t, att)).toBe(true);
        expect(await chain.verifyTrace({ ...t, action: "edited" }, att)).toBe(false);
      }
      // A second batch only takes the new rows.
      store.append(sampleDraft(5));
      expect((await anchorPending(store, chain, ANCHOR_A, "2"))?.count).toBe(1);
      expect(await anchorPending(store, chain, ANCHOR_A, "3")).toBeNull();
    });

    it("a trace doesn't verify against another instance's or batch's root", async () => {
      const sa = new TraceStore(A);
      sa.append(sampleDraft(0));
      sa.append(sampleDraft(1));
      await anchorPending(sa, chain, ANCHOR_A, "1");
      const row = sa.rows()[0]!;
      const att = sa.attestation(row.trace_id)!;
      expect(await chain.verifyTrace({ ...row, instance_id: B }, att)).toBe(false);
      expect(await chain.verifyTrace(row, { ...att, batch_id: "9" })).toBe(false);
      expect(await chain.verifyTrace(row, { ...att, root: sha256("x") })).toBe(false);
    });

    it("only the anchor key anchors, and a revoked anchor key can't", async () => {
      const root = merkleRoot([leaf(0)]);
      await expect(chain.anchorBatch(OWNER_A, { instanceId: A, batchId: "1", root, count: 1 })).rejects.toThrow(/anchor key/);
      await expect(chain.anchorBatch(ANCHOR_B, { instanceId: A, batchId: "1", root, count: 1 })).rejects.toThrow(/anchor key/);
      await chain.anchorBatch(ANCHOR_A, { instanceId: A, batchId: "1", root, count: 1 });
      await expect(chain.anchorBatch(ANCHOR_A, { instanceId: A, batchId: "1", root, count: 1 })).rejects.toThrow(/already/);
      await chain.revokeKey(OWNER_A, { instanceId: A, key: ANCHOR_A });
      await expect(chain.anchorBatch(ANCHOR_A, { instanceId: A, batchId: "2", root, count: 1 })).rejects.toThrow(/revoked/);
    });

    it("grants and revokes a federation consent; one instance can't change another's", async () => {
      await chain.grantConsent(OWNER_A, { from: A, to: B, dataType: "water-readings" });
      expect(await chain.hasConsent(A, B, "water-readings")).toBe(true);
      expect(await chain.hasConsent(B, A, "water-readings")).toBe(false);
      await expect(chain.revokeConsent(OWNER_B, { from: A, to: B, dataType: "water-readings" })).rejects.toThrow(/owner/);
      await expect(chain.grantConsent(OWNER_B, { from: A, to: B, dataType: "work-orders" })).rejects.toThrow(/owner/);
      await chain.revokeConsent(OWNER_A, { from: A, to: B, dataType: "water-readings" });
      expect(await chain.hasConsent(A, B, "water-readings")).toBe(false);
      const names = (await chain.events()).map((e) => e.name);
      expect(names.slice(-2)).toEqual(["ConsentGranted", "ConsentRevoked"]);
    });

    it("the leaf ignores firmamint_attestation_id, so anchoring never changes what was anchored", () => {
      const store = new TraceStore(A);
      const row = store.append(sampleDraft(0));
      expect(traceLeaf({ ...row, firmamint_attestation_id: `fma:${A}:1:0` })).toBe(traceLeaf(row));
    });
  });
}
