// FM-17 (docs/plan.md milestone step 2; exit criteria E4, E9 runtime halt): one simulated agent per instance behind
// the policy gate and the human-approval gate, every proposal, gate decision, approval and refusal traced.
// SIMULATED / PROTOTYPE: made-up instances, data, humans and steps; LocalAdapter (no network); work directories under
// theos-is/.work-agent-* (git-ignored), never /tmp.

import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DATA_LABEL, HaltError, Instance, LocalAdapter, SimulatedAgent, approvalHash, newDid, policyGate, simulatedHuman,
  validateTrace, type HumanApproval, type ScriptStep, type StepResult, type TraceEvent,
} from "../src/index.js";

const THEOS = join(import.meta.dirname, "..");

/** A controllable clock: one second per trace row. */
function clock(start = Date.UTC(2026, 10, 25, 12, 0, 0)): () => string {
  let t = start;
  return () => new Date((t += 1000)).toISOString();
}

const reading = (n: number): ScriptStep => ({
  action: "log-reading",
  subject: { simulated: true, reading: n },
  effect: { kind: "put-data", dataType: "water-readings", record: { simulated: true, litres: 100 + n } },
});
const share = (to: string, n: number): ScriptStep => ({
  action: "share-data",
  subject: { simulated: true, share: n },
  effect: { kind: "send", to, dataType: "water-readings", record: { simulated: true, summary: n } },
});

function dump(rows: readonly TraceEvent[]): string {
  return rows.map((r) => `${r.seq} ${r.actor_kind} ${r.action} ${r.policy.gate}/${r.policy.rule}`
    + (r.approval.required ? ` approval=${r.approval.approval_hash!.slice(0, 10)}…` : "")).join("\n");
}

describe("policy gate (FM-17)", () => {
  const policy = { allowed_actions: ["log-reading", "share-data"], human_approval_required_for: ["share-data"] };
  it("denies by default, asks for a human approval when the manifest says so or the effect leaves the instance", () => {
    expect(policyGate(policy, "delete-records", false)).toEqual({ gate: "deny", rule: "action-not-allowed", needsApproval: false });
    expect(policyGate(policy, "log-reading", false)).toEqual({ gate: "allow", rule: "allowed", needsApproval: false });
    expect(policyGate(policy, "share-data", true).needsApproval).toBe(true);
    expect(policyGate(policy, "log-reading", true))
      .toEqual({ gate: "allow", rule: "leaves-instance-needs-human-approval", needsApproval: true });
  });
});

