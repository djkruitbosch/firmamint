// FM-31 part 4: E5 publication in the export and the milestone. The real lookup and proof run on the local OP devnet
// (devnet/milestone.sh, the `devnet` CI job, a gate); here, on LocalAdapter (no L1, no network), the failure paths:
// a lookup that fails, a bundle that claims publication it can't prove, and the milestone keeping E5 publication out
// of the E10 outcome. SIMULATED / PROTOTYPE: made-up instances and data; work directories under theos-is/.work-e5p-*.

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BundleError, Instance, L1_PUBLICATION_NOTE, L1_REFERENCE_NOTE, LocalAdapter, headline, newChainKey, newDid, runMilestone,
  summaryLines, verifyBundleOffline, type ExportBundle,
} from "../src/index.js";
import { l1InclusionProvider } from "../src/adapter/l1-inclusion.js";
import type { L1InclusionProof } from "../src/l1-proof.js";
import { sampleDraft } from "./fixtures.js";

const THEOS = join(import.meta.dirname, "..");

/** A made-up l1_inclusion: the right shape for the milestone's tamper step, but it proves nothing. */
const fakeProof = () => ({
  l1: { block: 11, hash: `0x${"11".repeat(32)}`, tx: `0x${"22".repeat(32)}` },
  payloads: [{ kind: "calldata", data: `0x00${"ab".repeat(40)}`, l1_block: 11, tx: `0x${"22".repeat(32)}` }],
}) as unknown as L1InclusionProof;

describe("E5 publication: export with l1_inclusion (FM-31 part 4)", () => {
  let root: string;
  let root2: string;
  let B: Instance;
  let plain: ExportBundle;
  const operatorB = newDid(); // SIMULATED human operator
  const chain = new LocalAdapter();

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-e5p-"));
    root2 = mkdtempSync(join(THEOS, ".work-e5p2-"));
    B = await Instance.create({ root, connect: async () => chain, name: "Instance B (E5p)", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
    for (let i = 0; i < 3; i++) B.record(sampleDraft(i));
    await B.anchor();
    plain = await B.exportBundle(operatorB);
  });

  afterAll(() => {
    for (const d of [root, root2]) if (d) rmSync(d, { recursive: true, force: true });
  });

  it("without a lookup the bundle stays ordering only (v0 unchanged) and verifies", () => {
    expect(plain.body.l1_note).toBe(L1_REFERENCE_NOTE);
    expect(plain.body.anchors.every((a) => a.l1_inclusion === undefined)).toBe(true);
    expect(verifyBundleOffline(plain).ok).toBe(true);
  });

  it("a lookup that fails makes the export throw, naming the batch", async () => {
    await expect(B.exportBundle(operatorB, { l1Inclusion: async () => { throw new Error("L2 block 7 not safe after 300 s"); } }))
      .rejects.toThrow(/^export: batch b\d{6}: no L1 inclusion proof \(L2 block 7 not safe after 300 s\)$/);
  });

  it("a bundle that claims publication it can't prove is refused, and so is its restore", async () => {
    const bad = await B.exportBundle(operatorB, { l1Inclusion: async () => fakeProof() });
    expect(bad.body.l1_note).toBe(L1_PUBLICATION_NOTE);
    expect(bad.body.anchors.every((a) => a.l1_inclusion)).toBe(true);
    const c = verifyBundleOffline(bad);
    expect(c.ok).toBe(false);
    expect(c.published).toEqual([]);
    // LocalAdapter has no anchor tx inclusion proof (FM-30) to tie an l1_inclusion to.
    expect(c.problems.join("\n")).toMatch(/^anchor b\d{6}: l1_inclusion without the anchor tx inclusion proof/m);
    await expect(Instance.restore({ bundle: bad, root: root2, newOwner: newChainKey(), by: newDid(), connect: async () => chain }))
      .rejects.toBeInstanceOf(BundleError);
  });

  it("the publication note needs an l1_inclusion on every anchor", () => {
    const x = structuredClone(plain);
    x.body.l1_note = L1_PUBLICATION_NOTE;
    const c = verifyBundleOffline(x);
    expect(c.ok).toBe(false);
    expect(c.problems).toContain(`anchor ${x.body.anchors[0]!.batch_id}: l1_note says publication proven, but it has no l1_inclusion`);
    const y = structuredClone(plain) as unknown as { body: { l1_note: string } };
    y.body.l1_note = "publication proven";
    expect(verifyBundleOffline(y as unknown as ExportBundle).problems.join("\n")).toMatch(/l1_note: missing or not/);
  });

  it("the provider refuses a receipt with neither a tx hash nor an inclusion proof, before any read", async () => {
    const no = async () => { throw new Error("no read expected"); };
    const get = l1InclusionProvider({ l1: no, l2: no, opNode: no, beacon: null });
    await expect(get({ batch_id: "b000001", l2_block: 5, tx: "already-on-chain", inclusion: null }))
      .rejects.toThrow(/batch b000001: no anchor tx hash and no inclusion proof/);
  });
});

