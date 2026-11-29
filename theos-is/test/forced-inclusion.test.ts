// FM-35 (E11): the censoring RPC gate and the L1 deposit helpers, without a chain. SIMULATED / PROTOTYPE: throwaway
// keys generated here, local HTTP stubs on 127.0.0.1 only, devnet / testnet chain ids only. The real run against the
// local OP devnet is `devnet/forced-inclusion.sh` in the op-devnet CI job.

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import {
  DEPOSIT_TX_TYPE, findDepositInBlock, readDepositRollup, requireDevnetPair, sendDeposit,
} from "../src/adapter/forced-inclusion.js";
import type { JsonRpc } from "../src/adapter/l1-inclusion.js";
import { censoredAnswer, rpcGate } from "../src/adapter/rpc-gate.js";
import { e11Line, type E11Results } from "../src/e11-run.js";

const DEVNET_L2 = 2151908;

async function signedTx(key: Hex, nonce = 0): Promise<Hex> {
  const acct = privateKeyToAccount(key);
  return acct.signTransaction({
    chainId: DEVNET_L2, type: "eip1559", nonce, to: "0x00000000000000000000000000000000000000aa", value: 0n, gas: 21_000n,
    maxFeePerGas: 2n, maxPriorityFeePerGas: 1n,
  });
}

const body = (method: string, params: unknown[], id: unknown = 7) => Buffer.from(JSON.stringify({ jsonrpc: "2.0", id, method, params }));

/** A stub upstream RPC that records every method it gets. */
async function stub(answer: (m: { method: string; params: unknown[]; id: unknown }) => unknown): Promise<{ url: string; seen: string[]; server: Server }> {
  const seen: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const m = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { method: string; params: unknown[]; id: unknown };
    seen.push(m.method);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result: answer(m) }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

const servers: Server[] = [];
afterEach(async () => {
  for (const s of servers.splice(0)) await new Promise<void>((ok) => s.close(() => ok()));
});

async function post(url: string, b: Buffer): Promise<{ result?: unknown; id?: unknown }> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: new Uint8Array(b) });
  return (await r.json()) as { result?: unknown; id?: unknown };
}

describe("censoredAnswer (FM-35)", () => {
  const keyA = generatePrivateKey();
  const keyB = generatePrivateKey();
  const a = privateKeyToAccount(keyA).address;

  it("answers a raw tx from the ignored sender with its hash, keeping the request id", async () => {
    const raw = await signedTx(keyA);
    const c = await censoredAnswer(body("eth_sendRawTransaction", [raw], 42), a.toLowerCase());
    expect(c).not.toBeNull();
    expect(c).not.toBe("drop");
    const { answer, hash } = c as { answer: string; hash: string };
    expect(hash).toBe(keccak256(raw));
    expect(JSON.parse(answer)).toEqual({ jsonrpc: "2.0", id: 42, result: keccak256(raw) });
  });

  it("lets everything else through: another sender, another method, a malformed body", async () => {
    expect(await censoredAnswer(body("eth_sendRawTransaction", [await signedTx(keyB)]), a)).toBeNull();
    expect(await censoredAnswer(body("eth_chainId", []), a)).toBeNull();
    expect(await censoredAnswer(body("eth_sendRawTransaction", ["0xzz"]), a)).toBeNull();
    expect(await censoredAnswer(Buffer.from("not json"), a)).toBeNull();
  });

  it("drops a batch request that carries an ignored tx", async () => {
    const raw = await signedTx(keyA);
    const batch = Buffer.from(JSON.stringify([
      { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] },
      { jsonrpc: "2.0", id: 2, method: "eth_sendRawTransaction", params: [raw] },
    ]));
    expect(await censoredAnswer(batch, a)).toBe("drop");
  });
});

describe("rpcGate.ignoreSender (FM-35)", () => {
  it("never forwards the ignored sender's tx, forwards the rest, and lists what it ignored", async () => {
    const keyA = generatePrivateKey();
    const keyB = generatePrivateKey();
    const up = await stub((m) => (m.method === "eth_chainId" ? `0x${DEVNET_L2.toString(16)}` : "0xforwarded"));
    servers.push(up.server);
    const gate = await rpcGate(up.url);
    try {
      expect(() => gate.ignoreSender("not-an-address")).toThrow(/not an address/);
      gate.ignoreSender(privateKeyToAccount(keyA).address);
      const rawA = await signedTx(keyA);
      const got = await post(gate.url, body("eth_sendRawTransaction", [rawA], 3));
      expect(got).toMatchObject({ id: 3, result: keccak256(rawA) });
      expect(up.seen).not.toContain("eth_sendRawTransaction");
      expect(gate.ignored).toEqual([keccak256(rawA)]);

      expect((await post(gate.url, body("eth_sendRawTransaction", [await signedTx(keyB)]))).result).toBe("0xforwarded");
      expect((await post(gate.url, body("eth_chainId", []))).result).toBe(`0x${DEVNET_L2.toString(16)}`);
      expect(up.seen).toEqual(["eth_sendRawTransaction", "eth_chainId"]);

      gate.ignoreSender(null);
      expect((await post(gate.url, body("eth_sendRawTransaction", [await signedTx(keyA, 1)]))).result).toBe("0xforwarded");
      expect(gate.ignored).toHaveLength(1);
    } finally {
      await gate.close();
    }
  });
});

