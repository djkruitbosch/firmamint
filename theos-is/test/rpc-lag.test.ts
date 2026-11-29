// FM-32: EvmAdapter on a public, load-balanced, rate-limited RPC (what broke the first OP Sepolia milestone run,
// FM-24 run 45701296780). SIMULATED / PROTOTYPE: a fresh local Anvil (31337) behind two local stand-in proxies:
//   - a lagging proxy: right after a receipt, the next N reads are answered by a "backend" one block behind (old state
//     at "latest", "header not found" for the new block, a stale pending nonce);
//   - a 429 proxy: every request's first try gets HTTP 429.
// Every key is generated here, used on the throwaway Anvil only, never written anywhere.

import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { homedir } from "node:os";
import { join } from "node:path";
import { createPublicClient, createTestClient, createWalletClient, defineChain, http, parseEther, publicActions, zeroAddress, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { instanceRegistryAbi } from "../src/adapter/abi.js";
import {
  EvmAdapter, Instance, TraceStore, anchorPending, isLagError, newEvmSession, rateLimiter, runOnEvm, type EvmSession,
  type InstanceChainKeys,
} from "../src/index.js";
import { sampleDraft } from "./fixtures.js";

const REPO = join(import.meta.dirname, "..", "..");

function findAnvil(): string | null {
  for (const p of [...(process.env.PATH ?? "").split(":"), join(homedir(), ".foundry", "bin")]) {
    if (p && existsSync(join(p, "anvil"))) return join(p, "anvil");
  }
  return null;
}
const ANVIL = findAnvil();
if (!ANVIL && process.env.FM_REQUIRE_ANVIL === "1") throw new Error("FM_REQUIRE_ANVIL=1 but anvil is not installed");

function artifact(name: string): { abi: unknown[]; bytecode: Hex } {
  const f = join(REPO, "contracts", "out", `${name}.sol`, `${name}.json`);
  if (!existsSync(f)) {
    const r = spawnSync("forge", ["build"], { cwd: join(REPO, "contracts"), stdio: "inherit" });
    if (r.status !== 0) throw new Error("forge build failed (contracts/out missing)");
  }
  const j = JSON.parse(readFileSync(f, "utf8"));
  return { abi: j.abi, bytecode: j.bytecode.object as Hex };
}

type Rpc = { jsonrpc: "2.0"; id: number; method: string; params?: unknown[] };

/** A local JSON-RPC proxy; `handle` answers a request or returns undefined to forward it unchanged. */
async function proxy(target: string, handle: (r: Rpc, forward: (r: Rpc) => Promise<unknown>) => Promise<{ status?: number; body: unknown } | undefined>) {
  const forward = async (r: Rpc) => (await fetch(target, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(r),
  })).json();
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", async () => {
      const r = JSON.parse(raw) as Rpc;
      const out: { status?: number; body: unknown } = (await handle(r, forward)) ?? { body: await forward(r) };
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const a = server.address();
  return { url: `http://127.0.0.1:${typeof a === "object" && a ? a.port : 0}`, close: () => server.close() };
}

/** Which param holds the block tag, per read method. */
const BLOCK_PARAM: Record<string, number> = {
  eth_call: 1, eth_estimateGas: 1, eth_getTransactionCount: 1, eth_getCode: 1, eth_getBalance: 1, eth_getStorageAt: 2,
  eth_getBlockByNumber: 0,
};

/**
 * The lagging "load balancer": after a receipt is first seen, the next `reads` read requests go to a backend whose
 * head is the block before that receipt's.
 */
