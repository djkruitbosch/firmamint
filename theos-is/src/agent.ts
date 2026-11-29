// One simulated agent per instance, behind a policy gate and a human-approval gate (FM-17, docs/plan.md milestone
// step 2, exit criteria E4 and E9 runtime halt). SIMULATED / PROTOTYPE: no model, no network, no randomness in what
// the agent does; it walks a fixed script of made-up steps.
//
// For each step, in order:
//   1. propose   `propose.<action>` row (actor: the agent). The proposal hash covers the instance, agent, step index,
//                action, subject hash and the proposal row's trace id, so an approval fits one proposal only.
//   2. gate      `gate.<action>` row: the manifest's `policy.allowed_actions` decides allow / deny (deny by default).
//                Denied: the step ends here.
//   3. approval  if the action is in `policy.human_approval_required_for`, or its effect leaves the instance (a
//                hard floor that no manifest can switch off), a human approval for exactly this proposal is needed:
//                - none, or not for this proposal, or not from a human, or from the agent itself: `refuse.<action>`
//                  row, the step ends, nothing runs and nothing leaves the instance;
//                - valid: `approve.<action>` row (actor: the human, subject_hash = the approval hash).
//   4. run       the effect (append to the instance's own data, or put one item in the outbox), then the `<action>`
//                row, which carries the approver and the approval hash when an approval was needed.
// While the instance's runtime halt flag is set (Instance.halt), every propose and execute is refused with a
// `halted.<action>` row and the step stays where it was, so it continues after Instance.resume.

import { hashCanonical, type Hex32 } from "./canonical.js";
import { isFirmaDid, type FirmaDid } from "./did.js";
import type { Instance } from "./instance.js";
import { DATA_LABEL } from "./label.js";
import type { TraceDraft, TraceEvent } from "./trace.js";

export const APPROVAL_SCHEMA_ID = "firmamint.approval/v0" as const;

const SLUG = /^[a-z][a-z0-9_-]{0,47}$/;

/** What a step does when it runs. `send` is the one effect that leaves the instance. */
export type AgentEffect =
  | { kind: "none" }
  | { kind: "put-data"; dataType: string; record: Record<string, unknown> }
  | { kind: "send"; to: string; dataType: string; record: Record<string, unknown> };

/** One step of the agent's fixed SIMULATED script. */
export interface ScriptStep {
  action: string;
  /** The off-chain content the action is about; only its hash goes into the trace. */
  subject: Record<string, unknown>;
  effect: AgentEffect;
}

export interface Proposal {
  instance_id: string;
  agent_did: FirmaDid;
  /** Position of the step in the script. */
  index: number;
  action: string;
  subject_hash: Hex32;
  proposal_trace_id: string;
  proposal_hash: Hex32;
  leaves_instance: boolean;
  needs_approval: boolean;
  policy: { gate: "allow" | "deny"; rule: string };
}

/** A human's approval of one proposal. Off-chain; its hash goes into the traces (and so into the anchors). */
export interface HumanApproval {
  schema: typeof APPROVAL_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  instance_id: string;
  proposal_hash: Hex32;
  approver_did: FirmaDid;
  approver_kind: "human" | "agent";
  decision: "approve";
  approved_at: string;
}

export function approvalHash(a: HumanApproval): Hex32 {
  return hashCanonical(a);
}

/** One item that left the instance (only ever with a human approval). SIMULATED. */
export interface OutboxItem {
  to: string;
  data_type: string;
  record: Record<string, unknown>;
  proposal_hash: Hex32;
  approval_hash: Hex32;
}

export type RefusalReason = "no-human-approval" | "approval-mismatch" | "approver-not-human" | "self-approval";

export type StepResult =
  | { status: "done"; proposal: Proposal; trace: Readonly<TraceEvent> }
  | { status: "denied"; proposal: Proposal; trace: Readonly<TraceEvent> }
  | { status: "refused"; proposal: Proposal; reason: RefusalReason; trace: Readonly<TraceEvent> }
  | { status: "halted"; trace: Readonly<TraceEvent> }
  | { status: "finished" };

export type ProposeResult = { status: "proposed"; proposal: Proposal } | Exclude<StepResult, { status: "done" | "refused" }>;

