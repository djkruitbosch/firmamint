// FM-31 part 7: the E6 scan (scanRun) against a fake JSON-RPC server shaped like the provider in run 46245607842:
// it refuses an `address` list and any eth_getLogs range over 10 blocks with -32600. Local only (chain id 31337), no
// network, no key. SIMULATED / PROTOTYPE test data.
import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_SCAN_WINDOW, plainHex, scanRun } from "../src/adapter/chain-scan.js";

const REG = "0x1000000000000000000000000000000000000001";
const ANC = "0x2000000000000000000000000000000000000002";
const q = (n: number) => `0x${n.toString(16)}`;
const h32 = (n: number) => `0x${n.toString(16).padStart(64, "0")}`;

interface FakeLog { address: string; block: number; data: string }

function fakeRpc(logs: FakeLog[], o: { maxRange: number; refuseList: boolean; brokenAt?: number }) {
  const queries: { address: unknown; from: number; to: number }[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: number; method: string; params: unknown[] };
      const ok = (result: unknown) => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      const err = (code: number, message: string) => res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code, message } }));
      res.setHeader("content-type", "application/json");
      if (msg.method === "eth_chainId") return ok(q(31337));
      if (msg.method === "eth_blockNumber") return ok(q(140));
      if (msg.method === "eth_getLogs") {
        const f = msg.params[0] as { address: unknown; fromBlock: string; toBlock: string };
        const a = Number(BigInt(f.fromBlock)), b = Number(BigInt(f.toBlock));
        queries.push({ address: f.address, from: a, to: b });
        if (o.refuseList && Array.isArray(f.address)) return err(-32600, "invalid request");
        if (b - a + 1 > o.maxRange) return err(-32600, `block range over ${o.maxRange}`);
        if (o.brokenAt !== undefined && a <= o.brokenAt && o.brokenAt <= b) return err(-32603, "internal error");
        const want = String(f.address).toLowerCase();
        return ok(logs.map((l, i) => ({ ...l, i })).filter((l) => l.address === want && a <= l.block && l.block <= b).map((l) => ({
          address: l.address, topics: [h32(0xe0 + l.i)], data: l.data, blockNumber: q(l.block), blockHash: h32(l.block),
          transactionHash: h32(0x1000 + l.i), transactionIndex: "0x0", logIndex: q(l.i), removed: false,
        })));
      }
      if (msg.method === "eth_getTransactionByHash") {
        const hash = msg.params[0] as string;
        return ok({
          hash, input: "0xabcdef", blockNumber: q(101), blockHash: h32(101), from: REG, to: ANC, nonce: "0x0", gas: "0x5208",
          value: "0x0", type: "0x0", gasPrice: "0x1", transactionIndex: "0x0", v: "0x1b", r: h32(1), s: h32(2), chainId: q(31337),
        });
      }
      return err(-32601, `fake: ${msg.method}`);
    });
  });
  return { server, queries };
}

let open: Server | null = null;
afterEach(async () => { if (open) await new Promise((r) => open!.close(() => r(null))); open = null; });

async function listen(s: Server): Promise<string> {
  open = s;
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  return `http://127.0.0.1:${(s.address() as { port: number }).port}`;
}

const LOGS: FakeLog[] = [
  { address: REG, block: 101, data: "0x01" },
  { address: ANC, block: 103, data: "0x02" },
  { address: ANC, block: 117, data: `0x${plainHex("harvest-logs")}` }, // a plain test value (positive control)
  { address: REG, block: 139, data: "0x03" },
  { address: "0x3000000000000000000000000000000000000003", block: 110, data: "0x04" }, // another contract: not read
];

describe("scanRun against a provider with a 10-block eth_getLogs cap and no address lists (FM-31 part 7)", () => {
  it("reads both contracts one address at a time, in 10-block windows, and still finds a plain value", async () => {
    const f = fakeRpc(LOGS, { maxRange: 10, refuseList: true });
    const rpcUrl = await listen(f.server);
    const scan = await scanRun({ rpcUrl, registry: REG, anchor: ANC, fromBlock: 100, plain: ["harvest-logs", "not-there"] });
    expect(DEFAULT_SCAN_WINDOW).toBe(10);
    expect(scan).toMatchObject({ chain_id: 31337, from_block: 100, to_block: 140, txs: 4 });
    expect(scan.events.map((e) => [e.contract, e.block])).toEqual([
      ["InstanceRegistry", 101], ["AuditAnchor", 103], ["AuditAnchor", 117], ["InstanceRegistry", 139],
    ]);
    expect(scan.plain_hits).toEqual(["harvest-logs"]);
    expect(f.queries.some((x) => Array.isArray(x.address))).toBe(false);
    // per address: the whole chunk 100..140 (refused), then 100..109, ..., 140..140
    const reg = f.queries.filter((x) => x.address === REG).map((x) => [x.from, x.to]);
    expect(reg).toEqual([[100, 140], [100, 109], [110, 119], [120, 129], [130, 139], [140, 140]]);
  });

  it("uses one query per address and chunk where the provider allows the range", async () => {
    const f = fakeRpc(LOGS, { maxRange: Infinity, refuseList: true });
    const rpcUrl = await listen(f.server);
    const scan = await scanRun({ rpcUrl, registry: REG, anchor: ANC, fromBlock: 100, plain: [], chunk: 20 });
    expect(scan.events.length).toBe(4);
    expect(f.queries.map((x) => [x.address, x.from, x.to])).toEqual([
      [REG, 100, 119], [REG, 120, 139], [REG, 140, 140], [ANC, 100, 119], [ANC, 120, 139], [ANC, 140, 140],
    ]);
  });

  it("fails closed when a window fails, and refuses a window or chunk that is not a positive integer", async () => {
    const f = fakeRpc(LOGS, { maxRange: 10, refuseList: true, brokenAt: 125 });
    const rpcUrl = await listen(f.server);
    await expect(scanRun({ rpcUrl, registry: REG, anchor: ANC, fromBlock: 100, plain: [] })).rejects.toThrow();
    await expect(scanRun({ rpcUrl, registry: REG, anchor: ANC, fromBlock: 100, plain: [], window: 0 })).rejects.toThrow(/window 0 is not a positive integer/);
    await expect(scanRun({ rpcUrl, registry: REG, anchor: ANC, fromBlock: 100, plain: [], chunk: 1.5 })).rejects.toThrow(/chunk 1.5 is not a positive integer/);
  });
});
