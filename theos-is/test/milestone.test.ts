// FM-22: `npm run milestone`, the five milestone steps end to end on LocalAdapter (the EvmAdapter run on Anvil and the
// E10 comparison are in test/evm.test.ts). SIMULATED / PROTOTYPE: made-up instances and data, no network; work
// directories under this file's own theos-is/.work-test-milestone/ (git-ignored), never /tmp. Its own root, so the
// parallel EvmAdapter milestone in test/evm.test.ts (another root) never shows up in the cleanup check.

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  LOCAL_ANCHOR_OWNER, LocalAdapter, MILESTONE_CRITERIA, killSwitchOf, MILESTONE_SCHEMA_ID, compareRuns, gatedChain, headline, main, runLabel, runMilestone, runOnLocal,
  summaryLines,
  type MilestoneResults,
} from "../src/index.js";

const THEOS = join(import.meta.dirname, "..", ".work-test-milestone");
const RESULTS = join(THEOS, ".work-milestone-results");

describe("npm run milestone on LocalAdapter (FM-22)", () => {
  beforeAll(() => mkdirSync(THEOS, { recursive: true }));
  afterAll(() => rmSync(THEOS, { recursive: true, force: true }));

  it("5/5 steps pass, every criterion it touches passes, and the work directories are removed", async () => {
    const r = await runOnLocal(THEOS);
    for (const l of summaryLines(r)) console.log(`[FM-22 local] ${l}`);
    expect(r).toMatchObject({ schema: MILESTONE_SCHEMA_ID, data_label: "SIMULATED / PROTOTYPE", adapter: "local", chain_id: 0, passed: true });
    expect(r.steps.map((s) => [s.step, s.status])).toEqual([[1, "passed"], [2, "passed"], [3, "passed"], [4, "passed"], [5, "passed"]]);
    for (const s of r.steps) expect(s.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.criteria).toEqual({
      E1: "passed", E2: "passed", E3: "passed", E4: "passed", E5: "passed", E7: "passed", E8: "passed", E9: "passed", E10: "not measured",
    });
    // B's export anchors everything up to the export row as b000001; the restored B anchors b000002.
    expect(r.outcome.b_batches).toEqual(["b000001", "b000002"]);
    // After the restore: its own row, the new reading, then E9 level 2's three readings (FM-33).
    expect(r.outcome.actions.b_restored.slice(-5)).toEqual(["restore.instance", "log-reading", "log-reading", "log-reading", "log-reading"]);
    // E9 level 2 (FM-33): pause, refused with IsPaused, queued, unpause, the late anchor; the contract ends unpaused.
    expect(r.e9_pause).toMatchObject({ status: "passed", batch_id: "b000003", refused_with: "IsPaused", left_paused: false });
    expect(r.e9_pause!.checks.filter((c) => !c.ok)).toEqual([]);
    expect(Object.values(r.e9_pause!.txs).every((t) => typeof t === "string")).toBe(true);
    expect(summaryLines(r)).toContain("  E9 level 2 (contract pause): passed");
    expect(r.refs.b_after_restore?.batch_id).toBe("b000002");
    // E3 (FM-23): 24 h of instance time with the chain down, 96 traces, 12 batches queued, then anchored in order.
    const queued = Array.from({ length: 12 }, (_, i) => `b${String(i + 2).padStart(6, "0")}`);
    expect(r.e3).toMatchObject({ status: "passed", hours: 24, traces_during_outage: 96, queued, anchored_after: queued });
    expect(r.e3!.checks.filter((c) => !c.ok)).toEqual([]);
    expect(r.outcome.e3?.queued).toEqual(queued);
    expect(readdirSync(THEOS).filter((n) => n.startsWith(".work-milestone-") && n !== ".work-milestone-results")).toEqual([]);
    // Hashes, ids and tx refs only: no key material in the results.
    expect(JSON.stringify(r)).not.toMatch(/private/i);
  }, 60_000);

  it("E9 level 2 (FM-33): not measured without a kill switch; fails loudly on a wrong owner or a contract left paused", async () => {
    const off = await runOnLocal(THEOS, undefined, { killSwitch: false });
    expect(off.e9_pause).toBeNull();
    expect(off.criteria.E9).toBe("passed"); // level 1 (runtime halt) still measured in step 2
    expect(summaryLines(off).some((l) => l.includes("E9 level 2"))).toBe(false);

    // A stranger's key: the pause is refused (NotOwner), nothing is paused, E9 fails.
    const chain = new LocalAdapter({ anchorOwner: LOCAL_ANCHOR_OWNER });
    const stranger = await runMilestone({ root: THEOS, adapter: "local", connect: async () => chain, killSwitch: killSwitchOf(chain, "someone-else") });
    expect(stranger.e9_pause).toMatchObject({ status: "failed", left_paused: false });
    expect(stranger.criteria.E9).toBe("failed");
    expect(await chain.anchoringPaused()).toBe(false);

    // The unpause fails once (e.g. an RPC error): the `finally` unpauses, the contract ends unpaused, E9 still fails.
    const c2 = new LocalAdapter({ anchorOwner: LOCAL_ANCHOR_OWNER });
    let fails = 1;
    const flaky = { ...killSwitchOf(c2, LOCAL_ANCHOR_OWNER), unpause: () => fails-- > 0 ? Promise.reject(new Error("SIMULATED RPC error")) : c2.unpauseAnchoring(LOCAL_ANCHOR_OWNER) };
    const once = await runMilestone({ root: THEOS, adapter: "local", connect: async () => c2, killSwitch: flaky });
    expect(once.e9_pause).toMatchObject({ status: "failed", left_paused: false });
    expect(once.e9_pause!.txs.unpaused).toMatch(/^local-/);
    expect(await c2.anchoringPaused()).toBe(false);

    // The unpause never works: the run says the contract is LEFT PAUSED and E9 fails.
    const c3 = new LocalAdapter({ anchorOwner: LOCAL_ANCHOR_OWNER });
    const stuck = { ...killSwitchOf(c3, LOCAL_ANCHOR_OWNER), unpause: () => Promise.reject(new Error("SIMULATED RPC error")) };
    const lines: string[] = [];
    const left = await runMilestone({ root: THEOS, adapter: "local", connect: async () => c3, killSwitch: stuck, log: (l) => lines.push(l) });
    expect(left.e9_pause).toMatchObject({ status: "failed", left_paused: true });
    expect(left.e9_pause!.checks.find((c) => c.name === "the contract ends unpaused")?.ok).toBe(false);
    expect(lines).toContain("E9 level 2 (contract pause): FAILED (CONTRACT LEFT PAUSED)");
    expect(left.criteria.E9).toBe("failed");

    // The pause tx lands but the call throws (receipt timeout, a 429 after the send): the `finally` still unpauses.
    const c4 = new LocalAdapter({ anchorOwner: LOCAL_ANCHOR_OWNER });
    const landedThrows = {
      ...killSwitchOf(c4, LOCAL_ANCHOR_OWNER),
      pause: async () => { await c4.pauseAnchoring(LOCAL_ANCHOR_OWNER); throw new Error("SIMULATED receipt timeout"); },
    };
    const landed = await runMilestone({ root: THEOS, adapter: "local", connect: async () => c4, killSwitch: landedThrows });
    expect(landed.e9_pause).toMatchObject({ status: "failed", left_paused: false });
    expect(landed.e9_pause!.txs.unpaused).toMatch(/^local-/);
    expect(await c4.anchoringPaused()).toBe(false);

    // Same, and the paused() read fails right after: unknown state counts as paused, so the `finally` unpauses.
    const c5 = new LocalAdapter({ anchorOwner: LOCAL_ANCHOR_OWNER });
    let readFails = 0;
    const blind = {
      ...killSwitchOf(c5, LOCAL_ANCHOR_OWNER),
      pause: async () => { await c5.pauseAnchoring(LOCAL_ANCHOR_OWNER); readFails = 1; throw new Error("SIMULATED 429"); },
      paused: () => readFails-- > 0 ? Promise.reject(new Error("SIMULATED RPC error")) : c5.anchoringPaused(),
    };
    const unknown = await runMilestone({ root: THEOS, adapter: "local", connect: async () => c5, killSwitch: blind });
    expect(unknown.e9_pause).toMatchObject({ status: "failed", left_paused: false });
    expect(await c5.anchoringPaused()).toBe(false);
  }, 60_000);

  it("two runs give the same outcome fingerprint (what E10 compares across adapters)", async () => {
    const [x, y] = [await runOnLocal(THEOS), await runOnLocal(THEOS)];
    expect(x.fingerprint).toBe(y.fingerprint);
    expect(compareRuns(x, y)).toBe(true);
    expect(x.criteria.E10).toBe("passed");
    const z: MilestoneResults = structuredClone(y);
    z.fingerprint = `0x${"00".repeat(32)}`;
    expect(compareRuns(x, z)).toBe(false);
    expect(z.criteria.E10).toBe("failed");
  }, 60_000);

  it("a failed step fails the run and its criteria; the later steps still report", async () => {
    // A chain that fails an owner's own key revocation: the restore (step 5) can't revoke B's old anchor key.
    // (A stranger's attempt, step 1's E8 check, still gets the contract's NotOwner.)
    class NoRevoke extends LocalAdapter {
      override async revokeKey(caller: string, a: { instanceId: string; key: string }) {
        if ((await this.getInstance(a.instanceId))?.owner === caller) throw new Error("SIMULATED outage on revokeKey");
        return super.revokeKey(caller, a);
      }
    }
    const chain = new NoRevoke();
    const r = await runMilestone({ root: THEOS, adapter: "local", connect: async () => chain });
    expect(r.passed).toBe(false);
    expect(r.steps.map((s) => s.status)).toEqual(["passed", "passed", "passed", "passed", "failed"]);
    expect(r.steps[4]!.checks.at(-1)).toMatchObject({ name: "step ran to the end", ok: false, criteria: ["E1", "E5", "E7"] });
    expect(r.criteria).toMatchObject({ E1: "failed", E5: "failed", E7: "failed", E2: "passed", E4: "passed", E8: "passed", E9: "passed" });
  }, 60_000);

  it("E3 fails when the outage does not really cut the chain, and when the chain stays down", async () => {
    const chain = new LocalAdapter();
    // down() does nothing: C still reaches the chain, so "unreachable" fails and E3 fails (steps 1-5 still pass).
    const leaky = await runMilestone({
      root: THEOS, adapter: "local", connect: async () => chain,
      outage: { connect: async () => chain, down: async () => {}, up: async () => {} },
    });
    expect(leaky.steps.every((s) => s.status === "passed")).toBe(true);
    expect(leaky.e3?.status).toBe("failed");
    expect(leaky.e3?.checks.find((c) => c.name === "the chain is unreachable for C")?.ok).toBe(false);
    expect(leaky.criteria.E3).toBe("failed");

    // up() does nothing: the queued batches can't land, so the catch-up checks fail.
    const gate = gatedChain(new LocalAdapter());
    const stuck = await runMilestone({
      root: THEOS, adapter: "local", connect: async () => chain,
      outage: { connect: async () => gate.chain, down: gate.down, up: async () => {} },
    });
    expect(stuck.e3?.status).toBe("failed");
    expect(stuck.e3?.checks.find((c) => c.name === "after the restart the queued anchors land in order")?.ok).toBe(false);
    expect(stuck.e3?.queued).toHaveLength(12);
    expect(stuck.criteria.E3).toBe("failed");
    expect(headline(stuck)).toBe("milestone: 5/5 passed, E3 failed");
    await gate.up();
  }, 60_000);

  it("a step that stops half-way skips the rest", async () => {
    let n = 0;
    const chain = new LocalAdapter();
    // The second connect (instance B's, step 1) fails: step 1 stops half-way, steps 2-5 can't run.
    const r = await runMilestone({
      root: THEOS, adapter: "local",
      connect: async () => {
        if (++n === 2) throw new Error("SIMULATED: B can't connect");
        return chain;
      },
    });
    expect(r.steps.map((s) => s.status)).toEqual(["failed", "skipped", "skipped", "skipped", "skipped"]);
    for (const id of MILESTONE_CRITERIA.filter((c) => c !== "E10" && c !== "E3")) expect(r.criteria[id]).toBe("failed");
    // No outage hook given: E3 is not measured (FM-23).
    expect(r.e3).toBeNull();
    expect(r.criteria.E3).toBe("not measured");
  }, 60_000);

  it("main(): exit 0 and a SIMULATED results file on LocalAdapter; exit 2 for an incomplete FM_RPC setup", async () => {
    const lines: string[] = [];
    expect(await main({ FM_MILESTONE_ROOT: THEOS }, (l) => lines.push(l))).toBe(0);
    expect(lines).toContain("milestone (local, chain 0, SIMULATED / PROTOTYPE): 5/5 steps passed");
    expect(lines).toContain("milestone: 5/5 passed, E3 passed");
    const file = join(RESULTS, "results-local-0.json");
    expect(existsSync(file)).toBe(true);
    const saved = JSON.parse(readFileSync(file, "utf8")) as MilestoneResults[];
    expect(saved.map((r) => [r.adapter, r.passed, r.data_label])).toEqual([["local", true, "SIMULATED / PROTOTYPE"]]);

    const out: string[] = [];
    expect(await main({ FM_MILESTONE_ROOT: THEOS, FM_RPC: "http://127.0.0.1:9" }, (l) => out.push(l))).toBe(2);
    expect(out.join("\n")).toMatch(/needs FM_REGISTRY and FM_ANCHOR/);
  }, 60_000);

  it("runLabel names each chain's run block (FM-51: Arbitrum Sepolia 421614)", () => {
    const evm = (chain_id: number) => ({ adapter: "evm", chain_id }) as unknown as MilestoneResults;
    expect(runLabel(evm(421614))).toBe("Arbitrum Sepolia (EvmAdapter)");
    expect(runLabel(evm(11155420))).toBe("OP Sepolia (EvmAdapter)");
    expect(runLabel(evm(43113))).toBe("Avalanche Fuji (EvmAdapter)"); // FM-52
    expect(runLabel(evm(43114))).toBe("chain 43114 (EvmAdapter)");
  });
});