/** A simulated human: a fresh DID that signs off on proposals it is shown. SIMULATED. */
export interface SimulatedHuman {
  did: FirmaDid;
  approve(p: Pick<Proposal, "instance_id" | "proposal_hash">, approvedAt?: string): HumanApproval;
}

export function simulatedHuman(did: FirmaDid): SimulatedHuman {
  return {
    did,
    approve: (p, approvedAt) => ({
      schema: APPROVAL_SCHEMA_ID, data_label: DATA_LABEL, instance_id: p.instance_id, proposal_hash: p.proposal_hash,
      approver_did: did, approver_kind: "human", decision: "approve", approved_at: approvedAt ?? new Date().toISOString(),
    }),
  };
}

const NO_APPROVAL = { required: false, approver_did: null, approval_hash: null } as const;

/** The policy gate: allow-list from the manifest; approval if the manifest says so or the effect leaves the instance. */
export function policyGate(
  policy: { allowed_actions: readonly string[]; human_approval_required_for: readonly string[] },
  action: string, leavesInstance: boolean,
): { gate: "allow" | "deny"; rule: string; needsApproval: boolean } {
  if (!policy.allowed_actions.includes(action)) return { gate: "deny", rule: "action-not-allowed", needsApproval: false };
  if (policy.human_approval_required_for.includes(action)) {
    return { gate: "allow", rule: "allowed-needs-human-approval", needsApproval: true };
  }
  if (leavesInstance) return { gate: "allow", rule: "leaves-instance-needs-human-approval", needsApproval: true };
  return { gate: "allow", rule: "allowed", needsApproval: false };
}

/**
 * The human-approval check (FM-17), shared by the agent and the manifest upgrade (FM-19): an approval exists, is not
 * from the proposer, is for exactly this proposal of this instance, and comes from a human who is not one of the
 * instance's agents. Null = valid.
 */
export function checkHumanApproval(
  instance: Pick<Instance, "isAgent">, proposerDid: string,
  p: { instance_id: string; proposal_hash: Hex32 }, a: HumanApproval | undefined,
): RefusalReason | null {
  if (!a) return "no-human-approval";
  if (a.approver_did === proposerDid) return "self-approval";
  if (a.schema !== APPROVAL_SCHEMA_ID || a.data_label !== DATA_LABEL || a.decision !== "approve"
    || a.instance_id !== p.instance_id || a.proposal_hash !== p.proposal_hash) return "approval-mismatch";
  if (a.approver_kind !== "human" || !isFirmaDid(a.approver_did) || instance.isAgent(a.approver_did)) {
    return "approver-not-human";
  }
  return null;
}

export interface SimulatedAgentOptions {
  /** occurred_at for every trace row (a controllable clock in tests); default now. */
  clock?: () => string;
}

/** The instance's one simulated agent (the first agent in its manifest), walking a fixed script. */
export class SimulatedAgent {
  readonly instance: Instance;
  readonly did: FirmaDid;
  readonly #script: readonly ScriptStep[];
  readonly #clock: () => string;
  readonly #outbox: OutboxItem[] = [];
  #index = 0;
  #pending: Proposal | null = null;

  constructor(instance: Instance, script: readonly ScriptStep[], o: SimulatedAgentOptions = {}) {
    const types = instance.signedManifest.manifest.data_types;
    script.forEach((s, i) => {
      if (!SLUG.test(s.action)) throw new Error(`script[${i}]: action is not a slug (max 48 chars)`);
      if (s.effect.kind !== "none" && !types.includes(s.effect.dataType)) {
        throw new Error(`script[${i}]: data type not in the manifest: ${s.effect.dataType}`);
      }
    });
    this.instance = instance;
    this.did = instance.agentDid;
    this.#script = structuredClone(script);
    this.#clock = o.clock ?? (() => new Date().toISOString());
  }

  /** Index of the next step; equals the script length when the script is done. */
  get position(): number {
    return this.#index;
  }