async function lagProxy(target: string, reads: number) {
  let left = 0;
  let head = 0n;
  const seen = new Set<string>();
  const stats = { lagged: 0, headerNotFound: 0, staleLatest: 0 };
  const p = await proxy(target, async (r, forward) => {
    const ok = (result: unknown) => ({ body: { jsonrpc: "2.0", id: r.id, result } });
    if (r.method === "eth_getTransactionReceipt") {
      const res = (await forward(r)) as { result: { transactionHash: string; blockNumber: string } | null };
      if (res.result && !seen.has(res.result.transactionHash)) {
        seen.add(res.result.transactionHash);
        head = BigInt(res.result.blockNumber) - 1n;
        left = reads;
      }
      return { body: res };
    }
    if (left <= 0) return undefined;
    const params = [...(r.params ?? [])];
    if (r.method === "eth_blockNumber") {
      left--, stats.lagged++;
      return ok(`0x${head.toString(16)}`);
    }
    if (r.method === "eth_getLogs") {
      left--, stats.lagged++;
      const f = { ...(params[0] as Record<string, string>) };
      if (f.fromBlock && f.fromBlock.startsWith("0x") && BigInt(f.fromBlock) > head) return ok([]);
      if (!f.toBlock || !f.toBlock.startsWith("0x") || BigInt(f.toBlock) > head) f.toBlock = `0x${head.toString(16)}`;
      return { body: await forward({ ...r, params: [f] }) };
    }
    const i = BLOCK_PARAM[r.method];
    if (i === undefined) return undefined;
    left--, stats.lagged++;
    const tag = params[i];
    if (typeof tag === "string" && tag.startsWith("0x")) {
      if (BigInt(tag) > head) {
        stats.headerNotFound++;
        return { body: { jsonrpc: "2.0", id: r.id, error: { code: -32000, message: "header not found" } } };
      }
      return undefined;
    }
    stats.staleLatest++;
    while (params.length < i) params.push(undefined);
    params[i] = `0x${head.toString(16)}`;
    return { body: await forward({ ...r, params }) };
  });
  return { ...p, stats };
}

/** Every request's first try gets HTTP 429 (counted by JSON-RPC method + params). */
async function rateLimitProxy(target: string) {
  const tried = new Set<string>();
  const stats = { refused: 0 };
  const p = await proxy(target, async (r) => {
    const key = `${r.method} ${JSON.stringify(r.params ?? [])}`;
    if (tried.has(key)) {
      tried.delete(key);
      return undefined;
    }
    tried.add(key);
    stats.refused++;
    return { status: 429, body: { jsonrpc: "2.0", id: r.id, error: { code: 429, message: "Too Many Requests" } } };
  });
  return { ...p, stats };
}

describe("FM-32 helpers (no Anvil needed)", () => {
  it("isLagError knows the backends' 'block not there yet' answers and nothing else", () => {
    for (const m of ["header not found", "unknown block", "Block at number \"0x10\" could not be found.", "requested block 0x10 is ahead of head"]) {
      expect(isLagError(new Error(m))).toBe(true);
      expect(isLagError({ message: "RPC failed", cause: { details: m } })).toBe(true);
    }
    for (const m of ["execution reverted: UnknownInstance()", "nonce too low", "Too Many Requests"]) expect(isLagError(new Error(m))).toBe(false);
  });

  it("rateLimiter spaces calls to at most N per second", async () => {
    const lim = rateLimiter(20);
    const t0 = Date.now();
    for (let i = 0; i < 6; i++) await lim.take();
    expect(Date.now() - t0).toBeGreaterThanOrEqual(5 * 50 - 10);
    expect(() => rateLimiter(0)).toThrow();
  });
});

