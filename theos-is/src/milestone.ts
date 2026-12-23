// FM-22: the milestone "two instances, one exit" end to end (docs/plan.md steps 1-5), on any ChainAdapter.
// SIMULATED / PROTOTYPE: made-up instances, humans, agents and data; fresh throwaway testnet keys held in memory only
// (never printed, logged or written); work directories under theos-is/.work-milestone-* (git-ignored), never /tmp.
// On-chain only hashes, ids and keys' addresses go through the adapter. The results JSON holds hashes, ids and tx
// references only.
//
//   cd theos-is && npm run milestone                      LocalAdapter (in memory, no network)
//   FM_RPC=http://127.0.0.1:8545 FM_REGISTRY=0x.. FM_ANCHOR=0x.. npm run milestone
//                                                          EvmAdapter on that RPC (allowed testnet ids only), then the
//                                                          same run on LocalAdapter, compared (E10)
//
// EvmAdapter needs test ether for the fresh keys: on a local Anvil (31337) it uses anvil_setBalance; on the local OP
// devnet's L2 (2151908, FM-23) it sends devnet ETH from a prefunded dev account (FM_FUNDER_KEY, the devnet's public
// test words; held in memory, never printed); on OP Sepolia (11155420, FM-24) FM_FUNDER_KEY is the testnet-only
// deployer and opSepoliaFunder sends each fresh key 0.001 OP Sepolia ETH, within DJ's caps (0.002 per key, 0.01 per
// run, D-20261125-26). Any other chain is refused before anything is sent. After an EvmAdapter run the run's events
// and calldata are read back and scanned for the test data's plain values (E6), and the fundings and events are
// written to .work-milestone-results/chain-<id>.json (public values only).
//
// Steps and the exit criteria (docs/exit-criteria.md) each one measures:
//   1 two isolated instances, own keys, signed manifest on-chain (FM-16)            E8
//   2 one agent per instance, policy gate, human approval, runtime halt (FM-17)    E4, E9 (runtime halt)
//   3 B moves its manifest to v1.1, A stays on v1.0 (FM-19)
//   4 A grants B read on one data type, B reads, A revokes, B is refused (FM-20)   E2, E8
//   5 export B, wipe A and B, restore B under operator 2, verify, anchor (FM-21)    E1, E5 (offline), E7
//       E5 publication (FM-31 part 4), with FM_L1_RPC + FM_OP_NODE_RPC (+ FM_BEACON): B's export carries every batch's
//       `l1_inclusion` (reads only), the offline check proves it and refuses a tampered payload; a gate of the run,
//       kept out of the E10 outcome (LocalAdapter has no L1). devnet/milestone.sh sets these for the local OP devnet.
//       On OP Sepolia (FM-31 part 6) FM_L1_RPC (+ FM_BEACON) is enough: no op-node, the pinned OP_SEPOLIA_ROLLUP is
//       checked on the chain instead (deploy/milestone-op-sepolia.sh sets them).
//   E3  after step 5: instance C works through 24 h of instance time with its chain connection cut (an RPC gate on
//       EvmAdapter, a closed in-memory chain on LocalAdapter), then the queued anchors land in order and verify (FM-23)
//   E10 the same step results on LocalAdapter and EvmAdapter (a run with FM_RPC compares both)
//   E9 level 2 (FM-33), after E3: the AuditAnchor owner pauses anchoring; restored B's anchorBatch is refused with
//       IsPaused, its batch stays queued and B keeps working and tracing; the owner unpauses, the queued batch lands
//       and verifies. The unpause is in a `finally`, and the run fails loudly if the contract is left paused (it is our
//       shared testnet contract). On OP Sepolia the owner is the testnet deployer (FM_FUNDER_KEY, env only).

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { LOCAL_ANCHOR_OWNER, LocalAdapter } from "./adapter/local.js";
import { EvmAdapter } from "./adapter/evm.js";
import { anvilFunder, ANVIL_CHAIN_ID } from "./adapter/anvil.js";
import { devnetFunder, DEVNET_L2_CHAIN_ID } from "./adapter/devnet.js";
import { opSepoliaFunder, OP_SEPOLIA_CHAIN_ID, type Funding } from "./adapter/op-sepolia.js";
import { arbitrumSepoliaFunder, ARBITRUM_SEPOLIA_CHAIN_ID } from "./adapter/arbitrum-sepolia.js";
import { fujiFunder, FUJI_CHAIN_ID } from "./adapter/fuji.js";
import { latestBlock, scanRun, type ChainScan } from "./adapter/chain-scan.js";
import { rpcGate } from "./adapter/rpc-gate.js";
import { newEvmSession, rateLimiter, rpcChainId, type EvmSession } from "./adapter/transport.js";
import { loopBatchId } from "./anchor-loop.js";
import { newChainKey, type ChainKey } from "./adapter/keys.js";
import { ChainError, type ChainAdapter, type Receipt } from "./adapter/types.js";
import { hashCanonical, sha256, type Hex32 } from "./canonical.js";
import { newDid } from "./did.js";
import { L1_PUBLICATION_NOTE, verifyBundleOffline, type AnchorReceipt, type ExportBundle } from "./export.js";
import { OP_SEPOLIA_ROLLUP, beaconHttp, jsonRpc, l1InclusionProvider } from "./adapter/l1-inclusion.js";
import type { L1InclusionProof } from "./l1-proof.js";
import { federatedRead } from "./federation.js";
import { Instance, HaltError, type InstanceChainKeys } from "./instance.js";
import { SimulatedAgent, simulatedHuman, type HumanApproval, type ScriptStep } from "./agent.js";
import { DATA_LABEL } from "./label.js";
import { verifyMerkleProof } from "./merkle.js";
import { isAllowedChainId } from "./networks.js";
import { traceLeaf } from "./trace.js";

export const MILESTONE_SCHEMA_ID = "firmamint.milestone-results/v0" as const;

/**
 * E6 (FM-24): the plain test values the run uses (names, roles, data types, stored data). None may appear in the
 * run's on-chain events or calldata. (Manifest versions are semver on purpose and are not test data.)
 */
export const MILESTONE_PLAIN_VALUES: readonly string[] = Object.freeze([
  "Milestone Instance A", "Milestone Instance B", "Milestone Instance C (E3)", "Milestone Instance",
  "steward-agent", "ledger-agent", "field-agent", "water-readings", "work-orders", "harvest-logs",
  "SIMULATED-crate-1", "SIMULATED-water-reading-milestone", DATA_LABEL, "SIMULATED",
]);

/** What `npm run milestone` writes next to the results for an EvmAdapter run (public values only). */
export interface ChainRecord {
  schema: "firmamint.milestone-chain/v0";
  data_label: typeof DATA_LABEL;
  chain_id: number;
  contracts: { registry: string; anchor: string };
  /** Test-ether fundings of the fresh keys (OP Sepolia: from the testnet deployer, within DJ's caps). */
  fundings: Funding[];
  funded_wei: string;
  scan: ChainScan;
  e6: "passed" | "failed";
}

export type CriterionId = "E1" | "E2" | "E3" | "E4" | "E5" | "E7" | "E8" | "E9" | "E10";
export const MILESTONE_CRITERIA: readonly CriterionId[] = ["E1", "E2", "E3", "E4", "E5", "E7", "E8", "E9", "E10"];

/** E3 (FM-23, DJ Q2): 24 hours of instance time without the chain, one trace every 15 minutes, a batch every 8. */
export const E3_HOURS = 24;
export const E3_TICK_MINUTES = 15;
export const E3_ANCHOR_EVERY = 8;

export interface MilestoneCheck {
  name: string;
  ok: boolean;
  criteria: CriterionId[];
  /** Why it failed (an error message, shortened; never a key). */
  detail?: string;
}

export interface MilestoneStep {
  step: 1 | 2 | 3 | 4 | 5;
  name: string;
  status: "passed" | "failed" | "skipped";
  checks: MilestoneCheck[];
}

