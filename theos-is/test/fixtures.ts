// Sample data for tests. SIMULATED / PROTOTYPE: made up, no real instance, person, water right or asset.

import { randomUUID } from "node:crypto";
import { DATA_LABEL, MANIFEST_SCHEMA_ID, contentHash, newDid, type InstanceManifest, type TraceDraft } from "../src/index.js";

export function sampleManifest(over: Partial<InstanceManifest> = {}): InstanceManifest {
  return {
    schema: MANIFEST_SCHEMA_ID,
    data_label: DATA_LABEL,
    instance_id: randomUUID(),
    version: "1.0.0",
    name: "Settlemint Alpha (SIMULATED / PROTOTYPE)",
    operator_did: newDid(),
    issued_at: "2026-11-23T18:00:00Z",
    agents: [{ did: newDid(), role: "steward-agent" }],
    workflows: [{ id: "water-log", version: "0.1.0" }],
    data_types: ["water-readings", "work-orders"],
    policy: {
      policy_gate: true, allowed_actions: ["log-reading", "share-data", "change-manifest"],
      human_approval_required_for: ["share-data", "change-manifest"],
    },
    previous_manifest_hash: null,
    ...over,
  };
}

export function sampleDraft(i: number, over: Partial<TraceDraft> = {}): TraceDraft {
  return {
    actor_did: newDid(),
    actor_kind: "agent",
    action: "log-reading",
    subject_hash: contentHash({ simulated: true, reading: i, label: DATA_LABEL }),
    policy: { gate: "allow", rule: "agent-may-log" },
    approval: { required: false, approver_did: null, approval_hash: null },
    occurred_at: `2026-11-23T18:${String(i % 60).padStart(2, "0")}:00Z`,
    ...over,
  };
}
