// EvmAdapter (FM-15): the shared ChainAdapter suite on a fresh Anvil (chain 31337) with FM-4/FM-11's contracts,
// plus the chain-id guard. SIMULATED / PROTOTYPE: every key is generated here, used once on a throwaway local Anvil
// and never written anywhere; Anvil balances are set with anvil_setBalance (test ether, no value).
//
// Needs `anvil` and the contracts' forge build (contracts/out). Without anvil the Anvil part is skipped, unless
// FM_REQUIRE_ANVIL=1 (pr-check sets it), then it fails.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createTestClient, createWalletClient, defineChain, http, parseEther, publicActions, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditAnchorAbi, instanceRegistryAbi } from "../src/adapter/abi.js";
import {
  EvmAdapter, Instance, TraceStore, anchorPending, compareRuns, runOnEvm, runOnLocal, summaryLines, type InstanceChainKeys,
} from "../src/index.js";
import { ACTORS, adapterSuite, type ActorName } from "./adapter-suite.js";
import { sampleDraft } from "./fixtures.js";
import { instanceSuite } from "./instance-suite.js";

const REPO = join(import.meta.dirname, "..", "..");
const OUT = join(REPO, "contracts", "out");

function findAnvil(): string | null {
  for (const p of [...(process.env.PATH ?? "").split(":"), join(homedir(), ".foundry", "bin")]) {
    if (p && existsSync(join(p, "anvil"))) return join(p, "anvil");
  }
  return null;
}

const ANVIL = findAnvil();
if (!ANVIL && process.env.FM_REQUIRE_ANVIL === "1") throw new Error("FM_REQUIRE_ANVIL=1 but anvil is not installed");