export interface MilestoneResults {
  schema: typeof MILESTONE_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  adapter: "local" | "evm";
  chain_id: number;
  contracts: { registry: string; anchor: string } | null;
  started_at: string;
  steps: MilestoneStep[];
  /** The E3 outage run after step 5; null when the run had no outage hook. */
  e3: E3Result | null;
  /** E9 level 2, the contract pause (FM-33); null when the run had no kill switch. */
  e9_pause: E9PauseResult | null;
  /** E5 publication (FM-31 part 4): B's bundle carries and verifies `l1_inclusion`; null when the run had no op-node. */
  e5_publication: E5PublicationResult | null;
  /** passed / failed per exit criterion; "not measured" when no check of this run covers it (E10 in a single run). */
  criteria: Record<CriterionId, "passed" | "failed" | "not measured">;
  /** Adapter-independent outcome: step and check results, trace actions per instance, batch ids (E10). */
  outcome: MilestoneOutcome;
  /** sha256 of the canonical outcome: equal on two adapters = same results (E10). */
  fingerprint: Hex32;
  /** Public references only: ids, hashes, tx hashes, blocks. */
  refs: {
    instance_a: string | null;
    instance_b: string | null;
    b_anchors: Pick<AnchorReceipt, "batch_id" | "root" | "count" | "tx" | "l2_block" | "l2_block_hash" | "l1">[];
    b_after_restore: { batch_id: string; root: Hex32; count: number } | null;
  };
  passed: boolean;
}

export interface MilestoneOutcome {
  steps: { step: number; status: MilestoneStep["status"]; checks: [string, boolean][] }[];
  actions: { a: string[]; b: string[]; b_restored: string[] };
  b_batches: string[];
  e3: { status: E3Result["status"]; checks: [string, boolean][]; queued: string[]; anchored_after: string[] } | null;
  e9_pause: { status: E9PauseResult["status"]; checks: [string, boolean][]; batch_id: string | null } | null;
}

export interface E3Result {
  status: "passed" | "failed";
  checks: MilestoneCheck[];
  instance_id: string | null;
  /** Instance time the chain was down, and the traces recorded meanwhile. */
  hours: number;
  traces_during_outage: number;
  /** Batch ids sealed and queued while the chain was down, in order. */
  queued: string[];
  /** Batch ids the flush after the restart anchored, in order, with their blocks. */
  anchored_after: string[];
  blocks_after: number[];
}

/**
 * A chain outage the run can cause (E3): `connect` gives instance C a connection that goes through the outage; `down`
 * cuts it, `up` restores it. LocalAdapter: `gatedChain`; EvmAdapter: an RPC gate (src/adapter/rpc-gate.ts).
 */
export interface ChainOutage {
  connect(keys: InstanceChainKeys): Promise<ChainAdapter>;
  down(): Promise<void>;
  up(): Promise<void>;
}

/** A ChainAdapter whose async calls all fail like an unreachable chain while it is down (LocalAdapter's E3). */
export function gatedChain(inner: ChainAdapter): { chain: ChainAdapter; down(): Promise<void>; up(): Promise<void> } {
  let closed = false;
  const chain = new Proxy(inner, {
    get(t, p) {
      const v = Reflect.get(t, p, t) as unknown;
      if (typeof v !== "function") return v;
      if (p === "instanceIdFor") return (v as (...a: unknown[]) => unknown).bind(t); // pure, no chain call
      return (...args: unknown[]) => closed
        ? Promise.reject(new Error("SIMULATED outage: chain unreachable"))
        : (v as (...a: unknown[]) => unknown).apply(t, args);
    },
  });
  return { chain, down: async () => { closed = true; }, up: async () => { closed = false; } };
}

/**
 * The AuditAnchor owner's kill switch, level 2 (FM-33): pause / unpause anchoring for every instance. LocalAdapter:
 * its anchor-owner caller; EvmAdapter: an adapter holding only the owner key (the testnet deployer on OP Sepolia).
 */
export interface KillSwitch {
  pause(): Promise<Receipt>;
  unpause(): Promise<Receipt>;
  paused(): Promise<boolean>;
}

/** The kill switch of `chain`, sent as `owner` (the AuditAnchor owner). */
export function killSwitchOf(chain: ChainAdapter, owner: string): KillSwitch {
  return {
    pause: () => chain.pauseAnchoring(owner), unpause: () => chain.unpauseAnchoring(owner), paused: () => chain.anchoringPaused(),
  };
}

/** E9 level 2 (FM-33): the contract pause, measured on restored B after step 5 and E3. */
export interface E9PauseResult {
  status: "passed" | "failed";
  checks: MilestoneCheck[];
  /** The batch sealed while paused, refused with IsPaused, then anchored after the unpause. */
  batch_id: string | null;
  /** Public tx references: Paused, Unpaused and the late BatchAnchored. The refused attempt has no tx (simulated). */
  txs: { paused: string | null; unpaused: string | null; late_anchor: string | null };
  refused_with: string | null;
  /** True if the contract was still paused after the measurement (also after the `finally` unpause): a loud failure. */
  left_paused: boolean;
}

/**
 * E5 publication (FM-31 part 4), on an OP Stack chain with an op-node (the local devnet in CI): step 5's export of B
 * carries, for every anchored batch, the L1 block whose batcher data holds the anchor's L2 block (`l1_inclusion`), the
 * bundle says "publication proven", and the offline check (and so the restore) proves it from the bundle alone. Kept
 * out of the E10 outcome: LocalAdapter has no L1.
 */
export interface E5PublicationResult {
  status: "passed" | "failed";
  checks: MilestoneCheck[];
  /** Public references only: per batch, the anchor's L2 block and the L1 block + batcher tx that published it. */
  batches: { batch_id: string; l2_block: number; l1_block: number; l1_tx: string; kinds: string }[];
  /**
   * FM-31 part 6: the proofs themselves (public L1 data: headers, batcher txs, blobs), kept for the OP Sepolia
   * fixture: blobs are pruned after ~18 days, so the run keeps them. Written to `l1-inclusion-<chain>.json` next to
   * the results, not into the results file.
   */
  proofs: { batch_id: string; l2_block: number; l2_block_hash: string | null; l1_inclusion: L1InclusionProof }[];
}

export interface MilestoneOptions {
  /** Parent of the work directories (each run makes `<root>/.work-milestone-*` and removes it). */
  root: string;
  adapter: "local" | "evm";
  /**
   * Connect an instance with only its own keys (a restore also passes the bundled previous owner key). EvmAdapter: a
   * connection holding these keys, after giving them test ether; LocalAdapter: the shared in-memory chain.
   */
  connect(keys: InstanceChainKeys & { previousOwner?: ChainKey }): Promise<ChainAdapter>;
  contracts?: { registry: string; anchor: string };
  /** The chain id, known before step 1 (FM-32: a run that fails in step 1 still names its chain). */
  chainId?: number;
  /** Strings to hide in error details (e.g. an RPC URL that carries an API key). */
  redact?: string[];
  /** One line per step and criterion; default: nothing. */
  log?: (line: string) => void;
  /** Measure E3 after step 5 with this outage; without it E3 is "not measured". */
  outage?: ChainOutage;
  /** Measure E9 level 2 (the contract pause, FM-33) after E3 with this kill switch; without it, it is not measured. */
  killSwitch?: KillSwitch;
  /** FM-31 part 4: measure E5 publication: step 5 exports B with this batch inclusion lookup (`l1InclusionProvider`). */
  l1Inclusion?: (anchor: AnchorReceipt) => Promise<L1InclusionProof>;
}

class StepFailed extends Error {}

/** One step's checks; a check never throws, it records ok / not ok with a short reason. */
class StepRun {
  readonly checks: MilestoneCheck[] = [];
  constructor(private readonly redact: string[]) {}

  async check(name: string, criteria: CriterionId[], fn: () => boolean | Promise<boolean>): Promise<boolean> {
    let ok = false;
    let detail: string | undefined;
    try {
      ok = (await fn()) === true;
      if (!ok) detail = "check was false";
    } catch (e) {
      detail = this.#message(e);
    }
    this.checks.push({ name, ok, criteria, ...(detail ? { detail } : {}) });
    return ok;
  }

  /** The call must be refused by the chain (a ChainError, with `code` if given). */
  refused(name: string, criteria: CriterionId[], fn: () => Promise<unknown>, code?: string): Promise<boolean> {
    return this.check(name, criteria, async () => {
      try {
        await fn();
      } catch (e) {
        return e instanceof ChainError && (code === undefined || e.code === code);
      }
      return false;
    });
  }

  /** A check the rest of the step depends on: if it fails, the step stops here. */
  async must(name: string, criteria: CriterionId[], fn: () => boolean | Promise<boolean>): Promise<void> {
    if (!(await this.check(name, criteria, fn))) throw new StepFailed(name);
  }

  /** The step stopped half-way: every criterion it measures fails, since its later checks never ran. */
  fail(e: unknown, criteria: CriterionId[]): void {
    const detail = e instanceof StepFailed ? `stopped after: ${e.message}` : this.#message(e);
    this.checks.push({ name: "step ran to the end", ok: false, criteria, detail });
  }

