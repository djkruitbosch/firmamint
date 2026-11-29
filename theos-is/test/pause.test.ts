// FM-33: AuditAnchor's contract pause (kill switch level 2) through the ChainAdapter seam, on LocalAdapter, and the
// anchoring loop's answer to it (the batch stays queued, a later flush sends it). SIMULATED / PROTOTYPE, no network;
// work directories under theos-is/.work-test-pause/ (git-ignored), never /tmp. The EvmAdapter side runs on Anvil in
// test/evm.test.ts (the milestone with the deployer as owner).

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChainError, Instance, LOCAL_ANCHOR_OWNER, LocalAdapter, hashCanonical } from "../src/index.js";

const THEOS = join(import.meta.dirname, "..", ".work-test-pause");

const code = (p: Promise<unknown>) => p.then(() => "ok", (e: unknown) => (e instanceof ChainError ? e.code ?? "ChainError" : "error"));

describe("contract pause, kill switch level 2 (FM-33)", () => {
  beforeAll(() => mkdirSync(THEOS, { recursive: true }));
  afterAll(() => rmSync(THEOS, { recursive: true, force: true }));

  it("LocalAdapter: only the anchor owner pauses and unpauses, with the contract's refusals and events", async () => {
    const chain = new LocalAdapter();
    expect(await chain.anchorOwner()).toBe(LOCAL_ANCHOR_OWNER);
    expect(await chain.anchoringPaused()).toBe(false);
    expect(await code(chain.pauseAnchoring("someone-else"))).toBe("NotOwner");
    expect(await code(chain.unpauseAnchoring(LOCAL_ANCHOR_OWNER))).toBe("NotPaused");
    await chain.pauseAnchoring(LOCAL_ANCHOR_OWNER);
    expect(await chain.anchoringPaused()).toBe(true);
    expect(await code(chain.pauseAnchoring(LOCAL_ANCHOR_OWNER))).toBe("IsPaused");
    expect(await code(chain.unpauseAnchoring("someone-else"))).toBe("NotOwner");
    // The pause is checked first, as in AuditAnchor.anchorBatch: even an unknown instance gets IsPaused.
    expect(await code(chain.anchorBatch("k", { instanceId: "nope", batchId: "b1", root: `0x${"11".repeat(32)}`, count: 1 }))).toBe("IsPaused");
    await chain.unpauseAnchoring(LOCAL_ANCHOR_OWNER);
    expect(await chain.anchoringPaused()).toBe(false);
    expect((await chain.events()).map((e) => [e.name, e.args.by])).toEqual([["Paused", LOCAL_ANCHOR_OWNER], ["Unpaused", LOCAL_ANCHOR_OWNER]]);
    expect(await new LocalAdapter({ anchorOwner: "other-owner" }).anchorOwner()).toBe("other-owner");
  });

  it("the anchoring loop keeps a paused batch queued (no refusal thrown, no lastError) and sends it after the unpause", async () => {
    const chain = new LocalAdapter();
    const root = mkdtempSync(join(THEOS, ".work-pause-"));
    const A = await Instance.create({
      root, connect: async () => chain, name: "Pause Instance A", agentRole: "steward-agent", dataTypes: ["water-readings"],
      anchorEvery: 2,
    });
    const rec = (n: number) => A.record({
      actor_did: A.agentDid, actor_kind: "agent", action: "log-reading",
      subject_hash: hashCanonical({ simulated: true, pause_reading: n }),
      policy: { gate: "allow", rule: "allowed" }, approval: { required: false, approver_did: null, approval_hash: null },
    });
    await chain.pauseAnchoring(LOCAL_ANCHOR_OWNER);
    // The automatic trigger seals and flushes in the background; the pause leaves both batches queued.
    for (let i = 0; i < 4; i++) rec(i);
    await A.anchoring.idle();
    expect(A.anchoring.lastError).toBeNull();
    expect(A.anchoring.anchored()).toEqual([]);
    const queued = A.anchoring.queued().map((b) => b.batch_id);
    expect(queued).toEqual(["b000001", "b000002"]);
    expect(await A.anchoring.flush()).toEqual({ anchored: [], queued, outage: null, paused: true });
    const byHand = await A.anchor();
    expect(byHand).toBeNull(); // nothing new to seal; the flush is still paused
    await chain.unpauseAnchoring(LOCAL_ANCHOR_OWNER);
    expect(await A.anchoring.flush()).toEqual({ anchored: queued, queued: [], outage: null, paused: false });
    for (const t of A.traces.rows()) expect(await A.verifyTraceOnChain(t)).toBe(true);
    rmSync(root, { recursive: true, force: true });
  });
});