describe("E5 publication in the milestone (FM-31 part 4)", () => {
  let root: string;
  beforeAll(() => { root = mkdtempSync(join(THEOS, ".work-e5p-ms-")); });
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const local = (l1Inclusion?: Parameters<typeof runMilestone>[0]["l1Inclusion"]) => {
    const chain = new LocalAdapter();
    return runMilestone({ root, adapter: "local", connect: async () => chain, l1Inclusion });
  };

  it("not measured without a lookup; a failed lookup fails E5 publication but not the steps or the E10 outcome", async () => {
    const off = await local();
    expect(off.e5_publication).toBeNull();
    expect(summaryLines(off).some((l) => l.includes("E5 publication"))).toBe(false);
    expect(headline(off)).not.toMatch(/E5 publication/);

    const down = await local(async () => { throw new Error("op-node down"); });
    expect(down.passed).toBe(true);
    expect(down.e5_publication).toMatchObject({ status: "failed", batches: [] });
    expect(down.e5_publication!.checks[0]).toMatchObject({ ok: false, criteria: ["E5"] });
    expect(down.e5_publication!.checks[0]!.detail).toMatch(/no L1 inclusion proof \(op-node down\)/);
    expect(down.steps.map((s) => s.status)).toEqual(off.steps.map((s) => s.status));
    expect(Object.keys(down.outcome)).toEqual(Object.keys(off.outcome)); // E5 publication is not in the E10 outcome
    // The fallback export traces one more export row (the run already fails on E5 publication then).
    expect(down.outcome.actions.b.filter((a) => a === "export.instance").length)
      .toBe(off.outcome.actions.b.filter((a) => a === "export.instance").length + 1);
    expect(summaryLines(down)).toContain("  E5 publication (L1 batch inclusion): failed, 0 batches proven published on L1");
    expect(headline(down)).toMatch(/, E5 publication failed$/);
  }, 60_000);

  it("an unprovable l1_inclusion fails E5 publication; step 5 restores from the ordering-only export", async () => {
    const r = await local(async () => fakeProof());
    expect(r.e5_publication!.status).toBe("failed");
    const ok = Object.fromEntries(r.e5_publication!.checks.map((c) => [c.name, c.ok]));
    expect(ok).toEqual({
      "B's export carries l1_inclusion for every anchored batch": true,
      "offline: every batch is proven published on L1 from the bundle alone": false,
      "a tampered batcher payload is refused, naming the batch": true,
    });
    expect(r.steps.find((s) => s.step === 5)!.status).toBe("passed");
    // FM-31 part 6: only proofs of the bundle step 5 went on with are kept (here none: it is ordering-only).
    expect(r.e5_publication!.proofs).toEqual([]);
  }, 60_000);
});