function artifact(name: string): { abi: unknown[]; bytecode: Hex } {
  const f = join(OUT, `${name}.sol`, `${name}.json`);
  if (!existsSync(f)) {
    const r = spawnSync("forge", ["build"], { cwd: join(REPO, "contracts"), stdio: "inherit" });
    if (r.status !== 0) throw new Error("forge build failed (contracts/out missing)");
  }
  const j = JSON.parse(readFileSync(f, "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
}

describe.skipIf(!ANVIL)("EvmAdapter on Anvil (31337)", () => {
  const anvilChain = defineChain({
    id: 31337, name: "anvil", nativeCurrency: { name: "test ether", symbol: "tETH", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1"] } }, testnet: true,
  });
  let proc: ChildProcess;
  let rpcUrl: string;
  let fund: (address: Hex) => Promise<void>;
  // Fresh throwaway keys, only in memory: one deployer, one per actor name.
  const deployerKey = generatePrivateKey();
  const keys = new Map<ActorName, Hex>(ACTORS.map((n) => [n, generatePrivateKey()]));
  const address = (n: ActorName) => privateKeyToAccount(keys.get(n)!).address;

  beforeAll(async () => {
    const port = 20000 + Math.floor(Math.random() * 20000);
    rpcUrl = `http://127.0.0.1:${port}`;
    proc = spawn(ANVIL!, ["--port", String(port), "--chain-id", "31337", "--silent"], { stdio: "ignore" });
    const test = createTestClient({ mode: "anvil", chain: anvilChain, transport: http(rpcUrl) }).extend(publicActions);
    for (let i = 0; ; i++) {
      try {
        if ((await test.getChainId()) === 31337) break;
      } catch {
        if (i > 100) throw new Error("anvil did not start");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    fund = async (address) => test.setBalance({ address, value: parseEther("10") });
    for (const k of [deployerKey, ...keys.values()]) await fund(privateKeyToAccount(k).address);
    artifact("InstanceRegistry");
  }, 120_000);

  afterAll(() => {
    proc?.kill();
  });

  /** Deploy InstanceRegistry + AuditAnchor (as Deploy.s.sol does) and connect an adapter with all actor keys. */
  async function fresh(): Promise<EvmAdapter> {
    const wallet = createWalletClient({
      account: privateKeyToAccount(deployerKey), chain: anvilChain, transport: http(rpcUrl),
    }).extend(publicActions);
    const reg = artifact("InstanceRegistry");
    const anc = artifact("AuditAnchor");
    const h1 = await wallet.deployContract({ abi: reg.abi, bytecode: reg.bytecode });
    const r1 = await wallet.waitForTransactionReceipt({ hash: h1, pollingInterval: 20 });
    const h2 = await wallet.deployContract({ abi: anc.abi, bytecode: anc.bytecode, args: [r1.contractAddress!] });
    const r2 = await wallet.waitForTransactionReceipt({ hash: h2, pollingInterval: 20 });
    return EvmAdapter.connect({
      rpcUrl, registry: r1.contractAddress!, anchor: r2.contractAddress!, privateKeys: [...keys.values()],
      fromBlock: Number(r1.blockNumber), pollingIntervalMs: 20,
    });
  }

  adapterSuite("EvmAdapter (Anvil)", async () => ({ chain: await fresh(), who: address }));

  // FM-16: two instances on one fresh pair of contracts; each instance gets its own adapter holding only its own
  // two keys (test ether from anvil_setBalance), so A can't even send as B.
  instanceSuite("EvmAdapter (Anvil)", async () => {
    const base = await fresh();
    return {
      connect: async ({ owner, anchor, previousOwner }) => {
        for (const k of [owner, anchor]) await fund(k.address as Hex);
        return EvmAdapter.connect({
          rpcUrl, registry: base.registry, anchor: base.anchor,
          privateKeys: [owner.privateKey, anchor.privateKey, ...(previousOwner ? [previousOwner.privateKey] : [])],
          pollingIntervalMs: 20,
        });
      },
    };
  });

  it("an instance's adapter can't send for another instance's owner (FM-16)", async () => {
    const base = await fresh();
    const connect = async (k: InstanceChainKeys) => {
      for (const x of [k.owner, k.anchor]) await fund(x.address as Hex);
      return EvmAdapter.connect({
        rpcUrl, registry: base.registry, anchor: base.anchor, privateKeys: [k.owner.privateKey, k.anchor.privateKey],
        pollingIntervalMs: 20,
      });
    };
    const root = mkdtempSync(join(import.meta.dirname, "..", ".work-instances-"));
    try {
      const a = await Instance.create({ root, connect, name: "A", agentRole: "steward-agent", dataTypes: ["readings"] });
      const b = await Instance.create({ root, connect, name: "B", agentRole: "steward-agent", dataTypes: ["readings"] });
      await expect(b.chain.setManifest(a.owner, { instanceId: a.id, manifestHash: a.manifestHash, version: "2.0.0" }))
        .rejects.toThrow(/no private key for caller/);
      expect(await a.verifyOnChain()).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("talks to chain 31337 and refuses a caller it has no key for", async () => {
    const chain = await fresh();
    expect(chain.chainId).toBe(31337);
    const stranger = privateKeyToAccount(generatePrivateKey()).address;
    await expect(chain.registerInstance(stranger, { salt: "s (SIMULATED)", anchorKey: address("k") }))
      .rejects.toThrow(/no private key for caller/);
    await expect(chain.registerInstance("not-an-address", { salt: "s", anchorKey: address("k") }))
      .rejects.toThrow(/not an address/);
  });

  it("a fresh adapter on the same contracts finds instances, anchors and traces from the chain alone", async () => {
    const chain = await fresh();
    const { instanceId } = await chain.registerInstance(address("owner-a"), { salt: "restore (SIMULATED)", anchorKey: address("anchor-a") });
    const store = new TraceStore(instanceId);
    for (let i = 0; i < 3; i++) store.append(sampleDraft(i));
    await anchorPending(store, chain, address("anchor-a"), "1");
    // Second operator: no keys, nothing cached; only the RPC and the contract addresses.
    const reader = await EvmAdapter.connect({
      rpcUrl, registry: chain.registry, anchor: chain.anchor, privateKeys: [], pollingIntervalMs: 20,
    });
    expect((await reader.getInstance(instanceId))?.owner).toBe(address("owner-a"));
    for (const row of store.rows()) {
      expect(await reader.verifyTrace(store.get(row.trace_id)!, store.attestation(row.trace_id)!)).toBe(true);
    }
    expect((await reader.events()).map((e) => e.name)).toEqual(["InstanceRegistered", "BatchAnchored"]);
  });

  // FM-22: `npm run milestone` on Anvil, then the same run on LocalAdapter: same step results (E10).
  it("the milestone: 5/5 steps on EvmAdapter (Anvil), same results as LocalAdapter (E10)", async () => {
    const base = await fresh();
    // Its own git-ignored root, so test/milestone.test.ts's cleanup check never sees this run's work directory.
    const theos = join(import.meta.dirname, "..", ".work-test-evm-milestone");
    mkdirSync(theos, { recursive: true });
    // FM-33: the deployer owns this AuditAnchor, so the run also measures E9 level 2 (the contract pause) on Anvil.
    const evm = await runOnEvm({ root: theos, rpcUrl, registry: base.registry, anchor: base.anchor, pollingIntervalMs: 20, ownerKey: deployerKey });
    const local = await runOnLocal(theos);
    const same = compareRuns(evm, local);
    for (const l of summaryLines(evm)) console.log(`[FM-22 anvil] ${l}`);
    for (const s of evm.steps) expect(s.checks.filter((c) => !c.ok)).toEqual([]);
    expect(evm).toMatchObject({ adapter: "evm", chain_id: 31337, passed: true });
    expect(same).toBe(true);
    expect(evm.criteria).toEqual({
      E1: "passed", E2: "passed", E3: "passed", E4: "passed", E5: "passed", E7: "passed", E8: "passed", E9: "passed", E10: "passed",
    });
    expect(evm.e9_pause).toMatchObject({ status: "passed", refused_with: "IsPaused", left_paused: false });
    for (const t of Object.values(evm.e9_pause!.txs)) expect(t).toMatch(/^0x[0-9a-f]{64}$/);
    expect(await base.anchoringPaused()).toBe(false);
    expect((await base.events()).filter((x) => x.name === "Paused" || x.name === "Unpaused").map((x) => x.name)).toEqual(["Paused", "Unpaused"]);
    // A real chain: every bundled anchor receipt has its tx hash and L2 block hash (Anvil has no L1 origin).
    for (const a of evm.refs.b_anchors) expect(a).toMatchObject({ tx: expect.stringMatching(/^0x[0-9a-f]{64}$/), l2_block_hash: expect.stringMatching(/^0x/) });
    expect(JSON.stringify(evm)).not.toMatch(/private/i);
    // Both runs removed their work directories.
    expect(readdirSync(theos).filter((n) => n.startsWith(".work-milestone-"))).toEqual([]);
    rmSync(theos, { recursive: true, force: true });
  }, 120_000);

  it("the devnet funder refuses any chain but the local OP devnet L2 (2151908), and a malformed key", async () => {
    const { devnetFunder } = await import("../src/adapter/devnet.js");
    // A well-formed throwaway key (never funded, never used): the refusal comes from the chain id check.
    await expect(devnetFunder(rpcUrl, `0x${"11".repeat(32)}`)).rejects.toThrow(/chain id 31337 is not the local OP devnet/);
    await expect(devnetFunder(rpcUrl, "not-a-key")).rejects.toThrow(/value not shown/);
  });

  it("the RPC gate (E3) cuts the chain connection and restores it", async () => {
    const { rpcGate } = await import("../src/adapter/rpc-gate.js");
    const gate = await rpcGate(rpcUrl);
    const call = (u: string) => fetch(u, { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] }) }).then((r) => r.json() as Promise<{ result: string }>);
    expect((await call(gate.url)).result).toBe("0x7a69");
    await gate.down();
    await expect(call(gate.url)).rejects.toThrow();
    await gate.up();
    expect((await call(gate.url)).result).toBe("0x7a69");
    await gate.close();
  });

  // FM-24: the OP Sepolia funder and DJ's caps (0.002 per key, 0.01 per run, D-20261125-26).
  it("the OP Sepolia funder refuses any chain but 11155420 (here Anvil) before anything is signed", async () => {
    const { opSepoliaFunder } = await import("../src/adapter/op-sepolia.js");
    const pub = createTestClient({ mode: "anvil", chain: anvilChain, transport: http(rpcUrl) }).extend(publicActions);
    const before = await pub.getTransactionCount({ address: privateKeyToAccount(deployerKey).address });
    await expect(opSepoliaFunder(rpcUrl, deployerKey)).rejects.toThrow(/chain id 31337 is not 11155420; refused, nothing sent/);
    await expect(opSepoliaFunder(rpcUrl, "not-a-key")).rejects.toThrow(/value not shown/);
    expect(await pub.getTransactionCount({ address: privateKeyToAccount(deployerKey).address })).toBe(before);
  });

  // FM-51: the Arbitrum Sepolia funder, same caps as OP Sepolia.
  it("the Arbitrum Sepolia funder refuses any chain but 421614 (here Anvil) before anything is signed; same caps as OP Sepolia", async () => {
    const a = await import("../src/adapter/arbitrum-sepolia.js");
    const o = await import("../src/adapter/op-sepolia.js");
    expect([a.ARBITRUM_SEPOLIA_FUND_PER_KEY, a.ARBITRUM_SEPOLIA_MAX_PER_KEY, a.ARBITRUM_SEPOLIA_MAX_PER_RUN])
      .toEqual([o.OP_SEPOLIA_FUND_PER_KEY, o.OP_SEPOLIA_MAX_PER_KEY, o.OP_SEPOLIA_MAX_PER_RUN]);
    const pub = createTestClient({ mode: "anvil", chain: anvilChain, transport: http(rpcUrl) }).extend(publicActions);
    const before = await pub.getTransactionCount({ address: privateKeyToAccount(deployerKey).address });
    await expect(a.arbitrumSepoliaFunder(rpcUrl, deployerKey)).rejects.toThrow(/chain id 31337 is not 421614; refused, nothing sent/);
    await expect(a.arbitrumSepoliaFunder(rpcUrl, "not-a-key")).rejects.toThrow(/value not shown/);
    expect(await pub.getTransactionCount({ address: privateKeyToAccount(deployerKey).address })).toBe(before);
  });

  // FM-52: the Fuji funder, same caps as OP Sepolia.
  it("the Fuji funder refuses any chain but 43113 (here Anvil) before anything is signed; same caps as OP Sepolia", async () => {
    const f = await import("../src/adapter/fuji.js");
    const o = await import("../src/adapter/op-sepolia.js");
    expect([f.FUJI_FUND_PER_KEY, f.FUJI_MAX_PER_KEY, f.FUJI_MAX_PER_RUN])
      .toEqual([o.OP_SEPOLIA_FUND_PER_KEY, o.OP_SEPOLIA_MAX_PER_KEY, o.OP_SEPOLIA_MAX_PER_RUN]);
    const pub = createTestClient({ mode: "anvil", chain: anvilChain, transport: http(rpcUrl) }).extend(publicActions);
    const before = await pub.getTransactionCount({ address: privateKeyToAccount(deployerKey).address });
    await expect(f.fujiFunder(rpcUrl, deployerKey)).rejects.toThrow(/chain id 31337 is not 43113; refused, nothing sent/);
    await expect(f.fujiFunder(rpcUrl, "not-a-key")).rejects.toThrow(/value not shown/);
    expect(await pub.getTransactionCount({ address: privateKeyToAccount(deployerKey).address })).toBe(before);
  });

  it("a capped funder: once per key, refuses above the run cap before signing, records each tx", async () => {
    const { cappedFunder } = await import("../src/adapter/op-sepolia.js");
    const pub = createTestClient({ mode: "anvil", chain: anvilChain, transport: http(rpcUrl) }).extend(publicActions);
    const funderKey = generatePrivateKey();
    await fund(privateKeyToAccount(funderKey).address);
    await expect(cappedFunder({ rpcUrl, funderKey, chainId: 31337, perKey: parseEther("0.003"), maxPerKey: parseEther("0.002"), maxPerRun: parseEther("0.01") }))
      .rejects.toThrow(/above the cap/);
    await expect(cappedFunder({ rpcUrl, funderKey, chainId: 1337, perKey: 1n, maxPerKey: 1n, maxPerRun: 1n }))
      .rejects.toThrow(/not an allowed testnet/);
    const f = await cappedFunder({ rpcUrl, funderKey, chainId: 31337, perKey: parseEther("0.002"), maxPerKey: parseEther("0.002"), maxPerRun: parseEther("0.005") });
    const [x, y, z] = [0, 1, 2].map(() => privateKeyToAccount(generatePrivateKey()).address);
    await f.fund(x!);
    await f.fund(x!); // once per key
    await f.fund(y!);
    const nonce = await pub.getTransactionCount({ address: privateKeyToAccount(funderKey).address });
    await expect(f.fund(z!)).rejects.toThrow(/run cap .* reached .*refused, nothing sent/);
    expect(await pub.getTransactionCount({ address: privateKeyToAccount(funderKey).address })).toBe(nonce);
    expect(await pub.getBalance({ address: x! })).toBe(parseEther("0.002"));
    expect(await pub.getBalance({ address: z! })).toBe(0n);
    expect(f.total()).toBe(parseEther("0.004"));
    expect(f.fundings.map((g) => [g.address, g.wei])).toEqual([[x, parseEther("0.002").toString()], [y, parseEther("0.002").toString()]]);
    for (const g of f.fundings) expect(g.tx).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.stringify(f.fundings)).not.toContain(funderKey.slice(2));
  });

  it("the milestone fits DJ's caps (0.001 per key, at most 0.01 per run) and its events carry no plain test value (E6)", async () => {
    const { cappedFunder, OP_SEPOLIA_FUND_PER_KEY, OP_SEPOLIA_MAX_PER_KEY, OP_SEPOLIA_MAX_PER_RUN } = await import("../src/adapter/op-sepolia.js");
    const { scanRun, latestBlock, findPlain } = await import("../src/adapter/chain-scan.js");
    const { MILESTONE_PLAIN_VALUES } = await import("../src/milestone.js");
    // OP Sepolia's fees (measured 2026-11-25: base fee ~250 wei, eth_maxPriorityFeePerGas 0.001 gwei) on a second
    // Anvil: base fee 250 wei, and a small proxy that answers eth_maxPriorityFeePerGas like OP Sepolia (Anvil says
    // 1 gwei, 1000x more, which would make 0.001 per key look too little). OP Sepolia's L1 data fee is not modelled;
    // it is of the same order as the L2 fee there.
    const port = 20000 + Math.floor(Math.random() * 20000);
    const anvilUrl = `http://127.0.0.1:${port}`;
    const op = spawn(ANVIL!, ["--port", String(port), "--chain-id", "31337", "--silent", "--base-fee", "250", "--no-priority-fee"], { stdio: "ignore" });
    const proxy: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", async () => {
        const body = Buffer.concat(chunks).toString("utf8");
        const msg = JSON.parse(body) as { id: number; method: string };
        res.setHeader("content-type", "application/json");
        if (msg.method === "eth_maxPriorityFeePerGas") {
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: "0xf4240" }));
          return;
        }
        if (msg.method === "eth_fillTransaction") { // Anvil fills a 1 gwei tip; viem then estimates through the above
          res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }));
          return;
        }
        try {
          const r = await fetch(anvilUrl, { method: "POST", headers: { "content-type": "application/json" }, body });
          res.end(await r.text());
        } catch {
          res.statusCode = 502;
          res.end();
        }
      });
    });
    await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(proxy.address() as { port: number }).port}`;
    const t = createTestClient({ mode: "anvil", chain: anvilChain, transport: http(anvilUrl) }).extend(publicActions);
    for (let i = 0; ; i++) {
      try {
        if ((await t.getChainId()) === 31337) break;
      } catch {
        if (i > 100) throw new Error("anvil did not start");
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    const funderKey = generatePrivateKey();
    const deployer = generatePrivateKey();
    for (const k of [funderKey, deployer]) await t.setBalance({ address: privateKeyToAccount(k).address, value: parseEther("1") });
    const wallet = createWalletClient({ account: privateKeyToAccount(deployer), chain: anvilChain, transport: http(url) }).extend(publicActions);
    const reg = artifact("InstanceRegistry");
    const anc = artifact("AuditAnchor");
    const r1 = await wallet.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: reg.abi, bytecode: reg.bytecode }), pollingInterval: 20 });
    const r2 = await wallet.waitForTransactionReceipt({
      hash: await wallet.deployContract({ abi: anc.abi, bytecode: anc.bytecode, args: [r1.contractAddress!] }), pollingInterval: 20,
    });
    const base = { registry: r1.contractAddress!, anchor: r2.contractAddress! };
    const rpcUrl = url;
    // The OP Sepolia funder's numbers, on Anvil's chain id.
    const f = await cappedFunder({
      rpcUrl, funderKey, chainId: 31337, perKey: OP_SEPOLIA_FUND_PER_KEY, maxPerKey: OP_SEPOLIA_MAX_PER_KEY, maxPerRun: OP_SEPOLIA_MAX_PER_RUN,
    });
    const theos = join(import.meta.dirname, "..", ".work-test-evm-capped");
    mkdirSync(theos, { recursive: true });
    const start = await latestBlock(rpcUrl);
    const evm = await runOnEvm({ root: theos, rpcUrl, registry: base.registry, anchor: base.anchor, pollingIntervalMs: 20, fund: (a) => f.fund(a) });
    for (const s of evm.steps) expect(s.checks.filter((c) => !c.ok)).toEqual([]);
    expect(evm.passed).toBe(true);
    expect(evm.e3?.checks.filter((c) => !c.ok)).toEqual([]);
    expect(evm.criteria.E3).toBe("passed");
    expect(f.fundings.length).toBe(8);
    expect(f.total() <= OP_SEPOLIA_MAX_PER_RUN).toBe(true);
    const scan = await scanRun({ rpcUrl, registry: base.registry, anchor: base.anchor, fromBlock: start, plain: MILESTONE_PLAIN_VALUES, chunk: 50 });
    console.log(`[FM-24 anvil] events: ${JSON.stringify(scan.counts)}, ${scan.txs} txs, plain hits ${scan.plain_hits.length}`);
    expect(scan.plain_hits).toEqual([]);
    expect(scan.counts).toMatchObject({ InstanceRegistered: 3, ConsentGranted: 1, ConsentRevoked: 1 });
    expect(scan.counts.BatchAnchored).toBeGreaterThan(10);
    expect(scan.counts.InstanceOwnershipTransferred).toBeGreaterThanOrEqual(1);
    expect(scan.counts.unknown).toBeUndefined();
    // The scan does find a plain value when one is there (positive control).
    expect(findPlain([`0xdead${Buffer.from("harvest-logs").toString("hex")}beef`], MILESTONE_PLAIN_VALUES)).toEqual(["harvest-logs"]);
    // What the run spent: every fresh key still holds most of its 0.001.
    const left = await Promise.all(f.fundings.map((g) => t.getBalance({ address: g.address as Hex })));
    console.log(`[FM-24 anvil] lowest balance left of a funded key: ${left.reduce((a, b) => (a < b ? a : b))} wei of ${OP_SEPOLIA_FUND_PER_KEY}`);
    for (const b of left) expect(b > OP_SEPOLIA_FUND_PER_KEY / 2n).toBe(true);
    rmSync(theos, { recursive: true, force: true });
    proxy.close();
    op.kill();
  }, 180_000);

  it("the milestone's funder refuses a chain that is not a local Anvil", async () => {
    const { anvilFunder } = await import("../src/adapter/anvil.js");
    await expect(anvilFunder("http://127.0.0.1:9")).rejects.toThrow();
  });

  it("the committed ABIs (src/adapter/abi.ts) match forge's build", () => {
    expect(instanceRegistryAbi).toEqual(artifact("InstanceRegistry").abi);
    expect(auditAnchorAbi).toEqual(artifact("AuditAnchor").abi);
  });

  it("refuses an address that holds no contract", async () => {
    const nobody = privateKeyToAccount(generatePrivateKey()).address;
    await expect(EvmAdapter.connect({ rpcUrl, registry: nobody, anchor: nobody, privateKeys: [] }))
      .rejects.toThrow(/no contract/);
  });
});

describe("EvmAdapter chain-id guard (no Anvil needed)", () => {
  // A stand-in RPC on localhost that only answers eth_chainId with the id under test. Nothing is sent anywhere.
  let server: Server;
  let url: string;
  let answer = 0;
  beforeAll(async () => {
    server = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const { id } = JSON.parse(body) as { id: number };
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ jsonrpc: "2.0", id, result: `0x${answer.toString(16)}` }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const a = server.address();
    url = `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`;
  });
  afterAll(() => {
    server?.close();
  });

  const zero = "0x0000000000000000000000000000000000000001";
  for (const [id, what] of [[1, "Ethereum mainnet"], [10, "OP Mainnet"], [8453, "Base"], [1337, "an unknown chain"]] as const) {
    it(`refuses chain ${id} (${what})`, async () => {
      answer = id;
      await expect(EvmAdapter.connect({ rpcUrl: url, registry: zero, anchor: zero, privateKeys: [] }))
        .rejects.toThrow(/not an allowed testnet/);
    });
  }
});
