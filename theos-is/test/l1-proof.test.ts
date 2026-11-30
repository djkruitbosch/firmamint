// FM-31 part 3: the bundle's `l1_inclusion` and its offline check (src/l1-proof.ts), built by the adapter
// (buildL1InclusionProof) from a fake OP devnet. SIMULATED / PROTOTYPE: devnet chain ids only (L1 3151908, L2 2151908),
// throwaway keys made here, made-up blocks; real secp256k1 signatures and a real KZG commitment and proof (Ethereum
// trusted setup). No network, nothing sent.

import { randomBytes } from "node:crypto";
import { deflateSync } from "node:zlib";
import { beforeAll, describe, expect, it } from "vitest";
import { keccak256, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { KZG } from "micro-eth-signer/kzg.js";
import { trustedSetup } from "@paulmillr/trusted-setups/small-kzg.js";
import { buildL1InclusionProof, type JsonRpc } from "../src/adapter/l1-inclusion.js";
import { encodeHeader, type RawHeader } from "../src/inclusion.js";
import { keccak256Hex } from "../src/keccak.js";
import {
  decodeL1Tx, transactionsTrie, verifyL1InclusionProof, versionedHash,
  type L1Inclusion, type L1InclusionProof, type L1InclusionWant,
} from "../src/l1-proof.js";
import { batchItem, batcherData, encodeBlob, frame, signedTxs, singularBatch } from "./batcher-encoders.js";

const L1 = 3151908;
const L2 = 2151908;
const GENESIS_L2_TIME = 1_700_000_000;
const INBOX = "0xff00000000000000000000000000000000215190";
const hx = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;
const q = (n: number) => `0x${n.toString(16)}`;
const z32 = `0x${"00".repeat(32)}`;
/** Flip the low bit of a hex string's last byte, so the result always differs (an `ff` byte becomes `fe`). */
const flipLastByte = (h: string) => `${h.slice(0, -2)}${(parseInt(h.slice(-2), 16) ^ 0x01).toString(16).padStart(2, "0")}`;

/** A made-up block header over these raw txs (hash computed), plus the tx hashes as the RPC lists them. */
function block(n: number, timestamp: number, raws: Hex[]): RawHeader & { transactions: string[] } {
  const txRoot = hx(transactionsTrie(raws.map((r) => Buffer.from(r.slice(2), "hex")), 0).root);
  const h: RawHeader = {
    hash: "", number: q(n), parentHash: z32, sha3Uncles: z32, miner: `0x${"42".repeat(20)}`, stateRoot: z32,
    transactionsRoot: txRoot, receiptsRoot: z32, logsBloom: `0x${"00".repeat(256)}`, difficulty: "0x0", gasLimit: "0x1c9c380",
    gasUsed: "0x0", timestamp: q(timestamp), extraData: "0x", mixHash: z32, nonce: "0x0000000000000000", baseFeePerGas: "0x7",
    withdrawalsRoot: z32, blobGasUsed: "0x0", excessBlobGas: "0x0", parentBeaconBlockRoot: z32, requestsHash: z32,
  };
  h.hash = keccak256Hex(encodeHeader(h));
  return { ...h, transactions: raws.map((r) => keccak256(r)) };
}

async function fakeDevnet() {
  const l2txs = await signedTxs();
  const anchorRaw = l2txs[0]!;
  const anchor = keccak256(anchorRaw);
  const l2Block = 10;
  const l2Time = GENESIS_L2_TIME + 2 * l2Block;
  // The L2 block: a made-up deposit first (as the L1 info tx is), then the anchor tx and one more.
  const deposit = hx(Uint8Array.of(0x7e, 0xc2, 0x80, 0x80)) as Hex;
  const l2b = block(l2Block, l2Time, [deposit, anchorRaw, l2txs[1]!]);

  // One channel with the L2 block's batch, in two frames: calldata (L1 block 9), then a blob (L1 block 11).
  const ch = randomBytes(16);
  const data = deflateSync(batchItem(0, singularBatch(BigInt(l2Time), 8n, [anchorRaw, l2txs[1]!])));
  const cut = Math.floor(data.length / 2);
  const calldata = hx(batcherData(frame(ch, 0, data.subarray(0, cut), false))) as Hex;
  const blob = hx(encodeBlob(batcherData(frame(ch, 1, data.subarray(cut), true))));
  const kzg = new KZG(trustedSetup);
  const commitment = kzg.blobToKzgCommitment(blob);
  const proof = kzg.computeBlobProof(blob, commitment);
  const vh = versionedHash(commitment);

  const batcher = privateKeyToAccount(generatePrivateKey()); // throwaway
  const other = privateKeyToAccount(generatePrivateKey()); // throwaway, not the batcher
  const fee = { maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n, gas: 100_000n, value: 0n } as const;
  const tx9 = await batcher.signTransaction({ type: "eip1559", chainId: L1, nonce: 0, to: INBOX, data: calldata, ...fee });
  const noise = await other.signTransaction({ type: "eip1559", chainId: L1, nonce: 0, to: INBOX, data: "0xdeadbeef", ...fee });
  const tx11 = await batcher.signTransaction({
    type: "eip4844", chainId: L1, nonce: 1, to: INBOX, data: "0x", ...fee, maxFeePerBlobGas: 1n,
    blobVersionedHashes: [`0x01${"ab".repeat(31)}`, vh as Hex],
  });
  const l1Blocks = new Map([[9, block(9, 1_600_000_072, [noise, tx9])], [11, block(11, 1_600_000_084, [tx11])]]);
  const l2Blocks = new Map([[l2Block, l2b]]);
  const raw = new Map<string, Hex>([[anchor, anchorRaw], [keccak256(deposit), deposit], [keccak256(l2txs[1]!), l2txs[1]!],
    [keccak256(tx9), tx9], [keccak256(noise), noise], [keccak256(tx11), tx11]]);
  const rpc = (blocks: Map<number, ReturnType<typeof block>>): JsonRpc => async (m, p) => {
    const b = blocks.get(Number(BigInt(p[0] as string)));
    if (!b) throw new Error(`fake: ${m} ${String(p[0])}`);
    if (m === "eth_getBlockByNumber") return b;
    if (m === "eth_getRawTransactionByBlockNumberAndIndex") return raw.get(b.transactions[Number(BigInt(p[1] as string))]!);
    throw new Error(`fake: ${m}`);
  };
  const b9 = l1Blocks.get(9)!;
  const b11 = l1Blocks.get(11)!;
  const inc: L1Inclusion = {
    l1_chain_id: L1, l2_chain_id: L2,
    l2: { block: l2Block, hash: l2b.hash, timestamp: l2Time, tx: anchor, l1_origin: 8 },
    l1: { block: 11, hash: b11.hash, tx: keccak256(tx11) },
    batcher: batcher.address.toLowerCase(), batch_inbox: INBOX, channel_id: hx(ch),
    payloads: [
      { l1_block: 9, l1_block_hash: b9.hash, tx: keccak256(tx9), tx_index: 1, kind: "calldata", data: calldata },
      { l1_block: 11, l1_block_hash: b11.hash, tx: keccak256(tx11), tx_index: 0, kind: "blob", data: blob, blob_index: 1,
        versioned_hash: vh, kzg_commitment: commitment, kzg_proof: proof },
    ],
    span: { genesis_l2_time: GENESIS_L2_TIME, block_time: 2, chain_id: L2 },
  };
  const want: L1InclusionWant = {
    l2ChainId: L2, l2Block, l2BlockHash: l2b.hash, l2HeaderRlp: hx(encodeHeader(l2b)), l2TxIndex: 1, anchorTx: anchor,
  };
  return { ep: { l1: rpc(l1Blocks), l2: rpc(l2Blocks) }, inc, want, batcher, other, tx9, tx11, noise, fee, calldata, l1Blocks };
}

describe("l1_inclusion offline proof (FM-31 part 3)", () => {
  let f: Awaited<ReturnType<typeof fakeDevnet>>;
  let p: L1InclusionProof;
  const tampered = (mut: (x: L1InclusionProof) => void, w: Partial<L1InclusionWant> = {}) => {
    const x = structuredClone(p);
    mut(x);
    return verifyL1InclusionProof(x, { ...f.want, ...w });
  };

  beforeAll(async () => {
    f = await fakeDevnet();
    p = await buildL1InclusionProof(f.ep, f.inc);
    // Warm-up: the first KZG verify loads the trusted setup and precomputes (seconds on a CI runner). Do it here,
    // under this hook's timeout, so no single test depends on that timing (run alone, filtered or in the full run).
    verifyL1InclusionProof(p, f.want);
  }, 60_000);

  it("decodes signed L1 batcher txs and recovers the sender (1559 and 4844)", () => {
    const d9 = decodeL1Tx(Buffer.from(f.tx9.slice(2), "hex"));
    expect(d9).toMatchObject({ type: 2, chainId: BigInt(L1), to: INBOX, from: f.batcher.address.toLowerCase() });
    const d11 = decodeL1Tx(Buffer.from(f.tx11.slice(2), "hex"));
    expect(d11.type).toBe(3);
    expect(d11.from).toBe(f.batcher.address.toLowerCase());
    expect(d11.blobVersionedHashes[1]).toBe(f.inc.payloads[1]!.versioned_hash);
  });

  it("builds the proof (L2 anchor tx + one proof per batcher tx) and it verifies from the bundle data alone", () => {
    expect(p.l1_txs.map((t) => t.tx_index)).toEqual([1, 0]);
    expect(verifyL1InclusionProof(JSON.parse(JSON.stringify(p)), f.want)).toEqual([]);
    expect(verifyL1InclusionProof(p, { ...f.want, anchorTx: null })).toEqual([]); // "already-on-chain" receipt
  });

  it("compares the inclusion tx and L1 block hash case-insensitively (review note 3)", () => {
    const up = (h: string) => `0x${h.slice(2).toUpperCase()}`;
    expect(tampered((x) => { x.l1.tx = up(x.l1.tx); x.l1.hash = up(x.l1.hash); })).toEqual([]);
  });

  it("refuses a tampered calldata frame", () => {
    const why = tampered((x) => { const d = x.payloads[0]!.data; x.payloads[0]!.data = `${d.slice(0, 80)}${d[80] === "1" ? "2" : "1"}${d.slice(81)}`; });
    expect(why).toEqual([expect.stringMatching(/payload 0 \(calldata of tx 0x[0-9a-f]{64}\): data is not the tx's calldata/)]);
  });

  it("refuses a tampered blob (KZG) and a wrong KZG proof", () => {
    const blob = tampered((x) => { const d = x.payloads[1]!.data; x.payloads[1]!.data = `${d.slice(0, 10)}${d[10] === "1" ? "2" : "1"}${d.slice(11)}`; });
    expect(blob).toEqual([expect.stringMatching(/payload 1 \(blob of tx .*\): KZG proof does not show the blob is the committed one/)]);
    const proof = tampered((x) => { x.payloads[1]!.kzg_proof = f.inc.payloads[1]!.kzg_commitment; });
    expect(proof).toEqual([expect.stringMatching(/KZG proof does not show the blob is the committed one/)]);
  });

  it("refuses a missing frame, naming the channel", () => {
    const why = tampered((x) => { x.payloads.shift(); x.l1_txs.shift(); });
    expect(why).toEqual([`l1_inclusion: l1-inclusion: channel ${f.inc.channel_id} is not complete in the payloads`]);
  });

  it("the node tamper always changes the node, also when its last byte is ff or 00 (FM-44)", () => {
    expect(flipLastByte("0xabff")).toBe("0xabfe");
    expect(flipLastByte("0xab00")).toBe("0xab01");
    expect(flipLastByte("0xab0f")).toBe("0xab0e");
  });

  it("refuses a tx not from the batcher, and a tx proof that doesn't lead to the header", () => {
    // Claim the non-batcher tx in block 9 (index 0) carries the frame.
    const noise = tampered((x) => { 
      const t = transactionsTrie([f.noise, f.tx9].map((r) => Buffer.from(r.slice(2), "hex")), 0);
      x.l1_txs[0]!.tx_index = 0; x.l1_txs[0]!.tx_raw = f.noise; x.l1_txs[0]!.proof = t.proof.map(hx);
      x.payloads[0]!.tx_index = 0; x.payloads[0]!.tx = keccak256(f.noise); x.payloads[0]!.data = "0xdeadbeef";
    });
    expect(noise).toEqual([expect.stringMatching(/L1 tx 0 \(0x[0-9a-f]{64}\): sender 0x[0-9a-f]{40} is not the batcher/)]);
    const otherBatcher = tampered((x) => { x.batcher = f.other.address.toLowerCase(); });
    expect(otherBatcher).toEqual([expect.stringMatching(/L1 tx 0 \(0x[0-9a-f]{64}\): sender 0x[0-9a-f]{40} is not the batcher/)]);
    // Flip the low bit of the root node's last byte (XOR 0x01), so the node always changes: the old fixed `ff` was a
    // no-op when the random fixture's byte was already `ff` (FM-44).
    const node = tampered((x) => { x.l1_txs[1]!.proof[0] = flipLastByte(x.l1_txs[1]!.proof[0]!); });
    expect(flipLastByte(p.l1_txs[1]!.proof[0]!)).not.toBe(p.l1_txs[1]!.proof[0]);
    expect(node).toEqual(["l1_inclusion: L1 tx 1: tx proof does not lead from the header's transactionsRoot to this tx"]);
  });

  it("refuses a header that is not the payload's L1 block, and a wrong inclusion block", () => {
    const hdr = tampered((x) => { x.payloads[1]!.l1_block_hash = x.payloads[0]!.l1_block_hash; });
    expect(hdr).toEqual([expect.stringMatching(/payload 1 .*: L1 block or index differs from the proven tx/)]);
    const inc = tampered((x) => { x.l1 = { block: 9, hash: x.payloads[0]!.l1_block_hash, tx: x.payloads[0]!.tx }; });
    expect(inc).toEqual([expect.stringMatching(/the last payload is not the inclusion tx/)]);
  });

  it("refuses an L2 claim that is not the anchored block or tx", () => {
    expect(tampered((x) => { x.l2.timestamp += 2; })).toEqual([expect.stringMatching(/names L2 block 10 \(time \d+\), not the anchored block 10/)]);
    expect(tampered(() => {}, { l2TxIndex: 2 })).toEqual(["l1_inclusion: L2 anchor tx: tx proof does not lead from the header's transactionsRoot to this tx"]);
    expect(tampered(() => {}, { anchorTx: `0x${"11".repeat(32)}` })).toEqual(["l1_inclusion: the anchor tx it names is not the tx at the receipt's index in the L2 block"]);
  });

  it("refuses a chain pair that is not the bundle's OP Stack testnet pair", () => {
    expect(tampered((x) => { x.l1_chain_id = 999999; })[0]).toMatch(/chain pair L1 999999 \/ L2 2151908 is not this bundle's OP Stack testnet pair/);
    expect(tampered(() => {}, { l2ChainId: 11155420 })[0]).toMatch(/is not this bundle's OP Stack testnet pair/);
  });

  it("the builder refuses a block whose re-encoded txs don't give its transactionsRoot", async () => {
    const b9 = f.l1Blocks.get(9)!;
    const saved = b9.transactions;
    b9.transactions = [...saved].reverse();
    await expect(buildL1InclusionProof(f.ep, f.inc)).rejects.toThrow(/L1 block 9: re-encoded header does not hash|transactionsRoot/);
    b9.transactions = saved;
  });
});