describe.skipIf(!ANVIL)("FM-32: EvmAdapter on a lagging, rate-limited RPC (Anvil 31337 behind local proxies)", () => {
  const anvilChain = defineChain({
    id: 31337, name: "anvil", nativeCurrency: { name: "test ether", symbol: "tETH", decimals: 18 },
    rpcUrls: { default: { http: ["http://127.0.0.1"] } }, testnet: true,
  });
  let proc: ChildProcess;
  let rpcUrl: string;
  let registry: Hex;
  let anchor: Hex;
  let fromBlock: number;
  let fund: (a: string) => Promise<void>;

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
    fund = async (a) => test.setBalance({ address: a as Hex, value: parseEther("10") });
    const deployerKey = generatePrivateKey();
    await fund(privateKeyToAccount(deployerKey).address);
    const wallet = createWalletClient({ account: privateKeyToAccount(deployerKey), chain: anvilChain, transport: http(rpcUrl) })
      .extend(publicActions);
    const reg = artifact("InstanceRegistry");
    const anc = artifact("AuditAnchor");
    const r1 = await wallet.waitForTransactionReceipt({ hash: await wallet.deployContract({ abi: reg.abi, bytecode: reg.bytecode }), pollingInterval: 20 });
    const r2 = await wallet.waitForTransactionReceipt({
      hash: await wallet.deployContract({ abi: anc.abi, bytecode: anc.bytecode, args: [r1.contractAddress!] }), pollingInterval: 20,
    });
    registry = r1.contractAddress!;
    anchor = r2.contractAddress!;
    fromBlock = Number(r1.blockNumber);
  }, 120_000);

  afterAll(() => {
    proc?.kill();
  });

  const connectVia = (url: string, session: EvmSession, extra: Partial<Parameters<typeof EvmAdapter.connect>[0]> = {}) =>
    async (k: InstanceChainKeys) => {
      for (const x of [k.owner, k.anchor]) await fund(x.address);
      return EvmAdapter.connect({
        rpcUrl: url, registry, anchor, privateKeys: [k.owner.privateKey, k.anchor.privateKey], fromBlock,
        pollingIntervalMs: 20, session, lagRetries: 10, lagDelayMs: 10, retryDelayMs: 10, ...extra,
      });
    };

  it("read-after-write: a backend one block behind right after each receipt; register then setManifest works", async () => {
    const lag = await lagProxy(rpcUrl, 6);
    try {
      const session = newEvmSession();
      const anchorKey = privateKeyToAccount(generatePrivateKey()).address;
      const ownerKey = generatePrivateKey();
      const o2 = privateKeyToAccount(ownerKey);
      await fund(o2.address);
      const chain = await EvmAdapter.connect({
        rpcUrl: lag.url, registry, anchor, privateKeys: [ownerKey], fromBlock, pollingIntervalMs: 20, session,
        lagRetries: 10, lagDelayMs: 10,
      });
      const { instanceId, block } = await chain.registerInstance(o2.address, { salt: "fm-32 lag (SIMULATED)", anchorKey });
      // The proxy really lags: a plain read at "latest" right after the receipt still sees no owner (the FM-24 failure).
      const plain = createPublicClient({ transport: http(lag.url) });
      const before = lag.stats.staleLatest;
      const logs = await plain.getContractEvents({ address: registry, abi: instanceRegistryAbi, eventName: "InstanceRegistered", fromBlock: BigInt(block) });
      expect(logs).toHaveLength(0);
      const owner0 = await plain.readContract({
        address: registry, abi: instanceRegistryAbi, functionName: "ownerOf", args: [session.registered.get(instanceId)!],
      });
      expect(owner0).toBe(zeroAddress);
      expect(lag.stats.staleLatest).toBeGreaterThan(before);
      // A second write right after the first: the adapter reads at its receipt's block and waits out "header not found".
      const hash = `0x${"ab".repeat(32)}` as const;
      await chain.setManifest(o2.address, { instanceId, manifestHash: hash, version: "1.0.0" });
      expect(lag.stats.headerNotFound).toBeGreaterThan(0);
      const rec = await chain.getInstance(instanceId);
      expect(rec).toMatchObject({ owner: o2.address, manifestHash: hash, manifestVersion: "1.0.0" });
    } finally {
      lag.close();
    }
  }, 60_000);

  it("step 1 on the lagging RPC: two instances, own adapters, one session; each sees the other's writes", async () => {
    const lag = await lagProxy(rpcUrl, 3);
    const root = mkdtempSync(join(import.meta.dirname, "..", ".work-instances-"));
    try {
      const session = newEvmSession();
      const connect = connectVia(lag.url, session);
      const a = await Instance.create({ root, connect, name: "Lag A (SIMULATED)", agentRole: "steward-agent", dataTypes: ["readings"] });
      const b = await Instance.create({ root, connect, name: "Lag B (SIMULATED)", agentRole: "steward-agent", dataTypes: ["readings"] });
      expect(await a.verifyOnChain()).toBe(true);
      expect(await b.verifyOnChain()).toBe(true);
      expect((await b.chain.getInstance(a.id))?.owner).toBe(a.owner);
      await expect(a.chain.setManifest(a.owner, { instanceId: b.id, manifestHash: a.manifestHash, version: "9.9.9" }))
        .rejects.toMatchObject({ code: "NotOwner" });
      expect(lag.stats.lagged).toBeGreaterThan(0);
    } finally {
      lag.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("429 on every first try: the retry with backoff carries register, setManifest and reads through", async () => {
    const rl = await rateLimitProxy(rpcUrl);
    const root = mkdtempSync(join(import.meta.dirname, "..", ".work-instances-"));
    try {
      const connect = connectVia(rl.url, newEvmSession({ maxRequestsPerSecond: 200 }));
      const a = await Instance.create({ root, connect, name: "429 A (SIMULATED)", agentRole: "steward-agent", dataTypes: ["readings"] });
      expect(await a.verifyOnChain()).toBe(true);
      expect(rl.stats.refused).toBeGreaterThan(5);
      // Control: without retries the same RPC fails.
      await expect(EvmAdapter.connect({ rpcUrl: rl.url, registry, anchor, privateKeys: [], retryCount: 0 })).rejects.toThrow();
    } finally {
      rl.close();
      rmSync(root, { recursive: true, force: true });
    }
  }, 60_000);

  it("verifying many traces reads each batch's anchor once (E3: 12 batches, not 96 traces)", async () => {
    const ownerKey = generatePrivateKey();
    const anchorK = generatePrivateKey();
    for (const k of [ownerKey, anchorK]) await fund(privateKeyToAccount(k).address);
    const writer = await EvmAdapter.connect({ rpcUrl, registry, anchor, privateKeys: [ownerKey, anchorK], fromBlock, pollingIntervalMs: 20 });
    const ak = privateKeyToAccount(anchorK).address;
    const { instanceId } = await writer.registerInstance(privateKeyToAccount(ownerKey).address, { salt: "fm-32 anchors (SIMULATED)", anchorKey: ak });
    const store = new TraceStore(instanceId);
    for (let batch = 1; batch <= 3; batch++) {
      for (let i = 0; i < 4; i++) store.append(sampleDraft(batch * 10 + i));
      await anchorPending(store, writer, ak, String(batch));
    }
    const session = newEvmSession();
    const reader = await EvmAdapter.connect({ rpcUrl, registry, anchor, privateKeys: [], fromBlock, pollingIntervalMs: 20, session });
    for (const row of store.rows()) expect(await reader.verifyTrace(store.get(row.trace_id)!, store.attestation(row.trace_id)!)).toBe(true);
    expect(store.rows()).toHaveLength(12);
    expect(session.anchorReads).toBe(3);
  }, 60_000);

  it("a run that fails in step 1 still names its chain (results-evm-31337, not -1)", async () => {
    // Its own root, so the milestone tests' "no work dir left in theos-is/" check never sees this run's.
    const root = mkdtempSync(join(import.meta.dirname, "..", ".work-instances-"));
    const r = await runOnEvm({
      root, rpcUrl, registry, anchor, fromBlock, e3: false, pollingIntervalMs: 20,
      fund: async () => { throw new Error("SIMULATED funding failure"); },
    }).finally(() => rmSync(root, { recursive: true, force: true }));
    expect(r.passed).toBe(false);
    expect(r.steps[0]?.status).toBe("failed");
    expect(r.chain_id).toBe(31337);
  }, 60_000);
});