describe("deposit helpers (FM-35): devnet only", () => {
  const rollupStub = (l1: number, l2: number): JsonRpc => async (method) => {
    expect(method).toBe("optimism_rollupConfig");
    return {
      l1_chain_id: l1, l2_chain_id: l2, seq_window_size: 3600,
      deposit_contract_address: "0x00000000000000000000000000000000000000Bb",
    };
  };

  it("reads the portal and the sequencing window from the devnet rollup config", async () => {
    const r = await readDepositRollup(rollupStub(3151908, 2151908));
    expect(r).toEqual({ portal: "0x00000000000000000000000000000000000000bb", seqWindowSize: 3600, l1ChainId: 3151908, l2ChainId: 2151908 });
  });

  it("refuses OP Sepolia and any pair but the local devnet's", async () => {
    await expect(readDepositRollup(rollupStub(11155111, 11155420))).rejects.toThrow(/not the local OP devnet.*refused, nothing sent/);
    expect(() => requireDevnetPair(3151908, 11155420)).toThrow(/refused/);
    expect(() => requireDevnetPair(31337, 2151908)).toThrow(/refused/);
    expect(() => requireDevnetPair(3151908, 2151908)).not.toThrow();
  });

  it("sendDeposit refuses an L1 that is not the devnet's before signing anything", async () => {
    const up = await stub((m) => (m.method === "eth_chainId" ? `0x${(11155111).toString(16)}` : null));
    servers.push(up.server);
    await expect(sendDeposit({
      l1RpcUrl: up.url, portal: "0x00000000000000000000000000000000000000bb", senderKey: generatePrivateKey(),
      to: "0x00000000000000000000000000000000000000aa", data: "0x1234", gasLimit: 200_000,
    })).rejects.toThrow(/not the local OP devnet L1.*nothing sent/);
    expect(up.seen.every((m) => m === "eth_chainId")).toBe(true);
  });

  it("sendDeposit refuses a malformed key without showing it", async () => {
    await expect(sendDeposit({
      l1RpcUrl: "http://127.0.0.1:1", portal: "0x00000000000000000000000000000000000000bb", senderKey: "0xsecret",
      to: "0x00000000000000000000000000000000000000aa", data: "0x", gasLimit: 200_000,
    })).rejects.toThrow(/value not shown/);
  });

  it("findDepositInBlock finds only the deposit tx (0x7e) from the sender, to the target, with the calldata", async () => {
    const from = "0x00000000000000000000000000000000000000a1";
    const to = "0x00000000000000000000000000000000000000a2";
    const data = "0xabcdef" as Hex;
    const l2: JsonRpc = async (method, params) => {
      if (method === "eth_getBlockByNumber") {
        expect(params).toEqual(["0x3a", true]);
        return {
          transactions: [
            { hash: "0x01", type: "0x2", from, to, input: data },
            { hash: "0x02", type: DEPOSIT_TX_TYPE, from, to, input: "0xabcd00" },
            { hash: "0x03", type: DEPOSIT_TX_TYPE, from, to, input: data },
          ],
        };
      }
      if (method === "eth_getTransactionReceipt") return { status: "0x1" };
      throw new Error(method);
    };
    expect(await findDepositInBlock(l2, 58, { from, to, data })).toMatchObject({ l2_tx: "0x03", l2_block: 58, tx_type: "0x7e", status: "success" });
    expect(await findDepositInBlock(l2, 58, { from: to, to, data })).toBeNull();
  });
});

describe("e11Line (FM-35)", () => {
  it("names the failed checks", () => {
    const r = {
      status: "failed", deposit: null, landing: null,
      checks: [{ name: "a", ok: true }, { name: "the anchor is on L2", ok: false }],
    } as unknown as E11Results;
    expect(e11Line(r)).toBe("e11: FAILED (devnet): the anchor is on L2");
  });
});