describe("one simulated agent per instance, policy gate, human approval (FM-17)", () => {
  let root: string;
  let A: Instance;
  let B: Instance;
  const human = simulatedHuman(newDid());

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-agent-"));
    const chain = new LocalAdapter();
    const connect = async () => chain;
    A = await Instance.create({ root, connect, name: "Instance A", agentRole: "steward-agent", dataTypes: ["water-readings"] });
    // B's manifest lists no approval at all and allows sharing: the leaves-instance floor still applies.
    B = await Instance.create({
      root, connect, name: "Instance B", agentRole: "ledger-agent", dataTypes: ["water-readings"],
      allowedActions: ["log-reading", "share-data"], humanApprovalRequiredFor: [],
    });
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("each instance has its own one agent, under its own manifest policy", () => {
    expect(A.signedManifest.manifest.agents).toHaveLength(1);
    expect(A.agentDid).not.toBe(B.agentDid);
    expect(A.signedManifest.manifest.policy.allowed_actions).toEqual(["log-reading", "share-data", "change-manifest"]);
    expect(B.signedManifest.manifest.policy.human_approval_required_for).toEqual([]);
  });

  it("runs the fixed script: allow, deny, no approval, self-approval, human approval, halt, resume (E4, E9)", () => {
    const script: ScriptStep[] = [
      reading(1),
      { action: "delete-records", subject: { simulated: true }, effect: { kind: "none" } },
      share(B.id, 1),
      share(B.id, 2),
      share(B.id, 3),
      share(B.id, 4),
      reading(2),
    ];
    const agent = new SimulatedAgent(A, script, { clock: clock() });
    const results: StepResult[] = [];

    // 0: allowed, runs, no approval needed.
    results.push(agent.step());
    expect(results[0]).toMatchObject({ status: "done", trace: { action: "log-reading", policy: { gate: "allow", rule: "allowed" } } });

    // 1: not in the manifest's allowed_actions: denied and traced, nothing runs.
    results.push(agent.step());
    expect(results[1]).toMatchObject({ status: "denied", trace: { action: "gate.delete-records", policy: { gate: "deny", rule: "action-not-allowed" } } });

    // 2: high-impact, no approval: refused, nothing leaves the instance.
    results.push(agent.step());
    expect(results[2]).toMatchObject({ status: "refused", reason: "no-human-approval" });
    expect(agent.outbox).toEqual([]);

    // 3: the agent approves its own action (E4): refused and traced.
    results.push(agent.step((p): HumanApproval => ({ ...human.approve(p), approver_did: agent.did, approver_kind: "agent" })));
    expect(results[3]).toMatchObject({ status: "refused", reason: "self-approval", trace: { action: "refuse.share-data", policy: { gate: "deny", rule: "self-approval" } } });
    // ... also when it claims to be a human.
    const self = agent.propose();
    expect(self.status).toBe("proposed");
    if (self.status !== "proposed") throw new Error("unreachable");
    expect(agent.execute(self.proposal, { ...human.approve(self.proposal), approver_did: agent.did }))
      .toMatchObject({ status: "refused", reason: "self-approval" });
    expect(agent.outbox).toEqual([]);

    // 5: a human approval for exactly this proposal: the action runs and its trace carries the approval hash.
    let given: HumanApproval | undefined;
    results.push(agent.step((p) => (given = human.approve(p, "2026-11-25T12:30:00Z"))));
    const done = results[4]!;
    expect(done.status).toBe("done");
    if (done.status !== "done") throw new Error("unreachable");
    expect(done.trace.approval).toEqual({ required: true, approver_did: human.did, approval_hash: approvalHash(given!) });
    expect(done.trace.actor_did).toBe(agent.did);
    expect(agent.outbox).toEqual([{
      to: B.id, data_type: "water-readings", record: { simulated: true, summary: 4, data_label: DATA_LABEL },
      proposal_hash: done.proposal.proposal_hash, approval_hash: approvalHash(given!),
    }]);
    const approveRow = A.traces.rows().find((r) => r.action === "approve.share-data")!;
    expect(approveRow).toMatchObject({ actor_did: human.did, actor_kind: "human", subject_hash: approvalHash(given!) });

    // Runtime halt (E9 level 1): the agent stops, its next step is refused and traced, then resume restarts it.
    expect(() => A.halt(agent.did)).toThrow(HaltError);
    A.halt(human.did);
    expect(A.halted).toBe(true);
    expect(agent.step()).toMatchObject({ status: "halted", trace: { action: "halted.log-reading", policy: { rule: "runtime-halted" } } });
    expect(() => A.resume(agent.did)).toThrow(/agent-may-not-resume/);
    expect(A.halted).toBe(true);
    expect(agent.position).toBe(6);
    A.resume(human.did);
    expect(agent.step()).toMatchObject({ status: "done", trace: { action: "log-reading" } });
    expect(agent.step()).toEqual({ status: "finished" });

    // Every row is a valid trace, the hash chain holds, the file has the same rows (INSERT-only store).
    const rows = A.traces.rows();
    for (const r of rows) expect(validateTrace(r)).toEqual([]);
    expect(A.traces.verifyChain()).toBe(true);
    expect(A.readStoredTraces()).toEqual(rows);
    // Human check: proposal → gate → deny / refuse / approve → done.
    console.log(`[FM-17] instance A trace dump\n${dump(rows)}`);
    expect(rows.map((r) => r.action)).toEqual([
      "propose.log-reading", "gate.log-reading", "log-reading",
      "propose.delete-records", "gate.delete-records",
      "propose.share-data", "gate.share-data", "refuse.share-data",
      "propose.share-data", "gate.share-data", "refuse.share-data",
      "propose.share-data", "gate.share-data", "refuse.share-data",
      "propose.share-data", "gate.share-data", "approve.share-data", "share-data",
      "runtime.halt", "runtime.halt", "halted.log-reading", "runtime.resume", "runtime.resume",
      "propose.log-reading", "gate.log-reading", "log-reading",
    ]);
    expect(rows.filter((r) => r.action.startsWith("runtime.")).map((r) => [r.actor_kind, r.policy.rule])).toEqual([
      ["agent", "agent-may-not-halt"], ["human", "human-kill-switch"], ["agent", "agent-may-not-resume"], ["human", "human-kill-switch"],
    ]);
  });

  it("refuses an approval for another proposal, another instance, or from an agent", () => {
    const other = simulatedHuman(newDid());
    const agent = new SimulatedAgent(B, [share(A.id, 1), share(A.id, 2), share(A.id, 3), share(A.id, 4)], { clock: clock() });
    // B's manifest asks no approval, but sending leaves the instance: the floor asks for one.
    const p1 = agent.propose();
    if (p1.status !== "proposed") throw new Error("not proposed");
    expect(p1.proposal.policy.rule).toBe("leaves-instance-needs-human-approval");
    expect(agent.execute(p1.proposal)).toMatchObject({ status: "refused", reason: "no-human-approval" });

    const p2 = agent.propose();
    if (p2.status !== "proposed") throw new Error("not proposed");
    // An approval made for p1 doesn't fit p2.
    expect(agent.execute(p2.proposal, other.approve(p1.proposal))).toMatchObject({ status: "refused", reason: "approval-mismatch" });

    const p3 = agent.propose();
    if (p3.status !== "proposed") throw new Error("not proposed");
    // A's agent "approving" B's action: an agent, not a human.
    expect(agent.execute(p3.proposal, { ...other.approve(p3.proposal), approver_did: A.agentDid, approver_kind: "agent" }))
      .toMatchObject({ status: "refused", reason: "approver-not-human" });

    const p4 = agent.propose();
    if (p4.status !== "proposed") throw new Error("not proposed");
    expect(agent.execute(p4.proposal, { ...other.approve(p4.proposal), instance_id: A.id }))
      .toMatchObject({ status: "refused", reason: "approval-mismatch" });
    expect(agent.outbox).toEqual([]);
    expect(B.traces.verifyChain()).toBe(true);
  });

  it("only runs the pending proposal, and refuses a script step outside the manifest", () => {
    const agent = new SimulatedAgent(B, [reading(9)], { clock: clock() });
    const p = agent.propose();
    if (p.status !== "proposed") throw new Error("not proposed");
    expect(() => agent.propose()).toThrow(/still pending/);
    expect(() => agent.execute({ ...p.proposal, proposal_hash: `0x${"00".repeat(32)}` })).toThrow(/not the pending proposal/);
    expect(agent.execute(p.proposal)).toMatchObject({ status: "done" });
    expect(() => new SimulatedAgent(B, [{ ...reading(1), effect: { kind: "put-data", dataType: "work-orders", record: {} } }]))
      .toThrow(/not in the manifest/);
  });

  it("the approved action's hash gets anchored with the rest of the traces", async () => {
    const res = await A.anchor("fm17-batch-1");
    expect(res?.count).toBe(A.traces.size);
    const row = A.traces.rows().find((r) => r.action === "share-data")!;
    const att = A.traces.attestation(row.trace_id)!;
    expect(await A.chain.verifyTrace(A.traces.get(row.trace_id)!, att)).toBe(true);
  });

  it("every trace of the step-2 run verifies on-chain, in both instances (FM-18, E5)", async () => {
    expect(await B.anchor()).toMatchObject({ anchored: true });
    for (const i of [A, B]) {
      expect(i.anchoring.queued()).toEqual([]);
      expect(i.traces.size).toBeGreaterThan(0);
      for (const r of i.traces.rows()) expect(await i.verifyTraceOnChain(i.traces.get(r.trace_id)!)).toBe(true);
    }
  });
});
