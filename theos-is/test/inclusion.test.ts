// FM-30 (E5): keccak, RLP, the receipts trie and the anchor tx inclusion proof, with no chain. SIMULATED / PROTOTYPE.
// The OP Sepolia fixture is public testnet data (chain 11155420, no value), recorded read-only.

import { readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keccak256 as viemKeccak, toRlp, type Hex } from "viem";
import { keccak256Bytes, keccak256Hex } from "../src/keccak.js";
import { rlpDecode, rlpEncode, type RlpItem } from "../src/rlp.js";
import {
  BATCH_ANCHORED_TOPIC, buildInclusion, encodeHeader, encodeReceipt, receiptsTrie, verifyInclusion, verifyTrieProof,
  type RawHeader, type RawReceipt,
} from "../src/inclusion.js";
import { DATA_LABEL } from "../src/label.js";
import type { Hex32 } from "../src/canonical.js";

const fixture = JSON.parse(readFileSync(new URL("./fixtures/op-sepolia-block-51884719.json", import.meta.url), "utf8")) as {
  data_label: string; chain_id: number; block: RawHeader & { transactions: string[] }; receipts: RawReceipt[];
  l1block_number: string; l1block_hash: string;
};
const hex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}` as Hex;
const bytes = (h: string) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
const flip = (h: string, at = 10) => `${h.slice(0, at)}${h[at] === "0" ? "1" : "0"}${h.slice(at + 1)}` as `0x${string}`;

describe("keccak256 (plain TypeScript)", () => {
  it("matches viem on empty, short, rate-boundary and long inputs", () => {
    for (const n of [0, 1, 31, 32, 135, 136, 137, 271, 272, 1000, 5000]) {
      const d = randomBytes(n);
      expect(keccak256Hex(d)).toBe(viemKeccak(d));
    }
    expect(keccak256Hex(new Uint8Array(0))).toBe("0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  });
  it("BatchAnchored topic matches the event signature", () => {
    expect(BATCH_ANCHORED_TOPIC).toBe(viemKeccak(new TextEncoder().encode("BatchAnchored(bytes32,bytes32,bytes32,uint32,address)")));
  });
});

describe("RLP", () => {
  const samples: RlpItem[] = [
    new Uint8Array(0), Uint8Array.of(0), Uint8Array.of(0x7f), Uint8Array.of(0x80), randomBytes(55), randomBytes(56), randomBytes(1024),
    [], [new Uint8Array(0), [Uint8Array.of(1)], randomBytes(60)], Array.from({ length: 30 }, () => randomBytes(3)),
  ];
  it("encodes like viem and decodes back", () => {
    const toViem = (x: RlpItem): unknown => (x instanceof Uint8Array ? hex(x) : x.map(toViem));
    for (const s of samples) {
      const enc = rlpEncode(s);
      expect(hex(enc)).toBe(toRlp(toViem(s) as Hex));
      expect(rlpEncode(rlpDecode(enc))).toEqual(enc);
    }
  });
  it("refuses malformed and non-canonical input", () => {
    for (const bad of ["0x", "0x81", "0x8100", "0x817f", "0xb800", "0xb80100", "0xc2", "0xc10000", "0x0000"]) {
      expect(() => rlpDecode(bytes(bad)), bad).toThrow();
    }
  });
});

describe("receipts trie", () => {
  it("proves every index of a 300-entry trie (keys past rlp(127)), and refuses a wrong value or root", () => {
    const values = Array.from({ length: 300 }, (_, i) => Uint8Array.from([...Buffer.from(`SIMULATED receipt ${i}`), ...randomBytes(i % 50)]));
    const { root } = receiptsTrie(values, 0);
    for (const i of [0, 1, 15, 16, 127, 128, 129, 255, 256, 299]) {
      const t = receiptsTrie(values, i);
      expect(hex(t.root)).toBe(hex(root));
      const key = rlpEncode(i === 0 ? new Uint8Array(0) : Uint8Array.from(Buffer.from(i.toString(16).padStart(i > 255 ? 4 : 2, "0"), "hex")));
      expect(verifyTrieProof(root, key, t.proof)).toEqual(values[i]);
      expect(() => verifyTrieProof(keccak256Bytes(Uint8Array.of(1)), key, t.proof)).toThrow();
      const other = rlpEncode(Uint8Array.of(0x7f));
      if (i !== 127) {
        let got: Uint8Array | null | "threw";
        try { got = verifyTrieProof(root, other, t.proof); } catch { got = "threw"; }
        expect(got).not.toEqual(values[127]); // another index's proof never yields index 127's value
      }
    }
  });
  it("a single receipt is its own root node", () => {
    const t = receiptsTrie([Uint8Array.of(1, 2, 3)], 0);
    expect(verifyTrieProof(t.root, rlpEncode(new Uint8Array(0)), t.proof)).toEqual(Uint8Array.of(1, 2, 3));
  });
});

describe("OP Sepolia fixture (block 51884719, chain 11155420, recorded read-only)", () => {
  it("is marked SIMULATED / PROTOTYPE and on OP Sepolia", () => {
    expect(fixture.data_label).toBe(DATA_LABEL);
    expect(fixture.chain_id).toBe(11155420);
  });
  it("re-encoded header hashes to the block hash (Isthmus/Jovian header fields)", () => {
    expect(keccak256Hex(encodeHeader(fixture.block))).toBe(fixture.block.hash);
  });
  it("re-encoded receipts (deposit 0x7e + EIP-1559) give the header's receiptsRoot, and each proof verifies", () => {
    const enc = fixture.receipts.map(encodeReceipt);
    expect(fixture.receipts[0]!.type).toBe("0x7e");
    for (let i = 0; i < enc.length; i++) {
      const t = receiptsTrie(enc, i);
      expect(hex(t.root)).toBe(fixture.block.receiptsRoot);
      expect(verifyTrieProof(t.root, rlpEncode(i === 0 ? new Uint8Array(0) : Uint8Array.of(i)), t.proof)).toEqual(enc[i]);
    }
  });
  it("records the block's L1 origin from the L1Block predeploy (number, hash)", () => {
    expect(BigInt(fixture.l1block_number)).toBeGreaterThan(0n);
    expect(fixture.l1block_hash).toMatch(/^0x[0-9a-f]{64}$/);
  });
});

// A made-up block whose second tx is an anchor: header and receipts built here, so the full proof runs with no chain.
function syntheticBlock() {
  const anchor = "0x29118237f554f8681237f32b20fb31317901faf4";
  const instanceTopic = "0x" + "ab".repeat(32);
  const instanceId = "abababab-abab-8bab-abab-abababababab"; // uuid of instanceTopic (version 8, RFC variant)
  const root = ("0x" + "5a".repeat(32)) as Hex32;
  const batchId = "b000001";
  const batchTopic = keccak256Hex(new TextEncoder().encode(batchId));
  const bloom = "0x" + "00".repeat(256);
  const receipts: RawReceipt[] = [
    { transactionHash: "0x" + "01".repeat(32), transactionIndex: "0x0", type: "0x7e", status: "0x1", cumulativeGasUsed: "0xb5a8",
      logsBloom: bloom, logs: [], depositNonce: "0x10", depositReceiptVersion: "0x1" },
    { transactionHash: "0x" + "02".repeat(32), transactionIndex: "0x1", type: "0x2", status: "0x1", cumulativeGasUsed: "0x1d4c0",
      logsBloom: bloom, logs: [{ address: anchor, topics: [BATCH_ANCHORED_TOPIC, instanceTopic, batchTopic, "0x" + "00".repeat(12) + "11".repeat(20)],
        data: root + "0".repeat(63) + "8" }] },
  ];
  const receiptsRoot = hex(receiptsTrie(receipts.map(encodeReceipt), 0).root);
  const z = "0x" + "00".repeat(32);
  const header: RawHeader = {
    hash: "", number: "0x2a", parentHash: z, sha3Uncles: z, miner: "0x" + "42".repeat(20), stateRoot: z,
    transactionsRoot: z, receiptsRoot, logsBloom: bloom, difficulty: "0x0", gasLimit: "0x1c9c380", gasUsed: "0x1d4c0",
    timestamp: "0x6744c000", extraData: "0x", mixHash: z, nonce: "0x0000000000000000", baseFeePerGas: "0x7",
    withdrawalsRoot: z, blobGasUsed: "0x0", excessBlobGas: "0x0", parentBeaconBlockRoot: z, requestsHash: z,
  };
  header.hash = keccak256Hex(encodeHeader(header));
  const want = { instanceId, batchId, root, count: 8, l2Block: 42, l2BlockHash: header.hash as Hex32 };
  return { header, receipts, anchor, want };
}

describe("anchor tx inclusion proof (synthetic SIMULATED block)", () => {
  it("builds and verifies; finds the anchor tx without a tx hash (already-on-chain)", () => {
    const { header, receipts, anchor, want } = syntheticBlock();
    const inc = buildInclusion(header, receipts, { anchorContract: anchor, root: want.root, batchId: want.batchId });
    expect(inc.tx_index).toBe(1);
    expect(verifyInclusion(inc, want)).toEqual([]);
  });
  it("refuses a tampered receipt, proof node, header, or a wrong batch / root / count / instance / block", () => {
    const { header, receipts, anchor, want } = syntheticBlock();
    const inc = buildInclusion(header, receipts, { anchorContract: anchor, root: want.root, batchId: want.batchId, tx: "0x" + "02".repeat(32) });
    const bad = (x: object, w: object = {}) => verifyInclusion({ ...inc, ...x }, { ...want, ...w });
    expect(bad({ receipt: flip(inc.receipt, 20) })).not.toEqual([]);
    expect(bad({ proof: inc.proof.map((p, i) => (i === 0 ? flip(p, 12) : p)) })).not.toEqual([]);
    expect(bad({ header_rlp: flip(inc.header_rlp, 30) })).not.toEqual([]);
    expect(bad({ tx_index: 0 })).not.toEqual([]);
    expect(bad({ anchor_contract: "0x" + "99".repeat(20) })).not.toEqual([]);
    expect(bad({}, { batchId: "b000002" })).not.toEqual([]);
    expect(bad({}, { root: ("0x" + "5b".repeat(32)) as Hex32 })).not.toEqual([]);
    expect(bad({}, { count: 9 })).not.toEqual([]);
    expect(bad({}, { instanceId: "cdcdcdcd-cdcd-8dcd-8dcd-cdcdcdcdcdcd" })).not.toEqual([]);
    expect(bad({}, { l2Block: 43 })).not.toEqual([]);
    expect(bad({ proof: "nope" })).not.toEqual([]);
  });
  it("refuses a failed anchor tx (status 0)", () => {
    const { header, receipts, anchor, want } = syntheticBlock();
    receipts[1]!.status = "0x0";
    header.receiptsRoot = hex(receiptsTrie(receipts.map(encodeReceipt), 0).root);
    header.hash = keccak256Hex(encodeHeader(header));
    const inc = buildInclusion(header, receipts, { anchorContract: anchor, root: want.root, batchId: want.batchId });
    expect(verifyInclusion(inc, { ...want, l2BlockHash: header.hash as Hex32 })).toEqual(["anchor tx did not succeed (receipt status is not 1)"]);
  });
  it("export side refuses RPC data that does not re-encode to the block's hash / receiptsRoot", () => {
    const { header, receipts, anchor, want } = syntheticBlock();
    expect(() => buildInclusion({ ...header, gasUsed: "0x1" }, receipts, { anchorContract: anchor, root: want.root, batchId: want.batchId })).toThrow(/block hash/);
    const r2 = structuredClone(receipts);
    r2[0]!.depositNonce = "0x11";
    expect(() => buildInclusion(header, r2, { anchorContract: anchor, root: want.root, batchId: want.batchId })).toThrow(/receiptsRoot/);
    expect(() => buildInclusion(header, receipts, { anchorContract: anchor, root: want.root, batchId: "b000009" })).toThrow(/no BatchAnchored/);
  });
});
