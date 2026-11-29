// FM-21 (docs/plan.md milestone step 5, exit criteria E1, E5, E7): export instance B as one signed bundle, wipe both
// instances' directories and keys, restore B under a second operator, verify its history, and anchor a new batch.
// SIMULATED / PROTOTYPE: made-up instances, humans and records; LocalAdapter (no network); work directories under
// theos-is/.work-exp-* (git-ignored), never /tmp. The bundle (SIMULATED test keys) is never written outside them.
// The same export / restore on Anvil is in test/instance-suite.ts.

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BundleError, DATA_LABEL, EXPORT_SCHEMA_ID, L1_REFERENCE_NOTE, Instance, LocalAdapter, bundleFileName, newChainKey, newDid,
  serializeBundle, simulatedHuman, verifyBundleOffline, type ExportBundle,
} from "../src/index.js";
import { sampleDraft } from "./fixtures.js";

const THEOS = join(import.meta.dirname, "..");

describe("export B, wipe, restore under operator 2, verify history, anchor (FM-21)", () => {
  let root: string;
  let root2: string;
  let chain: LocalAdapter;
  let A: Instance;
  let B: Instance;
  let bundle: ExportBundle;
  let oldAnchor: string;
  let oldOwner: string;
  const operatorB = newDid(); // SIMULATED human operator 1 of B
  const operator2 = newDid(); // SIMULATED human operator 2
  const owner2 = newChainKey();
  const connect = async () => chain;

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-exp-"));
    root2 = mkdtempSync(join(THEOS, ".work-exp2-"));
    chain = new LocalAdapter();
    A = await Instance.create({ root, connect, name: "Instance A", agentRole: "steward-agent", dataTypes: ["water-readings"] });
    B = await Instance.create({ root, connect, name: "Instance B", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
    B.putData("harvest-logs", { simulated: true, crate: "SIMULATED-crate-1" });
    for (let i = 0; i < 3; i++) B.record(sampleDraft(i));
    await B.anchor();
    for (let i = 3; i < 5; i++) B.record(sampleDraft(i));
    // B on manifest v1.1 too, so the bundle carries a manifest history (FM-19).
    const next = B.signManifestDraft(B.draftManifestUpgrade({ version: "1.1.0", changes: { data_types: ["harvest-logs", "seed-stock"] } }));
    const r = await B.upgradeManifest(operatorB, next, (p) => simulatedHuman(newDid()).approve(p));
    expect(r.status).toBe("done");
    oldAnchor = B.anchorKey;
    oldOwner = B.owner;
    bundle = await B.exportBundle(operatorB);
  });

  afterAll(() => {
    for (const d of [root, root2]) if (d) rmSync(d, { recursive: true, force: true });
  });

  it("the bundle is firmamint.export/v0, signed with B's manifest key, every trace anchored", () => {
    expect(bundle.body.schema).toBe(EXPORT_SCHEMA_ID);
    expect(bundle.body.data_label).toBe(DATA_LABEL);
    expect(bundle.body.instance_id).toBe(B.id);
    expect(bundle.signature.public_key).toBe(B.manifestPublicKey);
    expect(bundle.body.manifests.map((m) => m.manifest.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(bundle.body.traces.length).toBe(B.traces.size);
    expect(bundle.body.traces.at(-1)!.action).toBe("export.instance");
    expect(bundle.body.attestations.length).toBe(bundle.body.traces.length);
    expect(bundle.body.anchors.map((a) => a.batch_id)).toEqual(["b000001", "b000002"]);
    expect(bundle.body.keys.data_label).toBe(DATA_LABEL);
    expect(bundle.body.data["harvest-logs"]).toEqual([{ simulated: true, crate: "SIMULATED-crate-1", data_label: DATA_LABEL }]);
  });

  it("offline: every exported trace verifies from the bundle alone (proof -> receipt -> block), no chain call", () => {
    const c = verifyBundleOffline(bundle);
    expect(c).toMatchObject({ ok: true, problems: [], traceIds: [] });
    expect(c.verified).toBe(bundle.body.traces.length);
    // LocalAdapter's in-memory chain: block numbers, no block hash, no L1.
    for (const a of bundle.body.anchors) expect(a).toMatchObject({ l2_block_hash: null, l1: null, inclusion: null });
  });

  it("offline: an OP Stack bundle without L1 references is refused (E5)", () => {
    const op = structuredClone(bundle);
    op.body.chain_id = 11155420;
    op.body.info.chain_id = 11155420;
    const c = verifyBundleOffline(op);
    expect(c.ok).toBe(false);
    expect(c.problems).toContain("anchor b000001: no L2 block hash / L1 reference");
    expect(c.problems).toContain("anchor b000001: no anchor tx inclusion proof"); // FM-30
  });

  it("offline: an l1_inclusion (FM-31) that cannot be tied to the anchor tx refuses that batch, naming it", () => {
    expect(verifyBundleOffline(bundle).published).toEqual([]);
    const x = structuredClone(bundle);
    x.body.anchors[0]!.l1_inclusion = {} as never;
    const c = verifyBundleOffline(x);
    expect(c.ok).toBe(false);
    expect(c.problems).toContain("anchor b000001: l1_inclusion without the anchor tx inclusion proof (FM-30) to tie it to");
    expect(c.problems.some((p) => /batch b000001 has no valid anchor tx inclusion proof/.test(p))).toBe(true);
    expect(c.published).toEqual([]);
  });

  it("the bundle says what l1 proves (ordering) and what it does not (publication), FM-24 / FM-31", () => {
    expect(bundle.body.l1_note).toBe(L1_REFERENCE_NOTE);
    expect(L1_REFERENCE_NOTE).toMatch(/proves the L2 block was built after this L1 block \(ordering\)/);
    expect(L1_REFERENCE_NOTE).toMatch(/does not prove the batch was posted to L1 \(publication\)\. Batch inclusion: FM-31, parked\./);
    const bad = structuredClone(bundle) as unknown as { body: Record<string, unknown> };
    delete bad.body.l1_note;
    expect(verifyBundleOffline(bad as unknown as typeof bundle).problems.join("\n")).toMatch(/l1_note: missing/);
  });

  it("only a human exports; an agent is refused", async () => {
    await expect(A.exportBundle(A.agentDid)).rejects.toThrow(/only a human/);
  });

  it("a tampered bundle (one changed trace) is refused, naming the trace", async () => {
    const bad = structuredClone(bundle);
    const t = bad.body.traces[2]!;
    t.action = "log-tampered";
    const c = verifyBundleOffline(bad);
    expect(c.ok).toBe(false);
    expect(c.traceIds[0]).toBe(t.trace_id);
    expect(c.problems.join("\n")).toContain(`trace ${t.trace_id}: Merkle proof does not lead`);
    await expect(Instance.restore({ bundle: bad, root: root2, newOwner: owner2, by: operator2, connect }))
      .rejects.toSatisfy((e: unknown) => e instanceof BundleError && e.traceIds.includes(t.trace_id)
        && e.message.includes(t.trace_id));
    // A forged signature alone is refused too; nothing was written and nothing changed on-chain.
    const forged = structuredClone(bundle);
    forged.signature.signature = `0x${"00".repeat(64)}`;
    expect(verifyBundleOffline(forged).problems).toContain("bundle signature does not verify with the instance's manifest key");
    expect(existsSync(join(root2, B.id))).toBe(false);
    expect((await chain.getInstance(B.id))!.owner).toBe(oldOwner);
  });

  it("restore after both directories and A's / B's in-memory keys are gone: runs under operator 2", async () => {
    // The bundle file lives only in the git-ignored work directory, read back from disk as a new operator would.
    const file = join(root, bundleFileName(B.id));
    writeFileSync(file, serializeBundle(bundle), { mode: 0o600 });
    const fromDisk = JSON.parse(readFileSync(file, "utf8")) as ExportBundle;
    const ids = { a: A.id, b: B.id };
    rmSync(root, { recursive: true, force: true });
    expect(existsSync(join(root, ids.a))).toBe(false);
    A = undefined as unknown as Instance;
    B = undefined as unknown as Instance;

    const B2 = await Instance.restore({ bundle: fromDisk, root: root2, newOwner: owner2, by: operator2, connect });
    expect(B2.id).toBe(ids.b);
    expect(B2.dir).toBe(join(root2, ids.b));
    const rec = (await chain.getInstance(ids.b))!;
    expect(rec).toMatchObject({ owner: owner2.address, pendingOwner: null, anchorKey: B2.anchorKey, manifestVersion: "1.1.0" });
    expect(B2.owner).toBe(owner2.address);
    expect(B2.anchorKey).not.toBe(oldAnchor);
    // History: the manifests and every exported trace, each verifying on-chain, plus the restore row.
    expect(B2.manifestHistory.map((m) => m.manifest.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(await B2.verifyOnChain()).toBe(true);
    expect(B2.traces.verifyChain()).toBe(true);
    for (const t of fromDisk.body.traces) expect(await B2.verifyTraceOnChain(B2.traces.get(t.trace_id)!)).toBe(true);
    expect(B2.traces.rows().at(-1)).toMatchObject({ action: "restore.instance", actor_did: operator2, actor_kind: "human" });
    expect(B2.readStoredTraces().length).toBe(B2.traces.size);
    expect(B2.readStoredData("harvest-logs")).toEqual(fromDisk.body.data["harvest-logs"]);
    // The transfer was FM-11's two steps, then the old anchor key revoked and a fresh one set.
    const ev = (await chain.events()).filter((e) => e.args.instanceId === ids.b).map((e) => e.name).slice(-4);
    expect(ev).toEqual(["InstanceOwnershipTransferStarted", "InstanceOwnershipTransferred", "KeyRevoked", "AnchorKeySet"]);
    // No secret in the restored directory.
    for (const f of ["instance.json", "manifest.json", "manifests.jsonl", "traces.jsonl", "anchors.jsonl"]) {
      const text = readFileSync(join(B2.dir, f), "utf8");
      for (const k of [fromDisk.body.keys.owner_private_key, fromDisk.body.keys.anchor_private_key, fromDisk.body.keys.manifest_private_key]) {
        expect(text).not.toContain(k.slice(2));
      }
    }

    // B anchors a new batch under the new operator; numbering continues.
    B2.record(sampleDraft(7));
    const nb = await B2.anchor();
    expect(nb).toMatchObject({ batchId: "b000003", anchored: true });
    for (const t of B2.traces.rows()) expect(await B2.verifyTraceOnChain(B2.traces.get(t.trace_id)!)).toBe(true);

    // E7: the old operator's anchor key can no longer anchor; the old owner key can't act on B either.
    await expect(chain.anchorBatch(oldAnchor, { instanceId: ids.b, batchId: "b999999", root: nb!.root, count: 1 }))
      .rejects.toMatchObject({ name: "ChainError" });
    expect(await chain.isKeyRevoked(ids.b, oldAnchor)).toBe(true);
    await expect(chain.setManifest(oldOwner, { instanceId: ids.b, manifestHash: nb!.root, version: "9.0.0" }))
      .rejects.toMatchObject({ code: "NotOwner" });

    // A second restore of the same bundle is refused (directory not clean; and on-chain the owner moved).
    await expect(Instance.restore({ bundle: fromDisk, root: root2, newOwner: newChainKey(), by: operator2, connect }))
      .rejects.toThrow(/not a clean, empty directory/);
  });
});
