// FM-31 part 1: OP Stack batcher data decoder (frames, channels, singular and span batches, blobs), with no chain.
// SIMULATED / PROTOTYPE: every tx here is signed by a throwaway key on the local devnet L2 chain id (2151908) and never
// sent anywhere. The encoders (test/batcher-encoders.ts) follow the OP Stack spec / op-node, as the batcher writes the data.

import { brotliCompressSync, deflateSync } from "node:zlib";
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { keccak256 } from "viem";
import {
  BLOB_SIZE, MAX_BLOB_DATA, assembleChannels, blocksInBatcherData, decodeBlob, decodeChannelBatches, decompressChannel,
  findTxInBatcherData, parseFrames,
} from "../src/batch-decoder.js";
import { concatBytes, rlpDecode, rlpEncode } from "../src/rlp.js";
import { batchItem, batcherData, ctx, encodeBlob, frame, signedSetCodeTx, signedTxs, singularBatch, spanBatch } from "./batcher-encoders.js";

// ---- tests
describe("frames and channels", () => {
  it("parses frames and joins a channel split over two batcher txs, in frame order", () => {
    const id = randomBytes(16);
    const payload = randomBytes(5000);
    const tx1 = batcherData(frame(id, 1, payload.subarray(3000), true));
    const tx2 = batcherData(frame(id, 0, payload.subarray(0, 3000), false));
    expect(assembleChannels(parseFrames(tx1)).incomplete).toEqual([`0x${Buffer.from(id).toString("hex")}`]);
    const { complete } = assembleChannels([...parseFrames(tx1), ...parseFrames(tx2)]);
    expect(Buffer.from(complete.get(`0x${Buffer.from(id).toString("hex")}`)!)).toEqual(Buffer.from(payload));
  });
  it("refuses a bad version, a truncated frame, a bad is_last, a duplicate frame and a frame after the last", () => {
    const id = randomBytes(16);
    const f = frame(id, 0, randomBytes(10), true);
    expect(() => parseFrames(concatBytes([Uint8Array.of(1), f]))).toThrow(/derivation version 1/);
    expect(() => parseFrames(batcherData(f).subarray(0, 20))).toThrow(/truncated/);
    const bad = batcherData(f); bad[bad.length - 1] = 2;
    expect(() => parseFrames(bad)).toThrow(/is_last byte 2/);
    expect(() => assembleChannels(parseFrames(batcherData(f, f)))).toThrow(/duplicate frame 0/);
    expect(() => assembleChannels(parseFrames(batcherData(f, frame(id, 1, randomBytes(3), false))))).toThrow(/after the last/);
  });
  it("decompresses zlib and brotli (Fjord) channels and refuses an unknown compression byte", () => {
    const d = randomBytes(2000);
    expect(Buffer.from(decompressChannel(deflateSync(d)))).toEqual(Buffer.from(d));
    expect(Buffer.from(decompressChannel(concatBytes([Uint8Array.of(1), brotliCompressSync(d)])))).toEqual(Buffer.from(d));
    expect(() => decompressChannel(Uint8Array.of(0x02, 1, 2))).toThrow(/unknown compression byte 0x2/);
  });
});