  /** What left the instance, oldest first (a copy). Every item has a human approval. */
  get outbox(): readonly OutboxItem[] {
    return structuredClone(this.#outbox);
  }

  /** Propose the next step and run it through the policy gate. */
  propose(): ProposeResult {
    const step = this.#script[this.#index];
    if (!step) return { status: "finished" };
    if (this.#pending) throw new Error("propose: the last proposal is still pending (execute it first)");
    if (this.instance.halted) return { status: "halted", trace: this.#haltedRow(step.action) };

    const subject_hash = hashCanonical({ ...step.subject, data_label: DATA_LABEL });
    const leaves = step.effect.kind === "send";
    const gate = policyGate(this.instance.signedManifest.manifest.policy, step.action, leaves);
    const row = this.#record(`propose.${step.action}`, subject_hash, { gate: "allow", rule: "agent-may-propose" });
    const proposal: Proposal = {
      instance_id: this.instance.id, agent_did: this.did, index: this.#index, action: step.action, subject_hash,
      proposal_trace_id: row.trace_id, proposal_hash: "0x", leaves_instance: leaves,
      needs_approval: gate.needsApproval, policy: { gate: gate.gate, rule: gate.rule },
    };
    proposal.proposal_hash = hashCanonical({ ...proposal, proposal_hash: undefined, data_label: DATA_LABEL });
    const gateRow = this.#record(`gate.${step.action}`, proposal.proposal_hash, proposal.policy);
    if (gate.gate === "deny") {
      this.#index++;
      return { status: "denied", proposal, trace: gateRow };
    }
    this.#pending = proposal;
    return { status: "proposed", proposal: structuredClone(proposal) };
  }

  /** Run the pending proposal, with a human approval when the gate asks for one. */
  execute(p: Proposal, approval?: HumanApproval): StepResult {
    const pending = this.#pending;
    if (!pending || p.proposal_hash !== pending.proposal_hash) throw new Error("execute: not the pending proposal");
    const step = this.#script[pending.index]!;
    if (this.instance.halted) return { status: "halted", trace: this.#haltedRow(step.action) };

    let approvalFields: TraceDraft["approval"] = NO_APPROVAL;
    if (pending.needs_approval) {
      const reason = this.#checkApproval(pending, approval);
      if (reason) {
        const subject = approval ? approvalHash(approval) : pending.proposal_hash;
        const row = this.#record(`refuse.${step.action}`, subject, { gate: "deny", rule: reason });
        this.#pending = null;
        this.#index++;
        return { status: "refused", proposal: pending, reason, trace: row };
      }
      const h = approvalHash(approval!);
      this.instance.record({
        actor_did: approval!.approver_did, actor_kind: "human", action: `approve.${step.action}`, subject_hash: h,
        policy: { gate: "allow", rule: "human-approval" }, approval: NO_APPROVAL, occurred_at: this.#clock(),
      });
      approvalFields = { required: true, approver_did: approval!.approver_did, approval_hash: h };
    }

    const e = step.effect;
    if (e.kind === "put-data") this.instance.putData(e.dataType, e.record);
    if (e.kind === "send") {
      // Defence in depth: the gate already made every `send` need an approval.
      if (approvalFields.approval_hash === null) throw new Error("send without a human approval");
      this.#outbox.push(structuredClone({
        to: e.to, data_type: e.dataType, record: { ...e.record, data_label: DATA_LABEL },
        proposal_hash: pending.proposal_hash, approval_hash: approvalFields.approval_hash,
      }));
    }
    const row = this.#record(step.action, pending.subject_hash, pending.policy, approvalFields);
    this.#pending = null;
    this.#index++;
    return { status: "done", proposal: pending, trace: row };
  }

  /** Propose the next step and, if the gate allows it, execute it with whatever `approver` gives for it. */
  step(approver?: (p: Proposal) => HumanApproval | undefined): StepResult {
    const r = this.propose();
    if (r.status !== "proposed") return r;
    return this.execute(r.proposal, r.proposal.needs_approval ? approver?.(r.proposal) : undefined);
  }

  #checkApproval(p: Proposal, a: HumanApproval | undefined): RefusalReason | null {
    return checkHumanApproval(this.instance, this.did, p, a);
  }

  #haltedRow(action: string): Readonly<TraceEvent> {
    return this.#record(`halted.${action}`, hashCanonical({ instance_id: this.instance.id, index: this.#index, action }),
      { gate: "deny", rule: "runtime-halted" });
  }

  #record(action: string, subject_hash: Hex32, policy: TraceDraft["policy"], approval: TraceDraft["approval"] = NO_APPROVAL) {
    return this.instance.record({
      actor_did: this.did, actor_kind: "agent", action, subject_hash, policy, approval, occurred_at: this.#clock(),
    });
  }
}
