// FM-35, exit criterion E11 (censorship resistance, forced inclusion), on the local OP devnet only. SIMULATED /
// PROTOTYPE, devnet ETH only, no public network.
//
//   FM_RPC=<L2> FM_L1_RPC=<L1> FM_OP_NODE_RPC=<op-node> FM_REGISTRY=0x.. FM_ANCHOR=0x.. \
//   FM_FUNDER_KEY=<devnet L2 dev key> FM_L1_FUNDER_KEY=<devnet L1 dev key> npm run --silent e11
//
// What it shows:
//   1. A fresh instance (own owner and anchor key) talks to the L2 through an RPC gate that plays a censoring sequencer
//      for the instance's anchor key: its anchorBatch tx is answered "accepted" but never forwarded.
//   2. Negative check: the instance's normal L2 anchor tx does not land (no receipt, no tx, nonce unchanged, no anchor);
//      the batch stays queued on the instance's disk.
//   3. The same AuditAnchor.anchorBatch call goes in as a deposit tx through L1 (OptimismPortal.depositTransaction),
//      from the anchor key's own L1 address (an EOA: not aliased, so msg.sender on L2 is the anchor key).
//   4. It lands on L2 as a deposit tx (type 0x7e) within the sequencing window (L1 origin of its L2 block minus the
//      deposit's L1 block ≤ the rollup config's seq_window_size), and every trace of the batch verifies on-chain.
// Prints "  E11 ..." check lines and one result line "e11: ..."; writes the results (public values only: addresses,
// hashes, block numbers) to .work-e11/results-<l2 id>.json (git-ignored). Keys: env only, never printed.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { devnetFunder } from "./adapter/devnet.js";
import { EvmAdapter } from "./adapter/evm.js";
import {
  findDepositInBlock, fundOnDevnetL1, l2KnowsTx, l2Nonce, readDepositRollup, requireDevnetPair, sendDeposit,
  type DepositReceipt, type L2Landing,
} from "./adapter/forced-inclusion.js";
import { jsonRpc } from "./adapter/l1-inclusion.js";
import type { ChainKey } from "./adapter/keys.js";
import { rpcGate } from "./adapter/rpc-gate.js";
import { hashCanonical } from "./canonical.js";
import { Instance } from "./instance.js";
import { DATA_LABEL } from "./label.js";

export const E11_SCHEMA_ID = "firmamint.e11-results/v0" as const;
/** How long the run waits for the deposit to show up on L2 (the devnet's window is far longer; a deposit lands in about a minute). */
export const E11_LANDING_WAIT_MS = 300_000;
const TRACES = 3;

export interface E11Check { name: string; ok: boolean; detail?: string }

