// FM-16 (docs/plan.md milestone step 1): two isolated synthetic instances, each with its own directory, keys and a
// signed manifest whose hash is on-chain. One suite, run on LocalAdapter (test/instance.test.ts) and on EvmAdapter on
// Anvil (test/evm.test.ts). SIMULATED / PROTOTYPE: made-up names and data types; keys are fresh throwaway testnet
// keys in memory; work directories live under theos-is/.work-instances-* (git-ignored), never /tmp.

import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DATA_LABEL, Instance, canonicalJson, federatedRead, manifestHash, newDid, sha256, simulatedHuman, verifyManifest,
  verifyBundleOffline, newChainKey,
  type ChainAdapter, type ChainKey, type Hex32, type InstanceChainKeys, type ManifestFederation,
} from "../src/index.js";
import { sampleDraft } from "./fixtures.js";

export interface InstanceHarness {
  /**
   * The `connect` both instances use: same chain, each with only its own keys (a restore, FM-21, also passes the
   * bundled previous owner key for step 1 of the transfer).
   */
  connect(keys: InstanceChainKeys & { previousOwner?: ChainKey }): Promise<ChainAdapter>;
}

const THEOS = join(import.meta.dirname, "..");

export function instanceSuite(label: string, fresh: () => Promise<InstanceHarness>): void {
  describe(`two isolated instances (FM-16): ${label}`, () => {
    let root: string;
    let A: Instance;
    let B: Instance;
    let h: InstanceHarness;

    beforeAll(async () => {
      root = mkdtempSync(join(THEOS, ".work-instances-"));
      h = await fresh();
      A = await Instance.create({
        root, connect: h.connect, name: "Instance A", agentRole: "steward-agent",
        dataTypes: ["water-readings", "work-orders"],
      });
      B = await Instance.create({
        root, connect: h.connect, name: "Instance B", agentRole: "ledger-agent",
        dataTypes: ["harvest-logs"],
      });
      // Human check: ids and on-chain manifest hashes (public values, no secret).
      for (const [n, i] of [["A", A], ["B", B]] as const) {
        const rec = await i.chain.getInstance(i.id);
        console.log(`[FM-16 ${label}] instance ${n} id=${i.id} on-chain manifest=${rec?.manifestHash} v${rec?.manifestVersion}`);
      }
    }, 120_000);

    afterAll(() => {
      if (root) rmSync(root, { recursive: true, force: true });
    });

    it("A and B have different ids, keys and directories", () => {
      expect(A.id).not.toBe(B.id);
      expect(A.dir).not.toBe(B.dir);
      const keysA = [A.owner, A.anchorKey, A.manifestPublicKey];
      const keysB = [B.owner, B.anchorKey, B.manifestPublicKey];
      expect(new Set([...keysA, ...keysB]).size).toBe(6);
      expect(A.owner).not.toBe(A.anchorKey);
      expect(A.agentDid).not.toBe(B.agentDid);
      expect(A.signedManifest.manifest.operator_did).not.toBe(B.signedManifest.manifest.operator_did);
      expect(readdirSync(root).sort()).toEqual([A.id, B.id].sort());
    });

    it("each directory holds only its own manifest, public info, traces and data, and no secret", () => {
      for (const i of [A, B]) {
        expect(readdirSync(i.dir).sort())
          .toEqual(["anchors.jsonl", "data", "instance.json", "manifest.json", "manifests.jsonl", "traces.jsonl"]);
        const info = i.readInfo();
        expect(info).toEqual({
          data_label: DATA_LABEL, instance_id: i.id, chain_id: i.chain.chainId, owner: i.owner,
          anchor_key: i.anchorKey, manifest_public_key: i.manifestPublicKey,
        });
        expect(readdirSync(join(i.dir, "data")).sort())
          .toEqual(i.signedManifest.manifest.data_types.map((t) => `${t}.jsonl`).sort());
        // Public facts only: no private key material in any file.
        for (const f of ["instance.json", "manifest.json", "manifests.jsonl"]) {
          const text = readFileSync(join(i.dir, f), "utf8");
          expect(text).not.toMatch(/private/i);
          expect(text).not.toMatch(/PRIVATE KEY/);
        }
      }
    });

    it("each manifest verifies with its own key only, and the on-chain hash is sha256 of its canonical JSON", async () => {
      for (const [i, other] of [[A, B], [B, A]] as const) {
        const stored = i.readStoredManifest();
        expect(stored.manifest.data_label).toBe(DATA_LABEL);
        expect(stored.manifest.instance_id).toBe(i.id);
        expect(stored.manifest.version).toBe("1.0.0");
        expect(stored.manifest.agents).toEqual([{ did: i.agentDid, role: expect.any(String) }]);
        expect(verifyManifest(stored, i.manifestPublicKey)).toBe(true);
        expect(verifyManifest(stored, other.manifestPublicKey)).toBe(false);
        const rec = await i.chain.getInstance(i.id);
        const expected: Hex32 = sha256(canonicalJson(stored.manifest));
        expect(rec?.manifestHash).toBe(expected);
        expect(manifestHash(stored.manifest)).toBe(expected);
        expect(rec?.manifestVersion).toBe("1.0.0");
        expect(rec?.owner).toBe(i.owner);
        expect(rec?.anchorKey).toBe(i.anchorKey);
        expect(await i.verifyOnChain()).toBe(true);
      }
    });

    it("A's owner and anchor key can't act on B (E8), and B's adapter holds none of A's keys", async () => {
      const root32 = sha256("SIMULATED root");
      await expect(A.chain.setManifest(A.owner, { instanceId: B.id, manifestHash: root32, version: "9.9.9" }))
        .rejects.toMatchObject({ code: "NotOwner" });
      await expect(A.chain.revokeKey(A.owner, { instanceId: B.id, key: B.anchorKey }))
        .rejects.toMatchObject({ code: "NotOwner" });
      await expect(A.chain.grantConsent(A.owner, { from: B.id, to: A.id, dataType: "harvest-logs" }))
        .rejects.toMatchObject({ code: "NotOwner" });
      await expect(A.chain.transferInstanceOwnership(A.owner, { instanceId: B.id, newOwner: A.owner }))
        .rejects.toMatchObject({ code: "NotOwner" });
      await expect(A.chain.anchorBatch(A.anchorKey, { instanceId: B.id, batchId: "x", root: root32, count: 1 }))
        .rejects.toMatchObject({ code: "NotAnchorKey" });
      // B is unchanged.
      expect(await B.verifyOnChain()).toBe(true);
      expect(await B.chain.isKeyRevoked(B.id, B.anchorKey)).toBe(false);
      expect(await B.chain.hasConsent(B.id, A.id, "harvest-logs")).toBe(false);
      expect((await B.chain.getInstance(B.id))?.pendingOwner).toBeNull();
      expect(await B.chain.getAnchor(B.id, "x")).toBeNull();
    });

    it("traces and data stay in their own instance; each anchors with its own anchor key", async () => {
      A.record(sampleDraft(0, { actor_did: A.agentDid }));
      A.record(sampleDraft(1, { actor_did: A.agentDid }));
      B.record(sampleDraft(0, { actor_did: B.agentDid }));
      A.putData("water-readings", { reading: 1, simulated: true });
      expect(() => A.putData("harvest-logs", { simulated: true })).toThrow(/not in the manifest/);
      expect(A.readStoredTraces().map((t) => t.instance_id)).toEqual([A.id, A.id]);
      expect(B.readStoredTraces().map((t) => t.instance_id)).toEqual([B.id]);
      expect(A.readStoredTraces()).toEqual(A.traces.rows());
      expect(A.traces.verifyChain() && B.traces.verifyChain()).toBe(true);
      expect(await A.anchor("1")).toMatchObject({ count: 2 });
      expect(await B.anchor("1")).toMatchObject({ count: 1 });
      for (const i of [A, B]) {
        for (const r of i.traces.rows()) {
          expect(await i.chain.verifyTrace(i.traces.get(r.trace_id)!, i.traces.attestation(r.trace_id)!)).toBe(true);
        }
      }
      expect((await A.chain.getAnchor(A.id, "1"))?.count).toBe(2);
      expect((await B.chain.getAnchor(B.id, "1"))?.count).toBe(1);
    });

    it("A grants B read on one data type, B reads, A revokes, B's next read is refused (FM-20, step 4, E2/E8)", async () => {
      const operatorA = newDid(); // a SIMULATED human operator of A
      const value = "SIMULATED-water-reading-fm20";
      A.putData("water-readings", { simulated: true, value });
      expect(await federatedRead(B, A, "water-readings")).toMatchObject({ status: "refused", reason: "no-consent" });
      // E8: B can't grant itself consent on A (revert).
      await expect(B.chain.grantConsent(B.owner, { from: A.id, to: B.id, dataType: "water-readings" }))
        .rejects.toMatchObject({ code: "NotOwner" });

      expect((await A.grantConsent(operatorA, B.id, "water-readings")).status).toBe("done");
      expect(await B.chain.hasConsent(A.id, B.id, "water-readings")).toBe(true);
      const read = await federatedRead(B, A, "water-readings");
      expect(read.status).toBe("read");
      if (read.status === "read") expect(read.records).toContainEqual({ simulated: true, value, data_label: DATA_LABEL });
      expect(await federatedRead(B, A, "work-orders")).toMatchObject({ status: "refused", reason: "no-consent" });

      expect((await A.revokeConsent(operatorA, B.id, "water-readings")).status).toBe("done");
      expect(await B.chain.hasConsent(A.id, B.id, "water-readings")).toBe(false);
      expect(await federatedRead(B, A, "water-readings")).toMatchObject({ status: "refused", reason: "no-consent" });

      const consents = (await A.chain.events()).filter((e) => e.name === "ConsentGranted" || e.name === "ConsentRevoked");
      expect(consents.map((e) => [e.name, e.args.from, e.args.to])).toEqual([
        ["ConsentGranted", A.id, B.id], ["ConsentRevoked", A.id, B.id],
      ]);
      expect(JSON.stringify(await A.chain.events())).not.toContain(value);
      const onA = A.traces.rows().filter((r) => /consent-|federated-read/.test(r.action)).map((r) => r.action);
      expect(onA).toEqual([
        "refuse.federated-read", "consent-grant", "serve.federated-read", "refuse.federated-read", "consent-revoke",
        "refuse.federated-read",
      ]);
      const onB = B.traces.rows().filter((r) => /federated-read/.test(r.action)).map((r) => r.action);
      expect(onB).toEqual([
        "request.federated-read", "refuse.federated-read", "request.federated-read", "federated-read",
        "request.federated-read", "refuse.federated-read", "request.federated-read", "refuse.federated-read",
      ]);
      console.log(`[FM-20 ${label}] consent events: ${consents.map((e) => `${e.name}@${e.block}`).join(" ")}`);
    }, 120_000);

    it("deleting A's directory doesn't affect B", async () => {
      const bFiles = ["instance.json", "manifest.json", "traces.jsonl"].map((f) => readFileSync(join(B.dir, f), "utf8"));
      rmSync(A.dir, { recursive: true, force: true });
      expect(readdirSync(root)).toEqual([B.id]);
      expect(["instance.json", "manifest.json", "traces.jsonl"].map((f) => readFileSync(join(B.dir, f), "utf8")))
        .toEqual(bFiles);
      expect(await B.verifyOnChain()).toBe(true);
      const before = B.readStoredTraces().length;
      B.record(sampleDraft(before, { actor_did: B.agentDid }));
      expect(B.readStoredTraces()).toHaveLength(before + 1);
      expect(B.traces.verifyChain()).toBe(true);
      // Batch "1" held B's first trace; batch "2" holds everything since (the FM-20 rows included).
      expect(await B.anchor("2")).toMatchObject({ count: B.traces.rows().length - 1, anchored: true });
    });

    // After A's directory is gone: A's chain record and in-memory manifest are what stays on v1.0.
    it("B moves its manifest to v1.1 with a human approval, A stays on v1.0 (FM-19, step 3)", async () => {
      const v10 = B.manifestHash;
      const draft = B.draftManifestUpgrade({
        version: "1.1.0",
        changes: { policy: { ...B.signedManifest.manifest.policy, allowed_actions: ["log-reading", "change-manifest"] } },
      });
      const next = B.signManifestDraft(draft);
      const human = simulatedHuman(newDid());
      const r = await B.upgradeManifest(B.agentDid, next, (p) => human.approve(p));
      expect(r.status).toBe("done");
      expect(B.signedManifest).toEqual(next);
      expect(await B.verifyOnChain()).toBe(true);
      const recB = await B.chain.getInstance(B.id);
      const recA = await A.chain.getInstance(A.id);
      expect(recB?.manifests.map((m) => [m.hash, m.version])).toEqual([[v10, "1.0.0"], [sha256(canonicalJson(draft)), "1.1.0"]]);
      expect(recA?.manifests.map((m) => [m.hash, m.version])).toEqual([[A.manifestHash, "1.0.0"]]);
      expect(B.readStoredManifestHistory()).toEqual(B.manifestHistory);
      expect(B.manifestHistory.map((s) => s.manifest.previous_manifest_hash)).toEqual([null, v10]);
      // Human check: both instances' on-chain manifest histories (public hashes and versions only).
      for (const [n, rec] of [["A", recA], ["B", recB]] as const) {
        console.log(`[FM-19 ${label}] instance ${n} manifestCount=${rec?.manifests.length} `
          + rec?.manifests.map((m) => `v${m.version}=${m.hash}`).join(" "));
      }
    }, 120_000);

    // FM-21 (step 5): A's directory is gone already; B is exported, its directory wiped, and restored under a second
    // operator in another root. The bundle (SIMULATED test keys) stays in memory.
    it("export B, wipe, restore under operator 2, verify history, anchor (FM-21, step 5, E1/E5/E7)", async () => {
      const bundle = await B.exportBundle(newDid());
      const check = verifyBundleOffline(bundle);
      expect(check).toMatchObject({ ok: true, verified: bundle.body.traces.length });
      // A real chain gives each receipt's L2 block hash; LocalAdapter's in-memory chain (id 0) has none.
      for (const a of bundle.body.anchors) expect(a.l2_block_hash === null).toBe(B.chain.chainId === 0);
      // FM-30 (E5): on a real chain every receipt carries the anchor tx inclusion proof; a tampered one names the batch.
      for (const a of bundle.body.anchors) expect(a.inclusion === null).toBe(B.chain.chainId === 0);
      if (B.chain.chainId !== 0) {
        const bad = structuredClone(bundle);
        const r = bad.body.anchors[0]!;
        r.inclusion!.receipt = `0x${r.inclusion!.receipt.slice(2, -2)}${r.inclusion!.receipt.endsWith("00") ? "01" : "00"}`;
        const c = verifyBundleOffline(bad);
        expect(c.ok).toBe(false);
        expect(c.problems.some((p) => p.startsWith(`anchor ${r.batch_id}: receipt proof does not lead`))).toBe(true);
        expect(c.verified).toBeLessThan(bundle.body.traces.length);
      }
      const old = { anchor: B.anchorKey, owner: B.owner, id: B.id, dir: B.dir };
      rmSync(B.dir, { recursive: true, force: true });
      const root2 = mkdtempSync(join(THEOS, ".work-instances-"));
      try {
        const owner2 = newChainKey();
        const B2 = await Instance.restore({ bundle, root: root2, newOwner: owner2, by: newDid(), connect: h.connect });
        expect(B2.id).toBe(old.id);
        expect(await B2.chain.getInstance(old.id)).toMatchObject({ owner: owner2.address, anchorKey: B2.anchorKey, pendingOwner: null });
        expect(await B2.verifyOnChain()).toBe(true);
        for (const t of bundle.body.traces) expect(await B2.verifyTraceOnChain(B2.traces.get(t.trace_id)!)).toBe(true);
        B2.record(sampleDraft(1, { actor_did: B2.agentDid }));
        expect(await B2.anchor()).toMatchObject({ anchored: true });
        expect(await B2.chain.isKeyRevoked(old.id, old.anchor)).toBe(true);
        await expect(B.chain.anchorBatch(old.anchor, { instanceId: old.id, batchId: "b999999", root: B2.manifestHash, count: 1 }))
          .rejects.toMatchObject({ name: "ChainError" });
        console.log(`[FM-21 ${label}] restored ${old.id} owner=${owner2.address} anchors=`
          + bundle.body.anchors.map((a) => `${a.batch_id}@${a.l2_block}`).join(" "));
      } finally {
        rmSync(root2, { recursive: true, force: true });
      }
    }, 120_000);

    it("delete on revoke: C grants D, D reads, C revokes, D deletes and anchors it, C verifies (FM-43, E2)", async () => {
      const human = simulatedHuman(newDid()); // a SIMULATED human who approves the manifest upgrades
      const operatorC = newDid(); // a SIMULATED human operator of C
      const type = "water-readings";
      const value = "SIMULATED-water-reading-fm43";
      const C = await Instance.create({ root, connect: h.connect, name: "Instance C", agentRole: "steward-agent", dataTypes: [type] });
      const D = await Instance.create({ root, connect: h.connect, name: "Instance D", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
      const plan: [Instance, ManifestFederation][] = [
        [C, { on_revoke: [{ data_type: type, rule: "delete-received", delete_within_anchors: 2 }], honours_on_revoke: [] }],
        [D, { on_revoke: [], honours_on_revoke: ["delete-received"] }],
      ];
      for (const [i, federation] of plan) {
        const next = i.signManifestDraft(i.draftManifestUpgrade({ version: "1.1.0", changes: { federation } }));
        expect((await i.upgradeManifest(i.agentDid, next, (p) => human.approve(p))).status).toBe("done");
        expect(await i.verifyOnChain()).toBe(true);
      }
      C.putData(type, { simulated: true, value });
      expect(await C.grantConsent(operatorC, D.id, type)).toMatchObject({ status: "refused", reason: "peer-manifest-not-verified" });
      expect((await C.grantConsent(operatorC, D.id, type, { peerManifest: D.signedManifest })).status).toBe("done");
      expect((await federatedRead(D, C, type)).status).toBe("read");
      expect(D.readReceivedData(C.id, type)).toHaveLength(1);
      expect((await C.revokeConsent(operatorC, D.id, type)).status).toBe("done");

      const del = await D.deleteOnRevoke();
      expect(del.map((d) => d.status)).toEqual(["deleted"]);
      expect(D.readReceivedData(C.id, type)).toEqual([]);
      expect((await D.anchor())?.anchored).toBe(true);
      const proof = D.federatedDeletionProof(C.id, type);
      expect(proof).not.toBeNull();
      expect(JSON.stringify(proof)).not.toContain(value);
      expect((await C.verifyFederatedDelete(proof!)).status).toBe("verified");
      expect(await C.checkFederatedDeletes()).toEqual([]);
      expect(C.traces.rows().at(-1)?.action).toBe("verify.federated-delete");
      expect(JSON.stringify(await C.chain.events())).not.toContain(value);
      console.log(`[FM-43 ${label}] revoke block ${del[0]!.status === "deleted" ? del[0]!.deletion.revoke_block : "-"}, `
        + `deletion ${proof!.trace.firmamint_attestation_id}: verified on C`);
    }, 120_000);

    it("bad options are refused", async () => {
      await expect(Instance.create({ root, connect: h.connect, name: " ", agentRole: "a", dataTypes: ["x"] }))
        .rejects.toThrow(/name/);
      await expect(Instance.create({ root, connect: h.connect, name: "C", agentRole: "Bad Role", dataTypes: ["x"] }))
        .rejects.toThrow(/agentRole/);
      await expect(Instance.create({ root, connect: h.connect, name: "C", agentRole: "a", dataTypes: ["x", "x"] }))
        .rejects.toThrow(/dataTypes/);
    });
  });
}
