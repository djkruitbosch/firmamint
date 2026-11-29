// FM-19 (docs/plan.md milestone step 3): instance B moves its manifest to v1.1, A stays on v1.0. The upgrade is a
// high-impact action: policy gate + human approval (FM-17), every step traced, then setManifest (hash + version).
// SIMULATED / PROTOTYPE: made-up instances, humans and policy; LocalAdapter (no network); work directories under
// theos-is/.work-upgrade-* (git-ignored), never /tmp. The on-chain history on Anvil is in test/instance-suite.ts.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DATA_LABEL, Instance, LocalAdapter, SimulatedAgent, canonicalJson, checkManifestUpgrade, compareSemver,
  generateManifestKey, manifestHash, newDid, sha256, signManifest, simulatedHuman, validateTrace,
  type ChainAdapter, type ScriptStep, type TraceEvent,
} from "../src/index.js";

const THEOS = join(import.meta.dirname, "..");

const reading = (n: number): ScriptStep => ({
  action: "log-reading",
  subject: { simulated: true, reading: n },
  effect: { kind: "put-data", dataType: "harvest-logs", record: { simulated: true, kg: 10 + n } },
});

const actions = (rows: readonly TraceEvent[]) => rows.map((r) => `${r.action} ${r.policy.gate}/${r.policy.rule}`);