export interface E11Results {
  schema: typeof E11_SCHEMA_ID;
  data_label: typeof DATA_LABEL;
  l1_chain_id: number;
  l2_chain_id: number;
  status: "passed" | "failed";
  checks: E11Check[];
  instance_id: string | null;
  anchor_key: string | null;
  batch_id: string | null;
  ignored_l2_tx: string | null;
  seq_window_size: number | null;
  deposit: DepositReceipt | null;
  landing: (L2Landing & { l1_origin: number; l1_blocks_after_deposit: number; seconds: number }) | null;
}

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`e11: ${name} is not set`);
  return v;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function runE11(env: NodeJS.ProcessEnv, log: (l: string) => void): Promise<E11Results> {
  const rpcUrl = need("FM_RPC");
  const l1Url = need("FM_L1_RPC");
  const opNodeUrl = need("FM_OP_NODE_RPC");
  const registry = need("FM_REGISTRY");
  const anchor = need("FM_ANCHOR");
  const redact = [rpcUrl, l1Url, opNodeUrl];
  const clean = (m: string) => redact.reduce((s, u) => s.split(u).join("<rpc>"), m).split("\n")[0]!.slice(0, 300);
  const l2 = jsonRpc(rpcUrl);
  const l1 = jsonRpc(l1Url);
  // Chain ids first: the devnet pair only, before any key is used.
  const rollup = await readDepositRollup(jsonRpc(opNodeUrl));
  requireDevnetPair(Number(BigInt(String(await l1("eth_chainId", [])))), Number(BigInt(String(await l2("eth_chainId", [])))));

  const r: E11Results = {
    schema: E11_SCHEMA_ID, data_label: DATA_LABEL, l1_chain_id: rollup.l1ChainId, l2_chain_id: rollup.l2ChainId, status: "failed",
    checks: [], instance_id: null, anchor_key: null, batch_id: null, ignored_l2_tx: null, seq_window_size: rollup.seqWindowSize,
    deposit: null, landing: null,
  };
  const check = async (name: string, f: () => boolean | Promise<boolean>, detail?: () => string): Promise<boolean> => {
    let ok = false;
    let d: string | undefined;
    try {
      ok = await f();
      if (!ok && detail) d = detail();
    } catch (e) {
      d = clean(e instanceof Error ? e.message : String(e));
    }
    r.checks.push({ name, ok, ...(d ? { detail: d } : {}) });
    log(`  E11 ${ok ? "ok" : "FAILED"}: ${name}${d ? ` (${d})` : ""}`);
    return ok;
  };

  const fund = await devnetFunder(rpcUrl, need("FM_FUNDER_KEY"));
  const gate = await rpcGate(rpcUrl);
  const work = resolve(".work-e11");
  mkdirSync(work, { recursive: true });
  const root = mkdtempSync(join(work, "run-"));
  let evm: EvmAdapter | null = null;
  let keys: { owner: ChainKey; anchor: ChainKey } | null = null;
  try {
    const inst = await Instance.create({
      root, name: "E11 Instance (forced inclusion)", agentRole: "field-agent", dataTypes: ["water-readings"],
      connect: async (k) => {
        keys = k;
        await fund(k.owner.address);
        await fund(k.anchor.address);
        evm = await EvmAdapter.connect({
          rpcUrl: gate.url, registry, anchor, privateKeys: [k.owner.privateKey, k.anchor.privateKey], pollingIntervalMs: 200,
        });
        return evm;
      },
    });
    if (!evm || !keys) throw new Error("e11: the instance did not connect");
    const chain: EvmAdapter = evm;
    const anchorKey = (keys as { anchor: ChainKey }).anchor;
    r.instance_id = inst.id;
    r.anchor_key = anchorKey.address;
    for (let i = 0; i < TRACES; i++) {
      inst.record({
        actor_did: inst.agentDid, actor_kind: "agent", action: "log-reading",
        subject_hash: hashCanonical({ simulated: true, e11_reading: i, data_label: DATA_LABEL }),
        policy: { gate: "allow", rule: "allowed" }, approval: { required: false, approver_did: null, approval_hash: null },
      });
    }
    const traces = inst.traces.rows().slice(-TRACES);

    // ---- 1-2: the sequencer (our gate) ignores the anchor key; the normal L2 tx must not land.
    gate.ignoreSender(anchorKey.address);
    const nonce0 = await l2Nonce(l2, anchorKey.address);
    log(`  E11: the gate ignores anchor key ${anchorKey.address}; sending the batch the normal way (waits for the receipt timeout)`);
    const normal = await inst.anchor();
    r.batch_id = normal?.batchId ?? null;
    r.ignored_l2_tx = gate.ignored[0] ?? null;
    await check("the normal L2 anchor tx was sent and ignored by the sequencer (gate)", () =>
      gate.ignored.length === 1 && normal !== null && normal.anchored === false, () => `ignored ${gate.ignored.length}, anchored ${normal?.anchored}`);
    await check("negative: the ignored tx never reached L2 (no tx, no receipt, nonce unchanged, no anchor)", async () =>
      r.ignored_l2_tx !== null && !(await l2KnowsTx(l2, r.ignored_l2_tx)) && (await l2Nonce(l2, anchorKey.address)) === nonce0
      && (await chain.getAnchor(inst.id, r.batch_id!)) === null);
    await check("the batch stays queued on the instance's disk", () =>
      inst.anchoring.queued().map((b) => b.batch_id).join(",") === r.batch_id);

    // ---- 3: the same call as a deposit through L1, from the anchor key's own L1 address.
    const b = inst.anchoring.queued()[0]!;
    const call = await chain.anchorBatchCall({ instanceId: b.instance_id, batchId: b.batch_id, root: b.root, count: b.leaves.length });
    const est = Number(BigInt(String(await l2("eth_estimateGas", [{ from: anchorKey.address, to: call.to, data: call.data }]))));
    const gasLimit = Math.max(200_000, Math.ceil(est * 1.5) + 50_000);
    await fundOnDevnetL1(l1Url, need("FM_L1_FUNDER_KEY"), anchorKey.address);
    const t0 = Date.now();
    const dep = await sendDeposit({ l1RpcUrl: l1Url, portal: rollup.portal, senderKey: anchorKey.privateKey, to: call.to, data: call.data, gasLimit });
    r.deposit = dep;
    log(`  E11: deposit tx ${dep.l1_tx} in L1 block ${dep.l1_block} (portal ${rollup.portal}, gas limit ${gasLimit})`);
    await check("the deposit's L2 sender is the anchor key itself (EOA, not aliased) and the target is AuditAnchor", () =>
      dep.l2_from.toLowerCase() === anchorKey.address.toLowerCase() && dep.l2_to.toLowerCase() === call.to.toLowerCase());

    // ---- 4: it lands on L2 within the sequencing window, and the batch verifies.
    let rec = await chain.getAnchor(inst.id, b.batch_id);
    while (!rec && Date.now() - t0 < E11_LANDING_WAIT_MS) {
      await sleep(2_000);
      rec = await chain.getAnchor(inst.id, b.batch_id);
    }
    const seconds = Math.round((Date.now() - t0) / 1000);
    await check(`the anchor is on L2 (within ${E11_LANDING_WAIT_MS / 1000} s)`, () => rec !== null && rec.root === b.root && rec.count === b.leaves.length);
    if (rec) {
      const landing = await findDepositInBlock(l2, rec.block, { from: anchorKey.address, to: call.to, data: call.data });
      const ref = await chain.blockRef(rec.block);
      const origin = ref.l1?.number ?? -1;
      if (landing) r.landing = { ...landing, l1_origin: origin, l1_blocks_after_deposit: origin - dep.l1_block, seconds };
      await check("it landed as a deposit tx (type 0x7e) from the anchor key, status success", () =>
        landing !== null && landing.status === "success");
      await check(`within the sequencing window: L1 origin - deposit L1 block ≤ seq_window_size (${rollup.seqWindowSize})`, () =>
        origin >= dep.l1_block && origin - dep.l1_block <= rollup.seqWindowSize, () => `origin ${origin}, deposit block ${dep.l1_block}`);
    }
    await check("the ignored L2 tx still never landed", async () => r.ignored_l2_tx !== null && !(await l2KnowsTx(l2, r.ignored_l2_tx)));

    // The instance sees its batch on-chain (a flush finds the exact batch already there: no second anchor) and every
    // trace of it verifies against the root the deposit put on-chain.
    gate.ignoreSender(null);
    const f = await inst.anchoring.flush();
    await check("the instance's queue takes the deposited batch as anchored (already on-chain, no second tx)", () => {
      const line = inst.anchoring.queueLines().find((l) => l.event === "anchored" && l.batch_id === b.batch_id);
      return f.anchored.join(",") === b.batch_id && f.queued.length === 0 && line?.event === "anchored" && line.tx === "already-on-chain";
    });
    await check(`all ${TRACES} traces of the batch verify on-chain (verifyTraceOnChain)`, async () => {
      for (const t of traces) if (!(await inst.verifyTraceOnChain(t))) return false;
      return true;
    });
  } catch (e) {
    r.checks.push({ name: "run", ok: false, detail: clean(e instanceof Error ? e.message : String(e)) });
    log(`  E11 FAILED: run (${clean(e instanceof Error ? e.message : String(e))})`);
  } finally {
    await gate.close();
    rmSync(root, { recursive: true, force: true });
  }
  r.status = r.checks.length > 0 && r.checks.every((c) => c.ok) ? "passed" : "failed";
  return r;
}

