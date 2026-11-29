// FM-31 part 2: find the L1 batch inclusion block of an L2 block (src/adapter/l1-inclusion.ts) against a fake OP Stack
// devnet: fake L1 / L2 / op-node JSON-RPC and a fake beacon API, all in memory. SIMULATED / PROTOTYPE: devnet chain
// ids only (L1 3151908, L2 2151908), throwaway keys, made-up data; no network, nothing sent.

import { randomBytes } from "node:crypto";
import { brotliCompressSync, deflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { keccak256 } from "viem";
import {
  L1_BLOCK_PREDEPLOY, OP_SEPOLIA_ROLLUP, checkInclusionPayloads, findL1Inclusion, versionedHash,
  type BeaconGet, type InclusionEndpoints, type JsonRpc, type RollupInfo,
} from "../src/adapter/l1-inclusion.js";
import { KZG } from "micro-eth-signer/kzg.js";
import { trustedSetup } from "@paulmillr/trusted-setups/small-kzg.js";
import { keccak256Bytes } from "../src/keccak.js";
import { concatBytes } from "../src/rlp.js";
import { batchItem, batcherData, encodeBlob, frame, signedTxs, singularBatch, spanBatch } from "./batcher-encoders.js";

const L1 = 3151908;
const L2 = 2151908;
const GENESIS_L2_TIME = 1_700_000_000;
const BEACON_GENESIS = 1_600_000_000;
const INBOX = "0xff00000000000000000000000000000000215190";
const BATCHER = "0xd3f2c5afb2d76f5579f326b0cd7da5f5a4126c35";
const SYSCFG = "0x00000000000000000000000000000000005c0f1a";
const q = (n: number) => `0x${n.toString(16)}`;
const hx = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;
const h32 = () => hx(randomBytes(32));
const sel = (sig: string) => hx(keccak256Bytes(new TextEncoder().encode(sig)).subarray(0, 4));
const CONFIG_UPDATE = keccak256(new TextEncoder().encode("ConfigUpdate(uint256,uint8,bytes)")); // independent of the source: viem

interface FakeTx { hash: string; from: string; to: string; type: number; input: string; blobVersionedHashes?: string[] }
interface Sidecar { index: string; blob: string; kzg_commitment: string; kzg_proof: string }

/** A small fake devnet: L1 blocks with batcher txs (calldata and blobs), one L2 block with the anchor tx. */
async function fakeDevnet() {
  const txs = await signedTxs();
  const anchor = keccak256(txs[0]!);
  const l2Block = 10;
  const l2Time = GENESIS_L2_TIME + 2 * l2Block; // block time 2
  const l2Hash = h32();
  const chB = randomBytes(16);
  const chA = randomBytes(16);
  const chC = randomBytes(16);
  // Channel A (complete in L1 block 9): an earlier L2 block, singular batch.
  const dataA = deflateSync(batchItem(0, singularBatch(BigInt(l2Time - 2), 7n, [txs[3]!])));
  // Channel B: a span batch over L2 blocks 10 and 11 (anchor tx in block 10), split over two frames, brotli.
  const dataB = concatBytes([Uint8Array.of(1), brotliCompressSync(batchItem(1, spanBatch(BigInt(l2Time - GENESIS_L2_TIME), 8n, [false, false], [[txs[0]!], [txs[1]!]])))]);
  const cut = Math.floor(dataB.length / 2);
  // Channel C (complete in blob 0 of L1 block 11): unrelated later L2 block.
  const dataC = deflateSync(batchItem(0, singularBatch(BigInt(l2Time + 4), 8n, [txs[2]!])));

  const calldata9 = batcherData(frame(chA, 0, dataA, true), frame(chB, 0, dataB.subarray(0, cut), false));
  const blob0 = encodeBlob(batcherData(frame(chC, 0, dataC, true)));
  const blob1 = encodeBlob(batcherData(frame(chB, 1, dataB.subarray(cut), true)));
  const commit = () => hx(randomBytes(48));
  const sidecars11: Sidecar[] = [
    { index: "0", blob: hx(encodeBlob(randomBytes(100))), kzg_commitment: commit(), kzg_proof: hx(randomBytes(48)) }, // another tx's blob
    { index: "1", blob: hx(blob0), kzg_commitment: commit(), kzg_proof: hx(randomBytes(48)) },
    { index: "2", blob: hx(blob1), kzg_commitment: commit(), kzg_proof: hx(randomBytes(48)) },
  ];
  const l1Txs = new Map<number, FakeTx[]>([
    [9, [
      { hash: h32(), from: "0x1111111111111111111111111111111111111111", to: INBOX, type: 2, input: "0xdeadbeef" }, // not the batcher: ignored
      { hash: h32(), from: BATCHER, to: INBOX, type: 2, input: hx(calldata9) },
    ]],
    [11, [{ hash: h32(), from: BATCHER, to: INBOX, type: 3, input: "0x", blobVersionedHashes: [versionedHash(sidecars11[1]!.kzg_commitment), versionedHash(sidecars11[2]!.kzg_commitment)] }]],
    [12, [{ hash: h32(), from: BATCHER, to: INBOX, type: 2, input: hx(calldata9) }]], // resubmitted frames after completion: ignored
  ]);
  const l1Hashes = new Map<number, string>();
  const st = {
    safe: 12, currentL1: 15, l2ChainId: L2, l1ChainId: L1, l2RpcChainId: L2, rollupL1: L1, rollupL2: L2,
    l2Txs: [h32(), anchor] as string[], sidecars11, l1Txs, l1Calls: 0,
    // part 5 (no op-node): what the L1 SystemConfig / L2 predeploy / beacon answer.
    batcherAtEnd: BATCHER, inbox: INBOX, l2Genesis: GENESIS_L2_TIME, originHash: null as string | null,
    inboxGone: false, sysL2ChainId: L2 as number | null, callBrokenFor: null as string | null,
    sidecarsRefused: false, blobCalls: [] as string[], batcherTags: [] as string[],
    batcherUpdates: [] as unknown[], logQueries: [] as unknown[], logsMaxRange: Infinity, logsBrokenAt: null as number | null, blobSwap: null as { vh: string; blob: string } | null,
  };
  const l1: JsonRpc = async (m, p) => {
    if (m === "eth_chainId") return q(st.l1ChainId);
    if (m === "eth_blockNumber") return q(st.currentL1);
    if (m === "eth_call") {
      const c = p[0] as { to: string; data: string };
      expect(c.to).toBe(SYSCFG);
      if (st.callBrokenFor === c.data) throw new Error("l1-inclusion: eth_call: HTTP 503");
      if (c.data === sel("batchInbox()")) {
        // Part 7: an upgraded SystemConfig (optimism #21641) has no batchInbox(): the RPC answers a revert.
        if (st.inboxGone) throw new Error("l1-inclusion: eth_call: execution reverted");
        return `0x${"0".repeat(24)}${st.inbox.slice(2)}`;
      }
      if (c.data === sel("l2ChainId()")) {
        if (st.sysL2ChainId === null) throw new Error("l1-inclusion: eth_call: execution reverted");
        return `0x${st.sysL2ChainId.toString(16).padStart(64, "0")}`;
      }
      expect(c.data).toBe(sel("batcherHash()"));
      st.batcherTags.push(p[1] as string);
      const who = p[1] === "latest" || Number(BigInt(p[1] as string)) < 15 ? BATCHER : st.batcherAtEnd;
      return `0x${"0".repeat(24)}${who.slice(2)}`;
    }
    if (m === "eth_getBlockByNumber") {
      st.l1Calls++;
      const n = Number(BigInt(p[0] as string));
      if (!l1Hashes.has(n)) l1Hashes.set(n, h32());
      const list = (st.l1Txs.get(n) ?? []).map((t, i) => ({ ...t, transactionIndex: q(i), type: q(t.type) }));
      return { number: q(n), hash: l1Hashes.get(n), timestamp: q(BEACON_GENESIS + 6 * (n + 3)), transactions: list };
    }
    if (m === "eth_getLogs") {
      st.logQueries.push(p[0]);
      // Part 6 review fix: like a provider with a block-range cap (Alchemy free plan: 10 blocks).
      const f = p[0] as { fromBlock: string; toBlock: string };
      const a = Number(BigInt(f.fromBlock)), b = Number(BigInt(f.toBlock));
      if (b - a + 1 > st.logsMaxRange) throw new Error(`fake L1: eth_getLogs range ${b - a + 1} over ${st.logsMaxRange} blocks`);
      if (st.logsBrokenAt !== null && a <= st.logsBrokenAt && st.logsBrokenAt <= b) throw new Error("fake L1: eth_getLogs failed");
      return st.batcherUpdates.filter((u) => { const n = Number(BigInt((u as { blockNumber: string }).blockNumber)); return a <= n && n <= b; });
    }
    throw new Error(`fake L1: ${m}`);
  };
  const l2: JsonRpc = async (m, p) => {
    if (m === "eth_chainId") return q(st.l2RpcChainId);
    if (m === "eth_getBlockByNumber" && p[0] === "safe") return { number: q(st.safe) };
    if (m === "eth_getBlockByNumber" && p[0] === "0x0") return { number: "0x0", timestamp: q(st.l2Genesis) };
    if (m === "eth_getBlockByNumber" && Number(BigInt(p[0] as string)) === l2Block) return { number: q(l2Block), hash: l2Hash, timestamp: q(l2Time), transactions: st.l2Txs };
    if (m === "eth_call") {
      const c = p[0] as { to: string; data: string };
      expect(c.to).toBe(L1_BLOCK_PREDEPLOY);
      expect(p[1]).toBe(q(l2Block));
      if (c.data === sel("number()")) return `0x${(8).toString(16).padStart(64, "0")}`;
      if (!l1Hashes.has(8)) l1Hashes.set(8, h32());
      if (c.data === sel("hash()")) return st.originHash ?? l1Hashes.get(8);
    }
    throw new Error(`fake L2: ${m}`);
  };
  const opNode: JsonRpc = async (m) => {
    if (m === "optimism_rollupConfig") return {
      genesis: { l1: { number: 0, hash: h32() }, l2: { number: 0, hash: h32() }, l2_time: GENESIS_L2_TIME, system_config: { batcherAddr: BATCHER } },
      block_time: 2, seq_window_size: 20, channel_timeout: 5, l1_chain_id: st.rollupL1, l2_chain_id: st.rollupL2,
      batch_inbox_address: INBOX, l1_system_config_address: SYSCFG,
    };
    if (m === "optimism_outputAtBlock") return { blockRef: { number: l2Block, hash: l2Hash, l1origin: { number: 8, hash: h32() } } };
    if (m === "optimism_syncStatus") return { safe_l2: { number: st.safe }, current_l1: { number: st.currentL1 } };
    throw new Error(`fake op-node: ${m}`);
  };
  const beacon: BeaconGet = async (path) => {
    if (path === "/eth/v1/beacon/genesis") return { data: { genesis_time: String(BEACON_GENESIS) } };
    if (path === "/eth/v1/config/spec") return { data: { SECONDS_PER_SLOT: "6" } };
    if (path === `/eth/v1/beacon/blob_sidecars/${11 + 3}`) {
      if (st.sidecarsRefused) throw new Error("l1-inclusion: beacon /eth/v1/beacon/blob_sidecars: HTTP 400");
      return { data: st.sidecars11 };
    }
    if (path.startsWith(`/eth/v1/beacon/blobs/${11 + 3}?`)) {
      st.blobCalls.push(path);
      const want = new URLSearchParams(path.split("?")[1]).getAll("versioned_hashes");
      if (st.blobSwap && want.length === 1 && want[0] === st.blobSwap.vh) return { data: [st.blobSwap.blob] };
      return { data: st.sidecars11.filter((x) => want.includes(versionedHash(x.kzg_commitment))).map((x) => x.blob) };
    }
    throw new Error(`fake beacon: ${path}`);
  };
  const ep: InclusionEndpoints = { l1, l2, opNode, beacon };
  /** Swap channel B's first frame for one whose compression byte is unknown (a tampered frame). */
  const tamperB = () => {
    const bad = dataB.slice(0, cut); bad[0] = 0x02;
    st.l1Txs.get(9)![1]!.input = hx(batcherData(frame(chA, 0, dataA, true), frame(chB, 0, bad, false)));
  };
  /** Part 5: the same chain without op-node, with a pinned rollup config (the devnet's values here). */
  const pinned: RollupInfo = {
    l1ChainId: L1, l2ChainId: L2, batchInbox: INBOX, systemConfig: SYSCFG, genesisBatcher: BATCHER, genesisL1: 0,
    genesisL2Time: BigInt(GENESIS_L2_TIME), blockTime: 2n, seqWindowSize: 20, channelTimeout: 5,
  };
  const noOpNode: InclusionEndpoints = { l1, l2, opNode: null, beacon, rollup: pinned };
  /** Give the blobs of L1 block 11 real KZG commitments (the `/blobs` path computes them from the blob). */
  const realCommitments = () => {
    const k = new KZG(trustedSetup);
    for (const sc of st.sidecars11) sc.kzg_commitment = k.blobToKzgCommitment(sc.blob).toLowerCase();
    st.l1Txs.get(11)![0]!.blobVersionedHashes = [versionedHash(st.sidecars11[1]!.kzg_commitment), versionedHash(st.sidecars11[2]!.kzg_commitment)];
    return k;
  };
  return { ep, noOpNode, pinned, st, anchor, l2Block, l2Time, chB: hx(chB), l1Hashes, tamperB, realCommitments };
}

describe("findL1Inclusion on a fake OP devnet", () => {
  it("finds the L1 block whose blob completes the channel holding the L2 block, with the payloads that prove it", async () => {
    const f = await fakeDevnet();
    const inc = await findL1Inclusion(f.ep, { l2Block: f.l2Block, txHash: f.anchor });
    expect(inc.l1_chain_id).toBe(L1);
    expect(inc.l2_chain_id).toBe(L2);
    expect(inc.l2).toMatchObject({ block: 10, timestamp: f.l2Time, tx: f.anchor.toLowerCase(), l1_origin: 8 });
    expect(inc.l1.block).toBe(11);
    expect(inc.l1.hash).toBe(f.l1Hashes.get(11));
    expect(inc.channel_id).toBe(f.chB);
    expect(inc.batcher).toBe(BATCHER);
    // Frame 0 came in L1 block 9's calldata, frame 1 in blob 1 of L1 block 11's tx (sidecar index 2).
    expect(inc.payloads.map((p) => [p.l1_block, p.kind, p.blob_index ?? null])).toEqual([[9, "calldata", null], [11, "blob", 1]]);
    const blob = inc.payloads[1]!;
    expect(blob.versioned_hash).toBe(versionedHash(f.st.sidecars11[2]!.kzg_commitment));
    expect(blob.kzg_proof).toBe(f.st.sidecars11[2]!.kzg_proof);
    expect(blob.data.length).toBe(2 + 131072 * 2);
    // Scan range: [origin 8 - channel_timeout 5, min(current_l1 15, origin + seq_window 20)] = 3..15; it stops at 11.
    expect(f.st.l1Calls).toBe(11 - 3 + 1);
    // The kept payloads alone pass the offline check again.
    expect(() => checkInclusionPayloads(JSON.parse(JSON.stringify(inc)))).not.toThrow();
  });

  it("refuses a chain pair that is not an allowed OP Stack testnet pair, before any L1 read", async () => {
    const f = await fakeDevnet();
    f.st.rollupL1 = 1; f.st.rollupL2 = 10;
    await expect(findL1Inclusion(f.ep, { l2Block: 10, txHash: f.anchor })).rejects.toThrow(/L1 1 \/ L2 10 is not an allowed OP Stack testnet pair; refused/);
    expect(f.st.l1Calls).toBe(0);
    const g = await fakeDevnet();
    g.st.l2RpcChainId = 11155420;
    await expect(findL1Inclusion(g.ep, { l2Block: 10, txHash: g.anchor })).rejects.toThrow(/L2 RPC has chain id 11155420, expected 2151908; refused/);
    expect(g.st.l1Calls).toBe(0);
  });

  it("refuses a tx that is not in the L2 block, and waits for the safe head (bounded)", async () => {
    const f = await fakeDevnet();
    await expect(findL1Inclusion(f.ep, { l2Block: 10, txHash: h32() })).rejects.toThrow(/is not in L2 block 10/);
    f.st.safe = 9;
    await expect(findL1Inclusion(f.ep, { l2Block: 10, txHash: f.anchor, waitSafeMs: 30, pollMs: 10 })).rejects.toThrow(/L2 block 10 not safe after 0 s \(safe head 9\)/);
    expect(f.st.l1Calls).toBe(0);
  });

  it("fails closed: a missing blob sidecar, a tampered frame, a block not in range", async () => {
    const a = await fakeDevnet();
    a.st.sidecars11 = a.st.sidecars11.slice(0, 2);
    await expect(findL1Inclusion(a.ep, { l2Block: 10, txHash: a.anchor })).rejects.toThrow(/no blob sidecar for 0x01/);

    const b = await fakeDevnet();
    b.tamperB();
    await expect(findL1Inclusion(b.ep, { l2Block: 10, txHash: b.anchor })).rejects.toThrow(new RegExp(`channel ${b.chB} \\(completed in L1 block 11\\): channel: unknown compression byte 0x2`));

    const c = await fakeDevnet();
    c.st.currentL1 = 10; // derivation has not read L1 block 11 (inconsistent with the safe head, so: not found)
    await expect(findL1Inclusion(c.ep, { l2Block: 10, txHash: c.anchor })).rejects.toThrow(/L2 block 10 \(timestamp \d+\) not found in batcher data of L1 blocks 3\.\.10/);
  });

  it("checkInclusionPayloads refuses a swapped commitment, a missing frame and another tx", async () => {
    const f = await fakeDevnet();
    const inc = await findL1Inclusion(f.ep, { l2Block: 10, txHash: f.anchor });
    const swapped = structuredClone(inc);
    swapped.payloads[1]!.kzg_commitment = f.st.sidecars11[1]!.kzg_commitment;
    expect(() => checkInclusionPayloads(swapped)).toThrow(/blob 1 of tx .*: commitment does not match its versioned hash/);
    const missing = structuredClone(inc);
    missing.payloads.shift();
    expect(() => checkInclusionPayloads(missing)).toThrow(new RegExp(`channel ${f.chB} is not complete`));
    const other = structuredClone(inc);
    other.l2.tx = h32();
    expect(() => checkInclusionPayloads(other)).toThrow(new RegExp(`channel ${f.chB} does not carry tx`));
    const notLast = structuredClone(inc);
    notLast.l1.block = 9;
    expect(() => checkInclusionPayloads(notLast)).toThrow(/the last payload is not the inclusion tx/);
  });
});


// Part 5: OP Sepolia has no op-node RPC at the provider; the same search runs from a pinned rollup config, the L1Block
// predeploy, the `safe` tag and (after Fulu) the beacon `/blobs` endpoint. Devnet chain ids in the fake; no network.
describe("findL1Inclusion without op-node (part 5)", () => {
  it("finds the same inclusion from the pinned config, the L1Block predeploy and the safe tag", async () => {
    const f = await fakeDevnet();
    const viaOpNode = await findL1Inclusion(f.ep, { l2Block: 10, txHash: f.anchor });
    const g = await fakeDevnet();
    const inc = await findL1Inclusion(g.noOpNode, { l2Block: 10, txHash: g.anchor });
    expect(inc.l2).toMatchObject({ block: 10, l1_origin: 8, tx: g.anchor.toLowerCase() });
    expect(inc.l1.block).toBe(viaOpNode.l1.block);
    expect(inc.payloads.map((p) => [p.l1_block, p.kind, p.blob_index ?? null])).toEqual([[9, "calldata", null], [11, "blob", 1]]);
    // The batcher is read at both ends of the scanned range 3..15, not at "latest".
    expect(g.st.batcherTags).toEqual(["0x3", "0xf"]);
    expect(() => checkInclusionPayloads(JSON.parse(JSON.stringify(inc)))).not.toThrow();
  });

  it("refuses a pinned config the chain does not confirm, before any L1 block scan", async () => {
    const a = await fakeDevnet();
    a.st.inbox = "0xff00000000000000000000000000000000000001";
    await expect(findL1Inclusion(a.noOpNode, { l2Block: 10, txHash: a.anchor })).rejects.toThrow(/SystemConfig\.batchInbox\(\) on L1 does not match the pinned BatchInbox; refused/);
    const b = await fakeDevnet();
    b.st.l2Genesis = GENESIS_L2_TIME + 2;
    await expect(findL1Inclusion(b.noOpNode, { l2Block: 10, txHash: b.anchor })).rejects.toThrow(/L2 genesis time .* does not match L2 block 0; refused/);
    const c = await fakeDevnet();
    await expect(findL1Inclusion({ ...c.noOpNode, rollup: { ...c.pinned, blockTime: 1n } }, { l2Block: 10, txHash: c.anchor })).rejects.toThrow(/timestamp does not fit genesis time and block time; refused/);
    const d = await fakeDevnet();
    await expect(findL1Inclusion({ ...d.noOpNode, rollup: { ...d.pinned, l1ChainId: 999999, l2ChainId: 999998 } }, { l2Block: 10, txHash: d.anchor })).rejects.toThrow(/L1 999999 \/ L2 999998 is not an allowed OP Stack testnet pair; refused/);
    const e = await fakeDevnet();
    await expect(findL1Inclusion({ ...e.noOpNode, rollup: undefined }, { l2Block: 10, txHash: e.anchor })).rejects.toThrow(/no op-node RPC and no pinned rollup config/);
    for (const x of [a, b, c, d, e]) expect(x.st.l1Calls).toBe(0);
  });

  // Part 7: run 46245607842 failed with `eth_call: execution reverted`: OP Sepolia's upgraded SystemConfig has no
  // batchInbox() any more (optimism #21641). Then SystemConfig.l2ChainId() must be the pinned L2 chain id.
  it("accepts a SystemConfig without batchInbox() when its l2ChainId() is the pinned L2 (part 7)", async () => {
    const f = await fakeDevnet();
    const old = await findL1Inclusion(f.noOpNode, { l2Block: 10, txHash: f.anchor });
    const g = await fakeDevnet();
    g.st.inboxGone = true;
    const inc = await findL1Inclusion(g.noOpNode, { l2Block: 10, txHash: g.anchor });
    expect(inc.l1.block).toBe(old.l1.block);
    expect(inc.payloads.map((p) => [p.l1_block, p.kind, p.blob_index ?? null])).toEqual([[9, "calldata", null], [11, "blob", 1]]);
    expect(() => checkInclusionPayloads(JSON.parse(JSON.stringify(inc)))).not.toThrow();
  });

  it("refuses a SystemConfig without batchInbox() whose l2ChainId() differs or is missing, and a non-revert error (part 7)", async () => {
    const a = await fakeDevnet();
    a.st.inboxGone = true;
    a.st.sysL2ChainId = 999998;
    await expect(findL1Inclusion(a.noOpNode, { l2Block: 10, txHash: a.anchor })).rejects.toThrow(/SystemConfig\.l2ChainId\(\) on L1 does not match the pinned L2 chain id; refused/);
    const b = await fakeDevnet();
    b.st.inboxGone = true;
    b.st.sysL2ChainId = null;
    await expect(findL1Inclusion(b.noOpNode, { l2Block: 10, txHash: b.anchor })).rejects.toThrow(/has neither batchInbox\(\) nor l2ChainId\(\); refused/);
    // A provider error on batchInbox() is not a missing getter: no fallback, the lookup fails.
    const c = await fakeDevnet();
    c.st.callBrokenFor = sel("batchInbox()");
    await expect(findL1Inclusion(c.noOpNode, { l2Block: 10, txHash: c.anchor })).rejects.toThrow(/eth_call: HTTP 503/);
    const d = await fakeDevnet();
    d.st.inboxGone = true;
    d.st.callBrokenFor = sel("l2ChainId()");
    await expect(findL1Inclusion(d.noOpNode, { l2Block: 10, txHash: d.anchor })).rejects.toThrow(/eth_call: HTTP 503/);
    // Where batchInbox() still answers, a wrong inbox is refused even if l2ChainId() fits (the older check stays).
    const e = await fakeDevnet();
    e.st.inbox = "0xff00000000000000000000000000000000000001";
    await expect(findL1Inclusion(e.noOpNode, { l2Block: 10, txHash: e.anchor })).rejects.toThrow(/batchInbox\(\) on L1 does not match/);
    for (const x of [a, b, c, d, e]) expect(x.st.l1Calls).toBe(0);
  });

  it("refuses a wrong L1 origin hash, a batcher change inside the range, and waits for the safe tag", async () => {
    const a = await fakeDevnet();
    a.st.originHash = h32();
    await expect(findL1Inclusion(a.noOpNode, { l2Block: 10, txHash: a.anchor })).rejects.toThrow(/L1Block predeploy and L1 RPC disagree on L1 block 8's hash/);
    const b = await fakeDevnet();
    b.st.batcherAtEnd = "0x2222222222222222222222222222222222222222";
    await expect(findL1Inclusion(b.noOpNode, { l2Block: 10, txHash: b.anchor })).rejects.toThrow(/the batcher changed between L1 blocks 3 and 15; refused/);
    // Part 6 (part 5 review note a): a change undone inside the range (same batcher at both ends) shows in the logs.
    const u = await fakeDevnet();
    u.st.batcherUpdates = [{ blockNumber: q(7) }, { blockNumber: q(9) }];
    await expect(findL1Inclusion(u.noOpNode, { l2Block: 10, txHash: u.anchor })).rejects.toThrow(/the batcher was updated 2 time\(s\) between L1 blocks 3 and 15; refused/);
    expect(u.st.logQueries).toEqual([{ address: SYSCFG, fromBlock: q(3), toBlock: q(15), topics: [CONFIG_UPDATE, null, `0x${"0".repeat(64)}`] }]);
    expect(u.st.l1Calls).toBe(1); // only the L1 origin's header, no scan
    const c = await fakeDevnet();
    c.st.safe = 9;
    await expect(findL1Inclusion(c.noOpNode, { l2Block: 10, txHash: c.anchor, waitSafeMs: 30, pollMs: 10 })).rejects.toThrow(/not safe after 0 s \(safe head 9\)/);
  });

  it("windows the ConfigUpdate logs when the L1 RPC caps eth_getLogs at 10 blocks, and stays fail-closed (part 6 review fix)", async () => {
    const logs = (x: unknown[]) => x.map((l) => { const f = l as { fromBlock: string; toBlock: string }; return [Number(BigInt(f.fromBlock)), Number(BigInt(f.toBlock))]; });
    // The scan range 3..15 is 13 blocks: the whole-range query is refused, then 3..12 and 13..15.
    const ok = await fakeDevnet();
    ok.st.logsMaxRange = 10;
    const inc = await findL1Inclusion(ok.noOpNode, { l2Block: 10, txHash: ok.anchor });
    expect(inc.payloads.map((p) => [p.l1_block, p.kind])).toEqual([[9, "calldata"], [11, "blob"]]);
    expect(logs(ok.st.logQueries)).toEqual([[3, 15], [3, 12], [13, 15]]);
    // An update inside one window is still refused.
    const u = await fakeDevnet();
    u.st.logsMaxRange = 10;
    u.st.batcherUpdates = [{ blockNumber: q(14) }];
    await expect(findL1Inclusion(u.noOpNode, { l2Block: 10, txHash: u.anchor })).rejects.toThrow(/the batcher was updated 1 time\(s\) between L1 blocks 3 and 15; refused/);
    expect(u.st.l1Calls).toBe(1);
    // A smaller window option.
    const w = await fakeDevnet();
    w.st.logsMaxRange = 5;
    await findL1Inclusion(w.noOpNode, { l2Block: 10, txHash: w.anchor, logsWindow: 5 });
    expect(logs(w.st.logQueries)).toEqual([[3, 15], [3, 7], [8, 12], [13, 15]]);
    // A window that fails is not skipped: the lookup fails closed, before any scan.
    const e = await fakeDevnet();
    e.st.logsMaxRange = 10;
    e.st.logsBrokenAt = 13;
    await expect(findL1Inclusion(e.noOpNode, { l2Block: 10, txHash: e.anchor })).rejects.toThrow(/eth_getLogs failed/);
    expect(e.st.l1Calls).toBe(1);
    // A window larger than the cap is refused by the RPC: fail-closed too.
    const big = await fakeDevnet();
    big.st.logsMaxRange = 10;
    await expect(findL1Inclusion(big.noOpNode, { l2Block: 10, txHash: big.anchor, logsWindow: 11 })).rejects.toThrow(/range 11 over 10 blocks/);
    const bad = await fakeDevnet();
    bad.st.logsMaxRange = 10;
    await expect(findL1Inclusion(bad.noOpNode, { l2Block: 10, txHash: bad.anchor, logsWindow: 0 })).rejects.toThrow(/logs window 0 is not a positive integer/);
  });

  it("falls back to /eth/v1/beacon/blobs when blob_sidecars is refused, computing commitment and proof", async () => {
    const f = await fakeDevnet();
    const k = f.realCommitments();
    f.st.sidecarsRefused = true;
    const inc = await findL1Inclusion(f.noOpNode, { l2Block: 10, txHash: f.anchor });
    // Part 6: one request per versioned hash (no reliance on the answer's order), in the tx's order.
    expect(f.st.blobCalls.map((c) => new URLSearchParams(c.split("?")[1]).getAll("versioned_hashes"))).toEqual(f.st.l1Txs.get(11)![0]!.blobVersionedHashes!.map((vh) => [vh]));
    const blob = inc.payloads[1]!;
    expect(blob.kind).toBe("blob");
    expect(blob.kzg_commitment).toBe(f.st.sidecars11[2]!.kzg_commitment);
    expect(k.verifyBlobProof(blob.data, blob.kzg_commitment!, blob.kzg_proof!)).toBe(true);
    expect(() => checkInclusionPayloads(JSON.parse(JSON.stringify(inc)))).not.toThrow();
  }, 60_000);

  it("refuses a /blobs answer whose blob does not match the asked versioned hash (part 6)", async () => {
    const f = await fakeDevnet();
    f.st.sidecarsRefused = true;
    // The L1 tx names another versioned hash for the blob that carries channel B, and the beacon answers that hash
    // with channel B's blob: the frames decode, so only the local commitment check can catch it.
    const real = f.st.sidecars11[2]!;
    const tx = f.st.l1Txs.get(11)![0]!;
    const k = tx.blobVersionedHashes!.indexOf(versionedHash(real.kzg_commitment));
    expect(k).toBeGreaterThanOrEqual(0);
    const fake = `0x01${"ee".repeat(31)}`;
    tx.blobVersionedHashes![k] = fake;
    f.st.blobSwap = { vh: fake, blob: real.blob };
    await expect(findL1Inclusion(f.noOpNode, { l2Block: 10, txHash: f.anchor })).rejects.toThrow(/blob 0x[0-9a-f]{64} of tx 0x[0-9a-f]{64} \(L1 block 11\) does not match its versioned hash/);
  }, 60_000);

  it("the pinned OP Sepolia config is an allowed OP Stack testnet pair (Sepolia / OP Sepolia)", () => {
    expect(OP_SEPOLIA_ROLLUP).toMatchObject({ l1ChainId: 11155111, l2ChainId: 11155420, blockTime: 2n });
    expect(OP_SEPOLIA_ROLLUP.batchInbox).toBe("0xff00000000000000000000000000000011155420");
    expect(Object.isFrozen(OP_SEPOLIA_ROLLUP)).toBe(true);
  });
});