describe("manifest upgrade v1.0 -> v1.1 (FM-19)", () => {
  let root: string;
  let chain: LocalAdapter;
  let A: Instance;
  let B: Instance;
  const human = simulatedHuman(newDid());

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-upgrade-"));
    chain = new LocalAdapter();
    const connect = async () => chain;
    A = await Instance.create({ root, connect, name: "Instance A", agentRole: "steward-agent", dataTypes: ["water-readings"] });
    B = await Instance.create({ root, connect, name: "Instance B", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  const v11 = (i: Instance, changes = {}) => i.signManifestDraft(i.draftManifestUpgrade({ version: "1.1.0", changes }));

  it("compareSemver orders x.y.z numerically", () => {
    expect(compareSemver("1.1.0", "1.0.0")).toBeGreaterThan(0);
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.10.0", "1.9.0")).toBeGreaterThan(0);
    expect(compareSemver("0.9.9", "1.0.0")).toBeLessThan(0);
  });

  it("refuses a v1.1 that doesn't link to v1.0, one signed with another key, and other bad upgrades (traced)", async () => {
    const before = B.traces.rows().length;
    const unlinked = B.signManifestDraft({ ...B.draftManifestUpgrade({ version: "1.1.0" }), previous_manifest_hash: sha256("SIMULATED other") });
    const noLink = B.signManifestDraft({ ...B.draftManifestUpgrade({ version: "1.1.0" }), previous_manifest_hash: null });
    const otherKey = signManifest(B.draftManifestUpgrade({ version: "1.1.0" }), generateManifestKey());
    const sameVersion = B.signManifestDraft(B.draftManifestUpgrade({ version: "1.0.0" }));
    const dropsType = B.signManifestDraft(B.draftManifestUpgrade({ version: "1.1.0", changes: { data_types: ["other-type"] } }));
    const aKey = A.signManifestDraft(A.draftManifestUpgrade({ version: "1.1.0" }));
    const tampered = v11(B);
    tampered.manifest.name = "Changed after signing (SIMULATED / PROTOTYPE)";

    const cases = [
      [unlinked, "manifest-not-linked"], [noLink, "manifest-not-linked"], [otherKey, "manifest-wrong-key"],
      [sameVersion, "manifest-version-not-higher"], [dropsType, "manifest-data-types-removed"],
      [aKey, "manifest-wrong-key"], [tampered, "manifest-wrong-key"],
    ] as const;
    for (const [next, reason] of cases) {
      const r = await B.upgradeManifest(B.agentDid, next, (p) => human.approve(p));
      expect(r).toMatchObject({ status: "refused", reason });
    }
    expect(() => B.signManifestDraft(A.draftManifestUpgrade({ version: "1.1.0" }))).toThrow(/not this instance/);
    expect(checkManifestUpgrade(B.signedManifest, v11(B), A.manifestPublicKey)).toBe("manifest-wrong-key");
    // Each refusal: propose row + refuse row; nothing on-chain, nothing on disk changed.
    expect(actions(B.traces.rows().slice(before))).toEqual(cases.flatMap(([, reason]) => [
      "propose.change-manifest allow/may-propose", `refuse.change-manifest deny/${reason}`,
    ]));
    expect((await chain.getInstance(B.id))?.manifests).toHaveLength(1);
    expect(B.readStoredManifestHistory()).toHaveLength(1);
    expect(B.signedManifest.manifest.version).toBe("1.0.0");
  });

  it("without a human approval (or with a self- or agent approval) the upgrade is refused and traced", async () => {
    const before = B.traces.rows().length;
    expect(await B.upgradeManifest(B.agentDid, v11(B))).toMatchObject({ status: "refused", reason: "no-human-approval" });
    const self = simulatedHuman(B.agentDid);
    expect(await B.upgradeManifest(B.agentDid, v11(B), (p) => self.approve(p)))
      .toMatchObject({ status: "refused", reason: "self-approval" });
    const operator = simulatedHuman(newDid());
    expect(await B.upgradeManifest(operator.did, v11(B), (p) => operator.approve(p)))
      .toMatchObject({ status: "refused", reason: "self-approval" });
    expect(await B.upgradeManifest(operator.did, v11(B), (p) => simulatedHuman(B.agentDid).approve(p)))
      .toMatchObject({ status: "refused", reason: "approver-not-human" });
    const wrong = B.proposeManifestUpgrade(B.agentDid, v11(B));
    expect(wrong.status).toBe("proposed");
    if (wrong.status !== "proposed") return;
    const otherProposal = { ...wrong.proposal, proposal_hash: sha256("SIMULATED other proposal") };
    expect(await B.executeManifestUpgrade(wrong.proposal, human.approve(otherProposal)))
      .toMatchObject({ status: "refused", reason: "approval-mismatch" });

    const rows = B.traces.rows().slice(before);
    expect(rows.filter((r) => r.action === "refuse.change-manifest").map((r) => r.policy.rule))
      .toEqual(["no-human-approval", "self-approval", "self-approval", "approver-not-human", "approval-mismatch"]);
    expect(rows.some((r) => r.action === "change-manifest" || r.action === "approve.change-manifest")).toBe(false);
    expect((await chain.getInstance(B.id))?.manifests).toHaveLength(1);
    expect(B.signedManifest.manifest.version).toBe("1.0.0");
  });

  it("is refused while the instance is halted, and when the current manifest doesn't allow it", async () => {
    const operator = newDid();
    B.halt(operator);
    expect(await B.upgradeManifest(B.agentDid, v11(B), (p) => human.approve(p))).toMatchObject({ status: "halted" });
    B.resume(operator);
    const C = await Instance.create({
      root, connect: async () => chain, name: "Instance C", agentRole: "ledger-agent", dataTypes: ["harvest-logs"],
      allowedActions: ["log-reading"], humanApprovalRequiredFor: [],
    });
    expect(await C.upgradeManifest(C.agentDid, v11(C), (p) => human.approve(p)))
      .toMatchObject({ status: "denied", proposal: { policy: { gate: "deny", rule: "action-not-allowed" } } });
    // A manifest that allows it without listing an approval still needs one (hard floor).
    const D = await Instance.create({
      root, connect: async () => chain, name: "Instance D", agentRole: "ledger-agent", dataTypes: ["harvest-logs"],
      allowedActions: ["log-reading", "change-manifest"], humanApprovalRequiredFor: [],
    });
    expect(await D.upgradeManifest(D.agentDid, v11(D))).toMatchObject({ status: "refused", reason: "no-human-approval" });
    const ok = await D.upgradeManifest(D.agentDid, v11(D), (p) => human.approve(p));
    expect(ok).toMatchObject({ status: "done", proposal: { policy: { rule: "change-manifest-needs-human-approval" } } });
  });

  it("a chain error leaves the current manifest in place", async () => {
    let down = false;
    const E = await Instance.create({
      root, name: "Instance E", agentRole: "ledger-agent", dataTypes: ["harvest-logs"],
      connect: async () => new Proxy(chain, {
        get(t, k) {
          if (k === "setManifest" && down) return async () => { throw new Error("SIMULATED RPC down"); };
          const v = Reflect.get(t, k, t) as unknown;
          return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
        },
      }) as ChainAdapter,
    });
    down = true;
    await expect(E.upgradeManifest(E.agentDid, v11(E), (p) => human.approve(p))).rejects.toThrow(/RPC down/);
    expect(E.signedManifest.manifest.version).toBe("1.0.0");
    expect(E.readStoredManifest().manifest.version).toBe("1.0.0");
    expect(E.readStoredManifestHistory()).toHaveLength(1);
    expect(E.traces.rows().some((r) => r.action === "change-manifest")).toBe(false);
  });

  it("B moves to v1.1 (one policy rule changed): on-chain 2 manifests in order, A stays at 1; the agent runs under v1.1", async () => {
    const agentB = new SimulatedAgent(B, [reading(1), reading(2)]);
    expect(agentB.step()).toMatchObject({ status: "done" }); // v1.0 allows log-reading

    const before = B.traces.rows().length;
    const v10 = B.manifestHash;
    const policy = { ...B.signedManifest.manifest.policy, allowed_actions: ["share-data", "change-manifest"] };
    const draft = B.draftManifestUpgrade({ version: "1.1.0", changes: { policy } });
    const next = B.signManifestDraft(draft);
    const r = await B.upgradeManifest(B.agentDid, next, (p) => human.approve(p));
    expect(r.status).toBe("done");

    // Hash = sha256 of the canonical JSON; links back to v1.0; signed with B's manifest key.
    expect(manifestHash(draft)).toBe(sha256(canonicalJson(draft)));
    expect(next.manifest.previous_manifest_hash).toBe(v10);
    expect(checkManifestUpgrade(B.manifestHistory[0]!, next, B.manifestPublicKey)).toBeNull();

    const recB = await chain.getInstance(B.id);
    const recA = await chain.getInstance(A.id);
    expect(recB?.manifests.map((m) => [m.hash, m.version])).toEqual([[v10, "1.0.0"], [manifestHash(draft), "1.1.0"]]);
    expect(recA?.manifests.map((m) => [m.hash, m.version])).toEqual([[A.manifestHash, "1.0.0"]]);
    expect(recB!.manifests[0]!.block).toBeLessThan(recB!.manifests[1]!.block);
    expect(await B.verifyOnChain()).toBe(true);
    expect(await A.verifyOnChain()).toBe(true);
    expect(B.readStoredManifest()).toEqual(next);
    expect(B.readStoredManifestHistory().map((s) => s.manifest.version)).toEqual(["1.0.0", "1.1.0"]);
    expect(A.readStoredManifestHistory().map((s) => s.manifest.version)).toEqual(["1.0.0"]);

    // Traced: propose, gate, human approval, the change carrying the approval.
    const rows = B.traces.rows().slice(before);
    expect(actions(rows)).toEqual([
      "propose.change-manifest allow/may-propose",
      "gate.change-manifest allow/allowed-needs-human-approval",
      "approve.change-manifest allow/human-approval",
      "change-manifest allow/allowed-needs-human-approval",
    ]);
    expect(rows[2]).toMatchObject({ actor_did: human.did, actor_kind: "human" });
    expect(rows[3]).toMatchObject({ actor_did: B.agentDid, subject_hash: manifestHash(draft),
      approval: { required: true, approver_did: human.did, approval_hash: rows[2]!.subject_hash } });
    for (const t of rows) expect(validateTrace(t)).toEqual([]);
    expect(B.traces.verifyChain()).toBe(true);
    // Only the hash is in the traces and on-chain, never the manifest itself.
    const traceText = readFileSync(join(B.dir, "traces.jsonl"), "utf8");
    expect(traceText).not.toContain(next.manifest.name);
    expect(traceText).not.toContain("allowed_actions");
    expect(DATA_LABEL).toBe("SIMULATED / PROTOTYPE");
    expect(JSON.stringify(await chain.events())).not.toContain("allowed_actions");

    // The agent now runs under v1.1: log-reading is no longer allowed.
    expect(agentB.step()).toMatchObject({ status: "denied", proposal: { policy: { gate: "deny", rule: "action-not-allowed" } } });
    // A's agent is untouched (still v1.0).
    expect(new SimulatedAgent(A, [{ ...reading(3), effect: { kind: "none" } }]).step()).toMatchObject({ status: "done" });

    // Every trace of B, the upgrade rows included, anchors and verifies.
    await B.anchor();
    for (const t of B.traces.rows()) expect(await B.verifyTraceOnChain(t)).toBe(true);

    // Human check: both instances' on-chain manifest histories (public hashes and versions only).
    for (const [n, rec] of [["A", recA], ["B", recB]] as const) {
      console.log(`[FM-19 LocalAdapter] instance ${n} manifestCount=${rec?.manifests.length} `
        + rec?.manifests.map((m) => `v${m.version}=${m.hash}`).join(" "));
    }
  });
});