describe("batches", () => {
  it("singular batch: timestamp, epoch and tx hashes as signed", async () => {
    const txs = await signedTxs();
    const ch = deflateSync(batchItem(0, singularBatch(1_700_000_010n, 42n, txs)));
    const b = decodeChannelBatches(decompressChannel(ch), ctx)[0]!;
    expect(b.type).toBe("singular");
    if (b.type !== "singular") return;
    expect(b.timestamp).toBe(1_700_000_010n);
    expect(b.epochNumber).toBe(42n);
    expect(b.txs.map((t) => keccak256(t))).toEqual(txs.map((t) => keccak256(t)));
  });
  it("span batch: rebuilds every signed tx (1559, creation + access list, 2930, legacy EIP-155) to its hash", async () => {
    const txs = await signedTxs();
    const blocks = [[txs[0]!], [], [txs[1]!, txs[2]!], [txs[3]!]];
    const body = spanBatch(20n, 100n, [false, true, false, true], blocks);
    const b = decodeChannelBatches(decompressChannel(concatBytes([Uint8Array.of(1), brotliCompressSync(batchItem(1, body))])), ctx)[0]!;
    if (b.type !== "span") throw new Error("not span");
    expect(b.blocks.map((x) => x.timestamp)).toEqual([1_700_000_020n, 1_700_000_022n, 1_700_000_024n, 1_700_000_026n]);
    expect(b.blocks.map((x) => x.l1OriginNumber)).toEqual([98n, 99n, 99n, 100n]);
    expect(b.blocks.map((x) => x.txs.map((t) => keccak256(t)))).toEqual(blocks.map((x) => x.map((t) => keccak256(t))));
  });
  it("span batch: rebuilds an EIP-7702 set-code tx (type 4, Isthmus) to its hash (FM-31 part 6)", async () => {
    const txs = await signedTxs();
    const sc = await signedSetCodeTx();
    const blocks = [[txs[0]!, sc], [txs[3]!]];
    const b = decodeChannelBatches(batchItem(1, spanBatch(2n, 7n, [false, false], blocks)), ctx)[0]!;
    if (b.type !== "span") throw new Error("not span");
    expect(b.blocks.map((x) => x.txs.map((t) => keccak256(t)))).toEqual(blocks.map((x) => x.map((t) => keccak256(t))));
  });
  it("singular batch: refuses a parent or epoch hash that is not 32 bytes (FM-31 part 6)", async () => {
    const txs = await signedTxs();
    const ok = singularBatch(1_700_000_010n, 42n, txs);
    const it5 = rlpDecode(ok) as Uint8Array[];
    const short = rlpEncode([it5[0]!.subarray(0, 31), it5[1]!, it5[2]!, it5[3]!, it5[4]!]);
    expect(() => decodeChannelBatches(batchItem(0, short), ctx)).toThrow(/parent_hash is 31 bytes/);
  });
  it("span batch: refuses trailing bytes and a truncated body", async () => {
    const txs = await signedTxs();
    const body = spanBatch(0n, 1n, [false], [[txs[0]!]]);
    expect(() => decodeChannelBatches(batchItem(1, concatBytes([body, Uint8Array.of(0)])), ctx)).toThrow(/trailing bytes/);
    expect(() => decodeChannelBatches(batchItem(1, body.subarray(0, body.length - 5)), ctx)).toThrow(/truncated/);
    expect(() => decodeChannelBatches(batchItem(7, body), ctx)).toThrow(/unknown type 7/);
  });
});

describe("blobs", () => {
  it("round-trips data through the OP blob encoding (short, odd and full length)", () => {
    for (const n of [1, 27, 28, 127, 128, 1000, MAX_BLOB_DATA]) {
      const d = randomBytes(n);
      expect(Buffer.from(decodeBlob(encodeBlob(d)))).toEqual(Buffer.from(d));
    }
  });
  it("refuses a wrong size, version, high bits and bytes past the length", () => {
    const blob = encodeBlob(randomBytes(500));
    expect(() => decodeBlob(blob.subarray(1))).toThrow(/bytes, not/);
    const v = blob.slice(); v[1] = 1;
    expect(() => decodeBlob(v)).toThrow(/encoding version 1/);
    const h = blob.slice(); h[64] = 0xc0;
    expect(() => decodeBlob(h)).toThrow(/high bits/);
    const tail = blob.slice(); tail[BLOB_SIZE - 5] = 1;
    expect(() => decodeBlob(tail)).toThrow(/non-zero bytes after/);
  });
});

describe("find an anchor tx in one batcher tx (calldata or blob)", () => {
  it("finds the L2 block by timestamp and its tx; names the channel or block when it fails", async () => {
    const txs = await signedTxs();
    const id = randomBytes(16);
    const idHex = `0x${Buffer.from(id).toString("hex")}`;
    const ch = deflateSync(concatBytes([
      batchItem(0, singularBatch(1_700_000_002n, 5n, [txs[3]!])),
      batchItem(1, spanBatch(4n, 6n, [true, false], [[txs[0]!], [txs[1]!, txs[2]!]])),
    ]));
    const blob = encodeBlob(batcherData(frame(id, 0, ch, true)));
    const payload = decodeBlob(blob);
    const anchor = keccak256(txs[1]!);
    const hit = findTxInBatcherData([payload], ctx, 1_700_000_006n, anchor);
    expect(hit.channelId).toBe(idHex);
    expect(hit.l1OriginNumber).toBe(6n);
    expect(blocksInBatcherData([payload], ctx).blocks.map((b) => b.timestamp)).toEqual([1_700_000_002n, 1_700_000_004n, 1_700_000_006n]);
    expect(() => findTxInBatcherData([payload], ctx, 1_700_000_004n, anchor)).toThrow(new RegExp(`channel ${idHex} does not carry tx`));
    expect(() => findTxInBatcherData([payload], ctx, 1_700_000_008n, anchor)).toThrow(/no L2 block with timestamp 1700000008/);
    // A tampered frame byte inside the compressed channel is refused (decompress or decode fails, or the hash differs).
    const bad = batcherData(frame(id, 0, ch, true)); bad[60] = bad[60]! ^ 0xff;
    expect(() => findTxInBatcherData([bad], ctx, 1_700_000_006n, anchor)).toThrow();
  });
});