  #message(e: unknown): string {
    let m = e instanceof Error ? `${e.name}: ${e.message}` : String(e);
    for (const s of this.redact) if (s) m = m.split(s).join("<redacted>");
    return m.split("\n")[0]!.slice(0, 200);
  }
}

/** A controllable clock for the agent's rows: one second per row. */
function agentClock(start = Date.UTC(2026, 10, 25, 12, 0, 0)): () => string {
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

/** Run steps 1-5 in order. Never throws for a failed check; a step that can't go on fails and the rest are skipped. */
export async function runMilestone(o: MilestoneOptions): Promise<MilestoneResults> {
  const started_at = new Date().toISOString();
  const work = mkdtempSync(join(o.root, ".work-milestone-"));
  const root1 = join(work, "operator-1");
  const root2 = join(work, "operator-2");
  const root3 = join(work, "operator-3");
  mkdirSync(root1);
  mkdirSync(root2);
  mkdirSync(root3);
  let e3: E3Result | null = null;
  let e9Pause: E9PauseResult | null = null;
  let e5Pub: E5PublicationResult | null = null;
  const steps: MilestoneStep[] = [];
  const log = o.log ?? (() => {});
  let chainId = o.chainId ?? (o.adapter === "local" ? 0 : -1);
  let A: Instance | undefined;
  let B: Instance | undefined;
  let B2: Instance | undefined;
  let actionsA: string[] = [];
  let actionsB: string[] = [];
  const refs: MilestoneResults["refs"] = { instance_a: null, instance_b: null, b_anchors: [], b_after_restore: null };
  const operatorA = newDid(); // SIMULATED human operator of A
  const operatorB = newDid(); // SIMULATED human operator 1 of B
  const operator2 = newDid(); // SIMULATED human operator 2 (the restore)
  const human = simulatedHuman(newDid()); // SIMULATED human approver

  let blocked = false; // a step that stopped half-way: the later steps can't run on its state
  const run = async (step: MilestoneStep["step"], name: string, body: (s: StepRun) => Promise<void>) => {
    if (blocked) {
      steps.push({ step, name, status: "skipped", checks: [] });
      log(`step ${step} ${name}: skipped (an earlier step could not finish)`);
      return;
    }
    const s = new StepRun(o.redact ?? []);
    let stopped = false;
    try {
      await body(s);
    } catch (e) {
      stopped = blocked = true;
      s.fail(e, MILESTONE_CRITERIA.filter((id) => CRITERIA_STEPS[id].includes(step)));
    }
    const passed = !stopped && s.checks.every((c) => c.ok);
    steps.push({ step, name, status: passed ? "passed" : "failed", checks: s.checks });
    log(`step ${step} ${name}: ${passed ? "passed" : "FAILED"}`);
    for (const c of s.checks.filter((x) => !x.ok)) log(`  failed: ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
  };

  try {
    // ---- Step 1 (FM-16): two isolated instances, each with its own directory, keys and signed manifest on-chain.
    await run(1, "two isolated instances, signed manifests on-chain", async (s) => {
      A = await Instance.create({
        root: root1, connect: o.connect, name: "Milestone Instance A", agentRole: "steward-agent",
        dataTypes: ["water-readings", "work-orders"],
      });
      B = await Instance.create({
        root: root1, connect: o.connect, name: "Milestone Instance B", agentRole: "ledger-agent", dataTypes: ["harvest-logs"],
      });
      const a = A, b = B;
      chainId = a.chain.chainId;
      refs.instance_a = a.id;
      refs.instance_b = b.id;
      await s.must("A and B have their own ids, keys and directories", [], () =>
        a.id !== b.id && a.dir !== b.dir && new Set([a.owner, a.anchorKey, a.manifestPublicKey, b.owner, b.anchorKey, b.manifestPublicKey]).size === 6);
      await s.must("each manifest hash and version is on-chain", [], async () => await a.verifyOnChain() && await b.verifyOnChain());
      const root32 = sha256(`SIMULATED milestone root ${DATA_LABEL}`);
      await s.refused("A's owner can't change B's manifest", ["E8"],
        () => a.chain.setManifest(a.owner, { instanceId: b.id, manifestHash: root32, version: "9.9.9" }), "NotOwner");
      await s.refused("A's owner can't revoke B's anchor key", ["E8"],
        () => a.chain.revokeKey(a.owner, { instanceId: b.id, key: b.anchorKey }), "NotOwner");
      await s.refused("A's owner can't take over B", ["E8"],
        () => a.chain.transferInstanceOwnership(a.owner, { instanceId: b.id, newOwner: a.owner }), "NotOwner");
      await s.refused("A's anchor key can't anchor for B", ["E8"],
        () => a.chain.anchorBatch(a.anchorKey, { instanceId: b.id, batchId: "x", root: root32, count: 1 }), "NotAnchorKey");
      await s.check("B unchanged after A's attempts", ["E8"], async () =>
        await b.verifyOnChain() && !(await b.chain.isKeyRevoked(b.id, b.anchorKey))
        && (await b.chain.getInstance(b.id))?.pendingOwner === null && (await b.chain.getAnchor(b.id, "x")) === null);
    });

    // ---- Step 2 (FM-17): A's one agent behind the policy gate and the human-approval gate; runtime halt (E9 level 1).
    await run(2, "one agent per instance, policy gate, human approval, runtime halt", async (s) => {
      const a = A!, b = B!;
      const agent = new SimulatedAgent(a, [reading(1), share(b.id, 1), share(b.id, 2), reading(2)], { clock: agentClock() });
      await s.check("an allowed action runs without approval", [], () => agent.step().status === "done");
      const self = agent.step((p): HumanApproval => ({ ...human.approve(p), approver_did: agent.did, approver_kind: "agent" }));
      await s.check("the agent approving its own share is refused and traced", ["E4"], () =>
        self.status === "refused" && self.reason === "self-approval" && self.trace.action === "refuse.share-data");
      await s.check("nothing left the instance without a human approval", ["E4"], () => agent.outbox.length === 0);
      const ok = agent.step((p) => human.approve(p));
      await s.check("the same share with a human approval goes through", ["E4"], () =>
        ok.status === "done" && ok.trace.approval.approval_hash !== null && agent.outbox.length === 1);
      await s.check("an agent can't halt its own instance", ["E9"], () => {
        try {
          a.halt(agent.did);
        } catch (e) {
          return e instanceof HaltError && e.code === "agent-may-not-halt" && !a.halted;
        }
        return false;
      });
      a.halt(operatorA);
      const halted = agent.step();
      await s.check("while halted the agent's next step is refused and traced", ["E9"], () =>
        halted.status === "halted" && halted.trace.action === "halted.log-reading" && agent.position === 3);
      a.resume(operatorA);
      await s.check("after a human resumes, the agent goes on", ["E9"], () => agent.step().status === "done" && agent.position === 4);
      const batch = await a.anchor();
      await s.must("A's traces are anchored", [], () => batch?.anchored === true);
      await s.check("the approval's trace (with its hash) verifies on-chain", ["E4"], async () =>
        ok.status === "done" && await a.verifyTraceOnChain(ok.trace));
      await s.check("halt and resume rows are traced", ["E9"], () =>
        a.traces.rows().filter((r) => r.action.startsWith("runtime.")).map((r) => `${r.action}/${r.policy.gate}`).join(" ")
          === "runtime.halt/deny runtime.halt/allow runtime.resume/allow");
    });

    // ---- Step 3 (FM-19): B moves its manifest to v1.1 with a human approval; A stays on v1.0.
    await run(3, "B moves its manifest to v1.1, A stays on v1.0", async (s) => {
      const a = A!, b = B!;
      b.putData("harvest-logs", { simulated: true, crate: "SIMULATED-crate-1" });
      for (let i = 0; i < 2; i++) {
        b.record({
          actor_did: b.agentDid, actor_kind: "agent", action: "log-reading",
          subject_hash: hashCanonical({ simulated: true, harvest: i, data_label: DATA_LABEL }),
          policy: { gate: "allow", rule: "allowed" }, approval: { required: false, approver_did: null, approval_hash: null },
        });
      }
      const v10 = b.manifestHash;
      const next = b.signManifestDraft(b.draftManifestUpgrade({ version: "1.1.0", changes: { data_types: ["harvest-logs", "seed-stock"] } }));
      const noApproval = await b.upgradeManifest(b.agentDid, next);
      await s.check("without a human approval the upgrade is refused", [], () => noApproval.status === "refused");
      const r = await b.upgradeManifest(b.agentDid, next, (p) => human.approve(p));
      await s.must("with a human approval B is on v1.1", [], () => r.status === "done" && b.signedManifest.manifest.version === "1.1.0");
      await s.check("B's on-chain history is v1.0 then v1.1", [], async () => {
        const rec = await b.chain.getInstance(b.id);
        return rec?.manifests.map((m) => m.version).join(",") === "1.0.0,1.1.0" && rec.manifests[0]!.hash === v10
          && rec.manifestHash === b.manifestHash;
      });
      await s.check("A is still on v1.0 only", [], async () => {
        const rec = await a.chain.getInstance(a.id);
        return rec?.manifests.map((m) => m.version).join(",") === "1.0.0" && await a.verifyOnChain();
      });
    });

    // ---- Step 4 (FM-20): A grants B read on one data type, B reads, A revokes, B's next read is refused (E2).
    await run(4, "federation consent: grant, read, revoke, refused", async (s) => {
      const a = A!, b = B!;
      a.putData("water-readings", { simulated: true, value: "SIMULATED-water-reading-milestone" });
      await s.check("before any consent B's read is refused", ["E2"], async () =>
        (await federatedRead(b, a, "water-readings")).status === "refused");
      await s.refused("B can't grant itself consent on A", ["E8"],
        () => b.chain.grantConsent(b.owner, { from: a.id, to: b.id, dataType: "water-readings" }), "NotOwner");
      await s.must("a human of A grants B read on water-readings", ["E2"], async () =>
        (await a.grantConsent(operatorA, b.id, "water-readings")).status === "done" && await b.chain.hasConsent(a.id, b.id, "water-readings"));
      await s.check("B reads that data type", ["E2"], async () => (await federatedRead(b, a, "water-readings")).status === "read");
      await s.check("B can't read another data type", ["E2"], async () =>
        (await federatedRead(b, a, "work-orders")).status === "refused");
      await s.must("a human of A revokes it", ["E2"], async () =>
        (await a.revokeConsent(operatorA, b.id, "water-readings")).status === "done" && !(await b.chain.hasConsent(a.id, b.id, "water-readings")));
      const after = await federatedRead(b, a, "water-readings");
      await s.check("B's next read is refused and the refusal is traced on both sides", ["E2"], () =>
        after.status === "refused" && a.traces.rows().at(-1)?.action === "refuse.federated-read"
        && b.traces.rows().at(-1)?.action === "refuse.federated-read");
    });

    // ---- Step 5 (FM-21): export B, wipe A's and B's directories, restore B under operator 2, verify, anchor.
    await run(5, "export B, wipe, restore under operator 2, verify history, anchor", async (s) => {
      const b = B!;
      let bundle: ExportBundle;
      if (o.l1Inclusion) {
        // FM-31 part 4: E5 publication, measured on this export (see E5PublicationResult).
        const pub = new StepRun(o.redact ?? []);
        let withL1: ExportBundle | null = null;
        await pub.check("B's export carries l1_inclusion for every anchored batch", ["E5"], async () => {
          withL1 = await b.exportBundle(operatorB, { l1Inclusion: o.l1Inclusion });
          return withL1.body.anchors.length > 0 && withL1.body.anchors.every((a) => a.l1_inclusion) && withL1.body.l1_note === L1_PUBLICATION_NOTE;
        });
        if (withL1) {
          const wb: ExportBundle = withL1;
          const off = verifyBundleOffline(wb);
          await pub.check("offline: every batch is proven published on L1 from the bundle alone", ["E5"], () =>
            off.ok && off.published.length === wb.body.anchors.length && off.published.every((id, i) => id === wb.body.anchors[i]!.batch_id));
          const t = structuredClone(wb);
          const p0 = t.body.anchors[0]!.l1_inclusion!.payloads[0]!; // flip one byte in the middle of its data
          const mid = 2 + 2 * Math.floor((p0.data.length - 2) / 4);
          p0.data = `${p0.data.slice(0, mid)}${p0.data.slice(mid, mid + 2) === "00" ? "01" : "00"}${p0.data.slice(mid + 2)}`;
          const bad = verifyBundleOffline(t);
          const name = `anchor ${t.body.anchors[0]!.batch_id}:`;
          await pub.check("a tampered batcher payload is refused, naming the batch", ["E5"], () =>
            !bad.ok && bad.problems.some((x) => x.startsWith(name) && x.includes("l1_inclusion")));
          // A bundle that doesn't verify can't be restored: step 5 then goes on with an ordering-only export.
          bundle = off.ok ? wb : await b.exportBundle(operatorB);
        } else {
          // The lookup failed: step 5 goes on with an ordering-only export. That traces one more export row, so the
          // E10 outcome differs from LocalAdapter's; the run fails on E5 publication anyway.
          bundle = await b.exportBundle(operatorB);
        }
        e5Pub = {
          status: pub.checks.every((c) => c.ok) ? "passed" : "failed", checks: pub.checks,
          batches: bundle.body.anchors.filter((a) => a.l1_inclusion).map((a) => ({
            batch_id: a.batch_id, l2_block: a.l2_block, l1_block: a.l1_inclusion!.l1.block, l1_tx: a.l1_inclusion!.l1.tx,
            kinds: a.l1_inclusion!.payloads.map((x) => (x.kind === "blob" ? `blob ${x.blob_index}` : "calldata")).join(" + "),
          })),
          proofs: bundle.body.anchors.filter((a) => a.l1_inclusion).map((a) => ({
            batch_id: a.batch_id, l2_block: a.l2_block, l2_block_hash: a.l2_block_hash, l1_inclusion: a.l1_inclusion!,
          })),
        };
        log(`E5 publication (L1 batch inclusion): ${e5Pub.status === "passed" ? "passed" : "FAILED"}`);
        for (const c of pub.checks.filter((x) => !x.ok)) log(`  failed: ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
      } else {
        bundle = await b.exportBundle(operatorB);
      }
      refs.b_anchors = bundle.body.anchors.map(({ batch_id, root, count, tx, l2_block, l2_block_hash, l1 }) =>
        ({ batch_id, root, count, tx, l2_block, l2_block_hash, l1 }));
      const offline = verifyBundleOffline(bundle);
      await s.must("offline: every exported trace verifies from the bundle alone", ["E1", "E5"], () =>
        offline.ok && offline.verified === bundle.body.traces.length);
      const tampered = structuredClone(bundle);
      tampered.body.traces[1]!.action = "log-tampered";
      const bad = verifyBundleOffline(tampered);
      await s.check("a tampered bundle is refused, naming the trace", ["E5"], () =>
        !bad.ok && bad.traceIds[0] === tampered.body.traces[1]!.trace_id);
      const old = { id: b.id, owner: b.owner, anchor: b.anchorKey, chain: b.chain };
      actionsA = A!.traces.rows().map((r) => r.action);
      actionsB = b.traces.rows().map((r) => r.action);
      rmSync(root1, { recursive: true, force: true });
      A = undefined;
      B = undefined;
      const owner2 = newChainKey();
      B2 = await Instance.restore({ bundle, root: root2, newOwner: owner2, by: operator2, connect: o.connect });
      const r = B2;
      await s.must("B is restored under operator 2's owner key, A's and B's directories gone", ["E1"], async () =>
        r.id === old.id && r.owner === owner2.address && (await r.chain.getInstance(old.id))?.owner === owner2.address);
      await s.check("B's manifest history and every exported trace verify on-chain", ["E1"], async () => {
        if (!(await r.verifyOnChain()) || !r.traces.verifyChain()) return false;
        for (const t of bundle.body.traces) if (!(await r.verifyTraceOnChain(r.traces.get(t.trace_id)!))) return false;
        return r.manifestHistory.map((m) => m.manifest.version).join(",") === "1.0.0,1.1.0";
      });
      r.record({
        actor_did: r.agentDid, actor_kind: "agent", action: "log-reading",
        subject_hash: hashCanonical({ simulated: true, harvest: "after-restore", data_label: DATA_LABEL }),
        policy: { gate: "allow", rule: "allowed" }, approval: { required: false, approver_did: null, approval_hash: null },
      });
      const nb = await r.anchor();
      if (nb) refs.b_after_restore = { batch_id: nb.batchId, root: nb.root, count: nb.count };
      await s.check("restored B anchors a new batch under operator 2", ["E1"], async () =>
        nb?.anchored === true && await r.verifyTraceOnChain(r.traces.rows().at(-1)!));
      await s.check("the old anchor key is revoked", ["E7"], () => old.chain.isKeyRevoked(old.id, old.anchor));
      await s.refused("the old anchor key can no longer anchor", ["E7"],
        () => old.chain.anchorBatch(old.anchor, { instanceId: old.id, batchId: "b999999", root: nb?.root ?? r.manifestHash, count: 1 }));
      await s.refused("the old owner key can no longer change B's manifest", ["E7"],
        () => old.chain.setManifest(old.owner, { instanceId: old.id, manifestHash: r.manifestHash, version: "9.0.0" }), "NotOwner");
    });
    // ---- E3 (FM-23): instance C keeps working through 24 h of instance time with its chain connection cut.
    if (o.outage) {
      e3 = await measureE3(o.outage, root3, o.redact ?? []);
      log(`E3 chain outage (${E3_HOURS} h instance time): ${e3.status === "passed" ? "passed" : "FAILED"}`);
      for (const c of e3.checks.filter((x) => !x.ok)) log(`  failed: ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
    }
    // ---- E9 level 2 (FM-33): the contract pause by the AuditAnchor owner, on restored B.
    if (o.killSwitch) {
      e9Pause = await measureE9Pause(o.killSwitch, B2, o.redact ?? []);
      log(`E9 level 2 (contract pause): ${e9Pause.status === "passed" ? "passed" : "FAILED"}${e9Pause.left_paused ? " (CONTRACT LEFT PAUSED)" : ""}`);
      for (const c of e9Pause.checks.filter((x) => !x.ok)) log(`  failed: ${c.name}${c.detail ? ` (${c.detail})` : ""}`);
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }

  const outcome: MilestoneOutcome = {
    steps: steps.map((x) => ({ step: x.step, status: x.status, checks: x.checks.map((c) => [c.name, c.ok] as [string, boolean]) })),
    actions: { a: actionsA, b: actionsB, b_restored: B2 ? B2.traces.rows().map((r) => r.action) : [] },
    b_batches: [...refs.b_anchors.map((x) => x.batch_id), ...(refs.b_after_restore ? [refs.b_after_restore.batch_id] : [])],
    e3: e3 && {
      status: e3.status, checks: e3.checks.map((c) => [c.name, c.ok] as [string, boolean]), queued: e3.queued,
      anchored_after: e3.anchored_after,
    },
    e9_pause: e9Pause && {
      status: e9Pause.status, checks: e9Pause.checks.map((c) => [c.name, c.ok] as [string, boolean]), batch_id: e9Pause.batch_id,
    },
  };
  const criteria = {} as MilestoneResults["criteria"];
  for (const id of MILESTONE_CRITERIA) {
    const cs = [...steps.flatMap((x) => x.checks), ...(e3?.checks ?? []), ...(e9Pause?.checks ?? [])]
      .filter((c) => c.criteria.includes(id));
    const skippedStep = steps.some((x) => x.status === "skipped" && CRITERIA_STEPS[id].includes(x.step));
    criteria[id] = cs.length === 0 && !skippedStep ? "not measured" : cs.every((c) => c.ok) && !skippedStep ? "passed" : "failed";
  }
  return {
    schema: MILESTONE_SCHEMA_ID, data_label: DATA_LABEL, adapter: o.adapter, chain_id: chainId,
    contracts: o.contracts ?? null, started_at, steps, e3, e9_pause: e9Pause, e5_publication: e5Pub, criteria, outcome, fingerprint: hashCanonical(outcome), refs,
    passed: steps.length === 5 && steps.every((x) => x.status === "passed"),
  };
}

/** Which steps measure which criterion (a skipped step means its criteria failed). */
const CRITERIA_STEPS: Record<CriterionId, number[]> = {
  E1: [5], E2: [4], E3: [], E4: [2], E5: [5], E7: [5], E8: [1, 4], E9: [2], E10: [],
};

/**
 * E3: a fresh instance C (SIMULATED) anchors once, then its chain goes down. For 24 h of instance time (a clock the
 * run controls; CI can't wait 24 h, see docs/exit-criteria.md Q2) its agent records a trace every 15 minutes; batches
 * seal and queue, the local history still verifies. Then the chain comes back: the queued batches land in order and
 * every trace from the outage verifies on-chain. Never throws: a failure is a failed check.
 */
async function measureE3(out: ChainOutage, root: string, redact: string[]): Promise<E3Result> {
  const s = new StepRun(redact);
  const r: E3Result = {
    status: "failed", checks: s.checks, instance_id: null, hours: E3_HOURS, traces_during_outage: 0, queued: [],
    anchored_after: [], blocks_after: [],
  };
  const t0 = Date.UTC(2026, 10, 25, 0, 0, 0);
  let now = t0;
  let isDown = false;
  try {
    const C = await Instance.create({
      root, connect: out.connect, name: "Milestone Instance C (E3)", agentRole: "field-agent", dataTypes: ["water-readings"],
      anchorEvery: E3_ANCHOR_EVERY, clock: () => new Date(now),
    });
    r.instance_id = C.id;
    const reading = (i: number) => C.record({
      actor_did: C.agentDid, actor_kind: "agent", action: "log-reading",
      subject_hash: hashCanonical({ simulated: true, e3_reading: i, data_label: DATA_LABEL }),
      policy: { gate: "allow", rule: "allowed" }, approval: { required: false, approver_did: null, approval_hash: null },
    });
    reading(0);
    const before = await C.anchor();
    await s.must("before the outage C's history is anchored", ["E3"], () => before?.anchored === true);
    const pre = C.traces.rows().at(-1)!;
    const preAtt = C.traces.attestation(pre.trace_id)!;

    await out.down();
    isDown = true;
    await s.must("the chain is unreachable for C", ["E3"], async () => {
      try {
        await C.chain.getInstance(C.id);
      } catch (e) {
        return !(e instanceof ChainError);
      }
      return false;
    });
    const ticks = (E3_HOURS * 60) / E3_TICK_MINUTES;
    for (let i = 1; i <= ticks; i++) {
      now = t0 + i * E3_TICK_MINUTES * 60_000;
      reading(i);
    }
    await C.anchoring.idle();
    const during = C.traces.rows().slice(-ticks);
    r.traces_during_outage = during.length;
    const expectQueued = Array.from({ length: ticks / E3_ANCHOR_EVERY }, (_, i) => loopBatchId(i + 2));
    r.queued = C.anchoring.queued().map((b) => b.batch_id);
    await s.check(`C kept recording through ${E3_HOURS} h of instance time with the chain down`, ["E3"], () =>
      during.length === ticks && during.every((t) => t.trace_id !== pre.trace_id)
      && Date.parse(during.at(-1)!.occurred_at) - t0 === E3_HOURS * 3_600_000);
    await s.check("C's trace chain verifies with the chain down", ["E3"], () => C.traces.verifyChain());
    await s.check("history from before the outage verifies with no chain call", ["E3"], () => {
      const line = C.anchoring.queueLines().find((l) => l.event === "anchored" && l.batch_id === preAtt.batch_id);
      return line?.root === preAtt.root && verifyMerkleProof(traceLeaf(pre), preAtt.proof, preAtt.root);
    });
    await s.check("nothing anchored during the outage; the batches are sealed and queued in order", ["E3"], () =>
      C.anchoring.anchored().join(",") === "b000001" && r.queued.join(",") === expectQueued.join(",")
      && C.anchoring.unsealed().length === 0 && C.anchoring.lastError === null);

    await out.up();
    isDown = false;
    const flush = await C.anchoring.flush();
    r.anchored_after = flush.anchored;
    const lines = C.anchoring.queueLines().filter((l) => l.event === "anchored" && r.queued.includes(l.batch_id));
    r.blocks_after = lines.map((l) => (l.event === "anchored" ? l.block : -1));
    await s.check("after the restart the queued anchors land in order", ["E3"], () =>
      flush.outage === null && flush.queued.length === 0 && flush.anchored.join(",") === expectQueued.join(",")
      && lines.map((l) => l.batch_id).join(",") === expectQueued.join(",")
      && r.blocks_after.every((b, i) => i === 0 || b >= r.blocks_after[i - 1]!));
    await s.check("every trace from the outage verifies on-chain", ["E3"], async () => {
      for (const t of during) if (!(await C.verifyTraceOnChain(t))) return false;
      return true;
    });
  } catch (e) {
    s.fail(e, ["E3"]);
  } finally {
    if (isDown) await out.up().catch(() => undefined);
  }
  r.status = s.checks.length > 0 && s.checks.every((c) => c.ok) ? "passed" : "failed";
  return r;
}

/**
 * E9 level 2 (FM-33): the AuditAnchor owner pauses anchoring. Restored B records a trace and seals it; the send is
 * refused with IsPaused (on a real chain in the simulation before signing, so no tx), the batch stays queued, and B
 * keeps working and tracing. The owner unpauses; a flush sends the queued batch, which verifies on-chain. The unpause
 * runs in a `finally` whatever happened, and `left_paused` is set if the contract is still paused after it. Never
 * throws: a failure is a failed check.
 */
async function measureE9Pause(ks: KillSwitch, b: Instance | undefined, redact: string[]): Promise<E9PauseResult> {
  const s = new StepRun(redact);
  const r: E9PauseResult = {
    status: "failed", checks: s.checks, batch_id: null, txs: { paused: null, unpaused: null, late_anchor: null },
    refused_with: null, left_paused: false,
  };
  // Set before the pause call: a pause tx can land even when the call throws (receipt timeout, a 429 after the send).
  let pauseAttempted = false;
  try {
    await s.must("restored B is there to anchor", ["E9"], () => b !== undefined);
    const B = b!;
    await s.must("anchoring is not paused before the test", ["E9"], async () => !(await ks.paused()));
    pauseAttempted = true;
    const p = await ks.pause();
    r.txs.paused = p.tx;
    await s.must("the contract owner pauses anchoring", ["E9"], async () => await ks.paused());
    const traced = (n: number) => B.record({
      actor_did: B.agentDid, actor_kind: "agent", action: "log-reading",
      subject_hash: hashCanonical({ simulated: true, e9_paused_reading: n, data_label: DATA_LABEL }),
      policy: { gate: "allow", rule: "allowed" }, approval: { required: false, approver_did: null, approval_hash: null },
    });
    const first = traced(1);
    const sealed = B.anchoring.seal();
    r.batch_id = sealed?.batch_id ?? null;
    await s.must("B seals its new trace into a batch", ["E9"], () => sealed !== null);
    // The direct attempt: the contract refuses it with IsPaused (EvmAdapter: in the simulation, nothing is signed).
    await s.check("B's anchorBatch is refused with IsPaused", ["E9"], async () => {
      try {
        await B.chain.anchorBatch(B.anchorKey, { instanceId: B.id, batchId: sealed!.batch_id, root: sealed!.root, count: sealed!.leaves.length });
      } catch (e) {
        r.refused_with = e instanceof ChainError ? e.code ?? "ChainError" : "error";
        return e instanceof ChainError && e.code === "IsPaused";
      }
      return false;
    });
    const f = await B.anchoring.flush();
    await s.check("the anchoring loop stops on the pause and keeps the batch queued", ["E9"], () =>
      f.paused && f.outage === null && f.anchored.length === 0 && f.queued.join(",") === sealed!.batch_id
      && B.anchoring.lastError === null);
    const more = [traced(2), traced(3)];
    await s.check("B keeps working while paused: new traces recorded, its trace chain verifies", ["E9"], () =>
      B.traces.rows().slice(-3).map((t) => t.trace_id).join(",") === [first, ...more].map((t) => t.trace_id).join(",")
      && B.traces.verifyChain());
    await s.check("nothing of B's paused batch is on-chain", ["E9"], async () =>
      (await B.chain.getAnchor(B.id, sealed!.batch_id)) === null && !(await B.verifyTraceOnChain(first)));
    const u = await ks.unpause();
    r.txs.unpaused = u.tx;
    await s.must("the contract owner unpauses anchoring", ["E9"], async () => !(await ks.paused()));
    const late = await B.anchoring.flush();
    const line = B.anchoring.queueLines().find((l) => l.event === "anchored" && l.batch_id === sealed!.batch_id);
    r.txs.late_anchor = line?.event === "anchored" ? line.tx : null;
    await s.check("after the unpause the queued batch lands", ["E9"], () =>
      !late.paused && late.outage === null && late.anchored[0] === sealed!.batch_id && line !== undefined);
    await s.check("the traces from the pause verify on-chain", ["E9"], async () => {
      await B.anchor(); // the two traces recorded while paused, in the next batch
      for (const t of [first, ...more]) if (!(await B.verifyTraceOnChain(t))) return false;
      return true;
    });
  } catch (e) {
    s.fail(e, ["E9"]);
  } finally {
    // Always unpause: it is our shared testnet contract. Then check it really ended unpaused.
    // Unpause when we tried to pause and the contract is paused, or its state can't be read.
    if (pauseAttempted && (await ks.paused().catch(() => null)) !== false) {
      const u = await ks.unpause().catch(() => null);
      if (u) r.txs.unpaused = u.tx;
    }
    r.left_paused = await ks.paused().catch(() => true);
  }
  await s.check("the contract ends unpaused", ["E9"], () => !r.left_paused);
  r.status = s.checks.length > 0 && s.checks.every((c) => c.ok) ? "passed" : "failed";
  return r;
}

/** E10: the same step results on two adapters. Sets both runs' E10 and returns whether they matched. */
export function compareRuns(x: MilestoneResults, y: MilestoneResults): boolean {
  const same = x.passed && y.passed && x.fingerprint === y.fingerprint;
  x.criteria.E10 = y.criteria.E10 = same ? "passed" : "failed";
  return same;
}

/**
 * A LocalAdapter run: one in-memory chain shared by both instances (it needs no keys). `killSwitch` (default true):
 * also measure E9 level 2 (FM-33) as LocalAdapter's anchor owner; off when the run it is compared with had none (E10).
 */
export function runOnLocal(root: string, log?: (line: string) => void, o: { killSwitch?: boolean } = {}): Promise<MilestoneResults> {
  const chain = new LocalAdapter({ anchorOwner: LOCAL_ANCHOR_OWNER });
  const gate = gatedChain(chain);
  return runMilestone({
    root, adapter: "local", connect: async () => chain, log,
    outage: { connect: async () => gate.chain, down: gate.down, up: gate.up },
    ...(o.killSwitch === false ? {} : { killSwitch: killSwitchOf(chain, LOCAL_ANCHOR_OWNER) }),
  });
}

export interface EvmRunOptions {
  root: string;
  rpcUrl: string;
  registry: string;
  anchor: string;
  /** First block to read events from (the deploy block). */
  fromBlock?: number;
  /** Give a fresh key test ether. Default: anvil_setBalance, local Anvil (31337) only (`devnetFunder` for 2151908). */
  fund?: (address: string) => Promise<void>;
  /** Measure E3 through an RPC gate in front of `rpcUrl` (default true). */
  e3?: boolean;
  pollingIntervalMs?: number;
  log?: (line: string) => void;
  /**
   * Shared by all the run's adapters (FM-32): read-your-writes across instances, ids and anchors read once, and the
   * rate cap. Default: a new session, capped at `maxRequestsPerSecond` if given.
   */
  session?: EvmSession;
  maxRequestsPerSecond?: number;
  /** Lag retries ("header not found") per read; defaults in EvmAdapter (10 × 1000 ms). */
  lagRetries?: number;
  lagDelayMs?: number;
  /**
   * FM-33: the AuditAnchor owner's key (OP Sepolia: the testnet deployer, from the env only; never printed). Given,
   * the run measures E9 level 2 (pause, refused anchor, unpause, late anchor) through an adapter holding only it.
   */
  ownerKey?: string;
  /** FM-31 part 4: measure E5 publication with this batch inclusion lookup (`l1InclusionProvider`). */
  l1Inclusion?: (anchor: AnchorReceipt) => Promise<L1InclusionProof>;
  /** More strings to hide in error details (e.g. the op-node and L1 URLs). */
  redact?: string[];
}

/** An EvmAdapter run: each instance connects with only its own keys, after they got test ether. */
export async function runOnEvm(e: EvmRunOptions): Promise<MilestoneResults> {
  const fund = e.fund ?? await anvilFunder(e.rpcUrl);
  const session = e.session ?? newEvmSession({ maxRequestsPerSecond: e.maxRequestsPerSecond });
  // The chain id first (FM-32), so the results name the chain even if step 1 fails.
  const chainId = await rpcChainId(e.rpcUrl, session.limiter);
  const connectVia = (rpcUrl: string) => async (keys: InstanceChainKeys & { previousOwner?: ChainKey }) => {
    const all = [keys.owner, keys.anchor, ...(keys.previousOwner ? [keys.previousOwner] : [])];
    for (const k of all) await fund(k.address);
    return EvmAdapter.connect({
      rpcUrl, registry: e.registry, anchor: e.anchor, privateKeys: all.map((k) => k.privateKey),
      fromBlock: e.fromBlock, pollingIntervalMs: e.pollingIntervalMs, session, lagRetries: e.lagRetries, lagDelayMs: e.lagDelayMs,
    });
  };
  // E3: instance C talks to the chain only through a gate in front of the RPC, which the run closes and opens.
  const gate = e.e3 === false ? null : await rpcGate(e.rpcUrl);
  let killSwitch: KillSwitch | undefined;
  if (e.ownerKey) {
    const owner = await EvmAdapter.connect({
      rpcUrl: e.rpcUrl, registry: e.registry, anchor: e.anchor, privateKeys: [e.ownerKey], fromBlock: e.fromBlock,
      pollingIntervalMs: e.pollingIntervalMs, session, lagRetries: e.lagRetries, lagDelayMs: e.lagDelayMs,
    });
    killSwitch = killSwitchOf(owner, owner.senders()[0]!);
  }
  try {
    return await runMilestone({
      root: e.root, adapter: "evm", chainId, contracts: { registry: e.registry, anchor: e.anchor }, redact: [e.rpcUrl, ...(e.redact ?? [])],
      log: e.log, connect: connectVia(e.rpcUrl), killSwitch, l1Inclusion: e.l1Inclusion,
      ...(gate ? { outage: { connect: connectVia(gate.url), down: () => gate.down(), up: () => gate.up() } } : {}),
    });
  } finally {
    await gate?.close();
  }
}

/**
 * Which run a summary block is (FM-32): the EvmAdapter run on its chain, or the in-memory LocalAdapter run that is
 * only the E10 reference.
 */
export function runLabel(r: MilestoneResults): string {
  if (r.adapter === "local") return "E10 reference (LocalAdapter, in memory)";
  if (r.chain_id === OP_SEPOLIA_CHAIN_ID) return "OP Sepolia (EvmAdapter)";
  if (r.chain_id === ARBITRUM_SEPOLIA_CHAIN_ID) return "Arbitrum Sepolia (EvmAdapter)";
  if (r.chain_id === FUJI_CHAIN_ID) return "Avalanche Fuji (EvmAdapter)";
  if (r.chain_id === DEVNET_L2_CHAIN_ID) return "local OP devnet (EvmAdapter)";
  if (r.chain_id === ANVIL_CHAIN_ID) return "Anvil (EvmAdapter)";
  return `chain ${r.chain_id} (EvmAdapter)`;
}

/** The lines `npm run milestone` prints for one run (public values only). */
export function summaryLines(r: MilestoneResults): string[] {
  const passed = r.steps.filter((x) => x.status === "passed").length;
  return [
    `[${runLabel(r)}]`,
    `milestone (${r.adapter}, chain ${r.chain_id}, ${DATA_LABEL}): ${passed}/5 steps passed`,
    ...r.steps.map((x) => `  step ${x.step} ${x.name}: ${x.status}`),
    ...MILESTONE_CRITERIA.map((id) => `  ${id}: ${r.criteria[id]}`),
    ...(r.e9_pause ? [`  E9 level 2 (contract pause): ${r.e9_pause.status}${r.e9_pause.left_paused ? " (CONTRACT LEFT PAUSED)" : ""}`,
      `  E9 pause: batch ${r.e9_pause.batch_id ?? "none"} refused with ${r.e9_pause.refused_with ?? "nothing"} while paused; `
      + `Paused tx ${r.e9_pause.txs.paused ?? "none"}, Unpaused tx ${r.e9_pause.txs.unpaused ?? "none"}, `
      + `late BatchAnchored tx ${r.e9_pause.txs.late_anchor ?? "none"}`] : []),
    ...(r.e5_publication ? [`  E5 publication (L1 batch inclusion): ${r.e5_publication.status}, `
      + `${r.e5_publication.batches.length} batches proven published on L1`,
    ...r.e5_publication.batches.map((x) => `  E5 publication: batch ${x.batch_id} L2 block ${x.l2_block} in L1 block ${x.l1_block} (batcher tx ${x.l1_tx}; ${x.kinds})`)] : []),
    ...(r.e3 ? [`  E3 outage: ${r.e3.hours} h instance time, ${r.e3.traces_during_outage} traces, `
      + `${r.e3.queued.length} batches queued, ${r.e3.anchored_after.length} anchored in order after the restart`] : []),
    `  fingerprint ${r.fingerprint}`,
  ];
}

/** The one-line headline a CI summary shows, e.g. "milestone: 5/5 passed, E3 passed". */
export function headline(r: MilestoneResults): string {
  return `milestone: ${r.steps.filter((x) => x.status === "passed").length}/5 passed, E3 ${r.criteria.E3}`
    + (r.e5_publication ? `, E5 publication ${r.e5_publication.status}` : "");
}

/** `npm run milestone`: LocalAdapter, or EvmAdapter from FM_RPC / FM_REGISTRY / FM_ANCHOR (then compared, E10). */
export async function main(env: NodeJS.ProcessEnv = process.env, out: (line: string) => void = console.log): Promise<number> {
  // npm run milestone runs in theos-is/, so the work directories land in theos-is/.work-milestone-* (git-ignored).
  const base = resolve(env.FM_MILESTONE_ROOT ?? process.cwd());
  const runs: MilestoneResults[] = [];
  let chain: ChainRecord | null = null;
  let scanned = false;
  let leftPaused = false;
  const log = (l: string) => out(l);
  if (env.FM_RPC) {
    const { FM_RPC: rpcUrl, FM_REGISTRY: registry, FM_ANCHOR: anchor } = env;
    if (!registry || !anchor) {
      out("milestone: FM_RPC needs FM_REGISTRY and FM_ANCHOR (the deployed InstanceRegistry and AuditAnchor)");
      return 2;
    }
    // The chain id is checked before anything is sent: EvmAdapter.connect and anvilFunder refuse a wrong one too.
    const probe = await EvmAdapter.connect({ rpcUrl, registry, anchor, privateKeys: [] }).catch((e: Error) => e);
    if (probe instanceof Error) {
      out(`milestone: refused: ${probe.message.split(rpcUrl).join("<rpc>").split("\n")[0]}`);
      return 2;
    }
    let fund: ((address: string) => Promise<void>) | undefined;
    // FM-33: the AuditAnchor owner key for E9 level 2. OP Sepolia: the testnet deployer (required, it owns the FM-5
    // contracts); the local OP devnet: the funder key, only if it is the owner there; Anvil: none.
    let ownerKey: string | undefined;
    let fundings: () => { list: Funding[]; wei: bigint } = () => ({ list: [], wei: 0n });
    // FM-51: Arbitrum Sepolia (421614) is run like OP Sepolia: the testnet-only deployer funds the fresh keys within
    // the same caps and owns the contracts (E9 level 2). E5 publication is OP Stack only, so it is not measured there.
    // FM-52: Avalanche Fuji (43113) the same way, in Fuji test AVAX; E5 publication is not measured there either.
    const publicTestnet = probe.chainId === OP_SEPOLIA_CHAIN_ID || probe.chainId === ARBITRUM_SEPOLIA_CHAIN_ID
      || probe.chainId === FUJI_CHAIN_ID;
    if (isAllowedChainId(probe.chainId) && publicTestnet) {
      const name = probe.chainId === OP_SEPOLIA_CHAIN_ID ? "OP Sepolia"
        : probe.chainId === ARBITRUM_SEPOLIA_CHAIN_ID ? "Arbitrum Sepolia" : "Avalanche Fuji";
      if (!env.FM_FUNDER_KEY) {
        out(`milestone: ${name} needs FM_FUNDER_KEY (the testnet-only deployer, from the \`testnet\` environment; value never shown)`);
        return 2;
      }
      const f = probe.chainId === OP_SEPOLIA_CHAIN_ID ? await opSepoliaFunder(rpcUrl, env.FM_FUNDER_KEY)
        : probe.chainId === ARBITRUM_SEPOLIA_CHAIN_ID ? await arbitrumSepoliaFunder(rpcUrl, env.FM_FUNDER_KEY)
        : await fujiFunder(rpcUrl, env.FM_FUNDER_KEY);
      fund = (a) => f.fund(a);
      fundings = () => ({ list: [...f.fundings], wei: f.total() });
      ownerKey = env.FM_FUNDER_KEY;
    } else if (isAllowedChainId(probe.chainId) && probe.chainId === DEVNET_L2_CHAIN_ID) {
      if (!env.FM_FUNDER_KEY) {
        out("milestone: the local OP devnet needs FM_FUNDER_KEY (a prefunded devnet dev account; value never shown)");
        return 2;
      }
      fund = await devnetFunder(rpcUrl, env.FM_FUNDER_KEY);
      const k = await EvmAdapter.connect({ rpcUrl, registry, anchor, privateKeys: [env.FM_FUNDER_KEY] });
      if (k.senders()[0] === await k.anchorOwner()) ownerKey = env.FM_FUNDER_KEY;
    } else if (!isAllowedChainId(probe.chainId) || probe.chainId !== ANVIL_CHAIN_ID) {
      out(`milestone: chain ${probe.chainId}: fresh keys get test ether only on a local Anvil (31337), the local OP `
        + "devnet L2 (2151908), OP Sepolia (11155420), Arbitrum Sepolia (421614) or Avalanche Fuji (43113). Refused, nothing sent.");
      return 2;
    }
    const startBlock = await latestBlock(rpcUrl);
    // A public OP Sepolia RPC serves eth_getLogs over at most 10,000 blocks, and every instance in the run is new, so
    // there the adapters read events from the run's first block unless FM_FROM_BLOCK says otherwise.
    const fromBlock = env.FM_FROM_BLOCK ? Number(env.FM_FROM_BLOCK)
      : publicTestnet ? startBlock : undefined;
    const polling = publicTestnet ? 1_000 : 100;
    // FM-32: the public OP Sepolia RPC rate-limits; every request of the run (all adapters) is spaced to at most
    // FM_RPC_MAX_RPS per second there (default 5). Other chains: no cap unless FM_RPC_MAX_RPS is set.
    // FM-51 / FM-52: the public Arbitrum Sepolia and Fuji RPCs get the same cap.
    const maxRps = env.FM_RPC_MAX_RPS ? Number(env.FM_RPC_MAX_RPS) : publicTestnet ? 5 : undefined;
    if (maxRps !== undefined && !(maxRps > 0)) {
      out("milestone: FM_RPC_MAX_RPS must be a number above 0");
      return 2;
    }
    // FM-31 part 4: with the L1 RPC and op-node RPC (the local devnet in CI; FM_BEACON when the batcher posts blobs),
    // step 5 also measures E5 publication. Reads only; the chain pair must be an allowed OP Stack one (else refused).
    // Part 6: on OP Sepolia the provider has no op-node, so FM_L1_RPC alone is enough there: the pinned
    // OP_SEPOLIA_ROLLUP (superchain registry) is checked on the chain before any scan, and the safe head may lag the
    // anchor by several Sepolia batcher posts, so the wait is longer.
    let l1Inclusion: EvmRunOptions["l1Inclusion"];
    const l1Urls = [env.FM_L1_RPC, env.FM_OP_NODE_RPC, env.FM_BEACON].filter((x): x is string => !!x);
    if ((env.FM_L1_RPC || env.FM_OP_NODE_RPC) && (probe.chainId === ARBITRUM_SEPOLIA_CHAIN_ID || probe.chainId === FUJI_CHAIN_ID)) {
      const where = probe.chainId === FUJI_CHAIN_ID ? "Avalanche Fuji" : "Arbitrum Sepolia";
      out(`milestone: E5 publication (L1 batch inclusion) is OP Stack only; unset FM_L1_RPC / FM_OP_NODE_RPC on ${where}`);
      return 2;
    }
    if (env.FM_L1_RPC || env.FM_OP_NODE_RPC) {
      const pinned = probe.chainId === OP_SEPOLIA_CHAIN_ID && !env.FM_OP_NODE_RPC;
      if (!env.FM_L1_RPC || (!env.FM_OP_NODE_RPC && !pinned)) {
        out("milestone: E5 publication needs FM_L1_RPC and FM_OP_NODE_RPC (FM_L1_RPC alone on OP Sepolia; FM_BEACON for blobs)");
        return 2;
      }
      l1Inclusion = l1InclusionProvider({
        l1: jsonRpc(env.FM_L1_RPC), l2: jsonRpc(rpcUrl), opNode: env.FM_OP_NODE_RPC ? jsonRpc(env.FM_OP_NODE_RPC) : null,
        beacon: env.FM_BEACON ? beaconHttp(env.FM_BEACON) : null, ...(pinned ? { rollup: OP_SEPOLIA_ROLLUP } : {}),
      }, pinned ? { waitSafeMs: 20 * 60_000, pollMs: 15_000, log } : {});
    }
    out(`EvmAdapter run on chain ${probe.chainId}${maxRps ? `, at most ${maxRps} RPC requests/s` : ""}${l1Inclusion ? ", with E5 publication" : ""}`);
    try {
      runs.push(await runOnEvm({
        root: base, rpcUrl, registry, anchor, fromBlock, fund, pollingIntervalMs: polling, log, maxRequestsPerSecond: maxRps,
        ownerKey, l1Inclusion, redact: l1Urls,
      }));
    } finally {
      // FM-33: our shared testnet contract must never stay paused: checked on the chain itself, whatever happened.
      if (ownerKey) {
        const still = await probe.anchoringPaused().catch(() => null);
        if (still !== false) {
          leftPaused = true;
          out(`E9 level 2: AuditAnchor ${anchor} is ${still === null ? "in an UNKNOWN pause state" : "LEFT PAUSED"} after the run: `
            + "unpause it (owner: the testnet deployer); this run fails");
        } else out(`E9 level 2: AuditAnchor ${anchor} ends unpaused (checked on-chain)`);
      }
      const f = fundings();
      for (const x of f.list) out(`  funding: ${x.address} ${x.wei} wei tx ${x.tx}`);
      if (f.list.length > 0) out(`  funded: ${f.list.length} keys, ${f.wei} wei in total`);
    }
    // E6: the run's events and calldata, read back from the chain, carry none of the plain test values.
    scanned = true;
    try {
      const scan = await scanRun({
        rpcUrl, registry, anchor, fromBlock: startBlock, plain: MILESTONE_PLAIN_VALUES, limiter: maxRps ? rateLimiter(maxRps) : null,
      });
      const f = fundings();
      chain = {
        schema: "firmamint.milestone-chain/v0", data_label: DATA_LABEL, chain_id: probe.chainId, contracts: { registry, anchor },
        fundings: f.list, funded_wei: f.wei.toString(), scan, e6: scan.events.length > 0 && scan.plain_hits.length === 0 ? "passed" : "failed",
      };
      out(`  E6 scan: blocks ${scan.from_block}-${scan.to_block}, ${scan.events.length} events in ${scan.txs} txs, `
        + `${scan.plain_hits.length} plain test values found: ${chain.e6}`);
      out(`  events: ${Object.entries(scan.counts).map(([k, v]) => `${k} ${v}`).join(", ")}`);
    } catch (e) {
      out(`  E6 scan: failed (${e instanceof Error ? e.message.split(rpcUrl).join("<rpc>").split("\n")[0] : "error"})`);
    }
  }
  // E10: the in-memory reference measures E9 level 2 exactly when the chain run did (or when there is no chain run).
  runs.push(await runOnLocal(base, log, { killSwitch: runs.length === 0 || runs[0]!.e9_pause !== null }));
  if (runs.length === 2) compareRuns(runs[0]!, runs[1]!);
  for (const r of runs) for (const l of summaryLines(r)) out(l);
  out(headline(runs[0]!));
  const dir = join(base, ".work-milestone-results");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `results-${runs[0]!.adapter}-${runs[0]!.chain_id}.json`);
  writeFileSync(file, `${JSON.stringify(runs, (k, v) => (k === "proofs" ? undefined : v), 2)}\n`);
  out(`results (SIMULATED, hashes / ids / tx refs only): ${file}`);
  const proofs = runs[0]!.e5_publication?.proofs ?? [];
  if (proofs.length > 0) {
    // FM-31 part 6: the E5 publication proofs (public L1 data only), the source of the OP Sepolia fixture.
    const pfile = join(dir, `l1-inclusion-${runs[0]!.chain_id}.json`);
    writeFileSync(pfile, `${JSON.stringify({ note: "SIMULATED / PROTOTYPE: public L1 data only", chain_id: runs[0]!.chain_id, proofs }, null, 2)}\n`);
    out(`E5 publication proofs (SIMULATED, public L1 data only): ${pfile}`);
  }
  if (chain) {
    const cfile = join(dir, `chain-${chain.chain_id}.json`);
    writeFileSync(cfile, `${JSON.stringify(chain, null, 2)}\n`);
    out(`chain record (SIMULATED, addresses / tx refs only): ${cfile}`);
  }
  const e6ok = !scanned || chain?.e6 === "passed";
  // FM-31 part 4: E5 publication, when measured, is a gate.
  const pubOk = runs.every((r) => r.e5_publication === null || r.e5_publication.status === "passed");
  const ok = e6ok && pubOk && !leftPaused && runs.every((r) => r.passed) && runs.every((r) => !MILESTONE_CRITERIA.some((id) => r.criteria[id] === "failed"));
  return ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e: unknown) => {
    console.error(`milestone: ${e instanceof Error ? e.name : "error"} (details not shown)`);
    process.exit(1);
  });
}