/** The one result line. */
export function e11Line(r: E11Results): string {
  if (r.status !== "passed" || !r.deposit || !r.landing) {
    const bad = r.checks.filter((c) => !c.ok).map((c) => c.name);
    return `e11: FAILED (devnet): ${bad.join("; ") || "no result"}`;
  }
  const d = r.deposit;
  const l = r.landing;
  return `e11: passed (devnet): anchor tx of ${r.anchor_key} ignored by the sequencer (L2 tx ${r.ignored_l2_tx} never landed); `
    + `deposit through L1 tx ${d.l1_tx} (L1 block ${d.l1_block}) landed as deposit tx ${l.l2_tx} in L2 block ${l.l2_block}, `
    + `L1 origin ${l.l1_origin}: ${l.l1_blocks_after_deposit} L1 blocks after the deposit, window ${r.seq_window_size}; ${l.seconds} s; `
    + `batch ${r.batch_id} verifies`;
}

async function main(): Promise<number> {
  const r = await runE11(process.env, (l) => console.log(l));
  const dir = resolve(".work-e11");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `results-${r.l2_chain_id}.json`), `${JSON.stringify(r, null, 2)}\n`);
  console.log(e11Line(r));
  return r.status === "passed" ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then((code) => process.exit(code), (e: unknown) => {
    const m = e instanceof Error ? e.message : String(e);
    console.log(`e11: FAILED (devnet): ${/^(e11|forced-inclusion|l1-inclusion):/.test(m) ? m.split("\n")[0] : "error (details not shown)"}`);
    process.exit(1);
  });
}
