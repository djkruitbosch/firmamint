// FM-31 part 1 (E5 publication): decode OP Stack batcher data, with no chain and no chain library. SIMULATED /
// PROTOTYPE. Input is what a batcher tx posts to the BatchInbox on L1: its calldata, or the data decoded from one of
// its blobs (EIP-4844). Output is the channels in it and the L2 blocks and transactions those channels carry, so the
// offline check can show that an anchor's L2 block (and its anchor tx) was published in that L1 tx.
//
// Formats follow the OP Stack derivation spec (specs.optimism.io, protocol/derivation and fjord/delta):
//   batcher data  = derivation_version (0x00) ++ frame*
//   frame         = channel_id (16) ++ frame_number (u16 BE) ++ frame_data_length (u32 BE) ++ frame_data ++ is_last (1)
//   channel       = frame_data of frames 0..n in order (the last one has is_last = 1), compressed with zlib, or
//                   brotli behind a 0x01 version byte (Fjord)
//   channel data  = rlp_string(batch_type ++ batch)*; type 0x00 singular batch, 0x01 span batch (Delta)
//   blob (v0)     = 4096 field elements; 4 x 31 bytes + 3 bytes from the 4 top bytes per round; length in bytes 2-4
// Everything here is plain TypeScript plus node:zlib; keccak comes from keccak.ts (see there for why).

import { brotliDecompressSync, constants as zc, inflateSync } from "node:zlib";
import { keccak256Bytes } from "./keccak.js";
import { concatBytes, rlpDecode, rlpEncode, type RlpItem } from "./rlp.js";

export const DERIVATION_VERSION_0 = 0x00;
export const MAX_FRAME_DATA = 1_000_000;
/** Fjord's MaxRLPBytesPerChannel; the decompressed channel is cut off here, as op-node does. */
export const MAX_CHANNEL_BYTES = 100_000_000;
export const BLOB_SIZE = 4096 * 32;
export const MAX_BLOB_DATA = (4 * 31 + 3) * 1024 - 4; // 130044
const CHANNEL_VERSION_BROTLI = 0x01;

export interface Frame {
  channelId: string; // 0x + 32 hex
  frameNumber: number;
  data: Uint8Array;
  isLast: boolean;
}

const hex = (b: Uint8Array): `0x${string}` => `0x${Buffer.from(b).toString("hex")}`;

class Reader {
  pos = 0;
  constructor(readonly buf: Uint8Array, readonly what: string) {}
  get left(): number { return this.buf.length - this.pos; }
  take(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.buf.length) throw new Error(`${this.what}: truncated`);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  u8(): number { return this.take(1)[0]!; }
  uint(n: number): number { let v = 0; for (const b of this.take(n)) v = v * 256 + b; return v; }
  /** Unsigned LEB128 (Go's binary.Uvarint), at most 10 bytes, returned as bigint. */
  uvarint(): bigint {
    let v = 0n;
    for (let i = 0; i < 10; i++) {
      const b = this.u8();
      v |= BigInt(b & 0x7f) << BigInt(7 * i);
      if ((b & 0x80) === 0) {
        if (i > 0 && b === 0) throw new Error(`${this.what}: non-minimal uvarint`);
        return v;
      }
    }
    throw new Error(`${this.what}: uvarint overflow`);
  }
  uvarintNum(max: number): number {
    const v = this.uvarint();
    if (v > BigInt(max)) throw new Error(`${this.what}: value ${v} above ${max}`);
    return Number(v);
  }
}

// ---------------------------------------------------------------------------------------------------- frames

/** Parse batcher data (calldata or decoded blob data) into its frames. Throws on any malformed byte. */
export function parseFrames(data: Uint8Array): Frame[] {
  if (data.length === 0) throw new Error("batcher data: empty");
  if (data[0] !== DERIVATION_VERSION_0) throw new Error(`batcher data: unknown derivation version ${data[0]}`);
  const r = new Reader(data.subarray(1), "frame");
  const frames: Frame[] = [];
  while (r.left > 0) {
    const channelId = hex(r.take(16));
    const frameNumber = r.uint(2);
    const len = r.uint(4);
    if (len > MAX_FRAME_DATA) throw new Error(`frame: data length ${len} above ${MAX_FRAME_DATA}`);
    const frameData = r.take(len);
    const last = r.u8();
    if (last > 1) throw new Error(`frame: is_last byte ${last}`);
    frames.push({ channelId, frameNumber, data: frameData, isLast: last === 1 });
  }
  if (frames.length === 0) throw new Error("batcher data: no frames");
  return frames;
}

/**
 * Group frames into complete channels (frames 0..n, n is_last, no gap, no duplicate). A channel that is not complete
 * in these frames is returned under `incomplete` (it may span several batcher txs; the caller adds the other frames).
 */
export function assembleChannels(frames: readonly Frame[]): { complete: Map<string, Uint8Array>; incomplete: string[] } {
  const by = new Map<string, Map<number, Frame>>();
  for (const f of frames) {
    const m = by.get(f.channelId) ?? new Map<number, Frame>();
    if (m.has(f.frameNumber)) throw new Error(`channel ${f.channelId}: duplicate frame ${f.frameNumber}`);
    m.set(f.frameNumber, f);
    by.set(f.channelId, m);
  }
  const complete = new Map<string, Uint8Array>();
  const incomplete: string[] = [];
  for (const [id, m] of by) {
    const last = [...m.values()].filter((f) => f.isLast);
    if (last.length > 1) throw new Error(`channel ${id}: more than one last frame`);
    if (last.length === 0) { incomplete.push(id); continue; }
    const n = last[0]!.frameNumber;
    if ([...m.keys()].some((k) => k > n)) throw new Error(`channel ${id}: frame after the last frame`);
    const parts: Uint8Array[] = [];
    let ok = true;
    for (let i = 0; i <= n; i++) {
      const f = m.get(i);
      if (!f) { ok = false; break; }
      parts.push(f.data);
    }
    if (ok) complete.set(id, concatBytes(parts)); else incomplete.push(id);
  }
  return { complete, incomplete };
}

/** Decompress a channel: zlib (CMF low nibble 8 or 15) or brotli behind a 0x01 byte. */
export function decompressChannel(compressed: Uint8Array): Uint8Array {
  if (compressed.length === 0) throw new Error("channel: empty");
  const first = compressed[0]!;
  const opts = { maxOutputLength: MAX_CHANNEL_BYTES, finishFlush: zc.Z_SYNC_FLUSH };
  try {
    if ((first & 0x0f) === 0x08 || (first & 0x0f) === 0x0f) return new Uint8Array(inflateSync(compressed, opts));
    if (first === CHANNEL_VERSION_BROTLI) {
      return new Uint8Array(brotliDecompressSync(compressed.subarray(1), {
        maxOutputLength: MAX_CHANNEL_BYTES, finishFlush: zc.BROTLI_OPERATION_FLUSH,
      }));
    }
  } catch (e) {
    throw new Error(`channel: decompress failed (${(e as Error).message})`);
  }
  throw new Error(`channel: unknown compression byte 0x${first.toString(16)}`);
}

// ---------------------------------------------------------------------------------------------------- batches

export interface SingularBatch {
  type: "singular";
  parentHash: `0x${string}`;
  epochNumber: bigint;
  epochHash: `0x${string}`;
  timestamp: bigint;
  /** Opaque tx encodings (typed: type ++ rlp; legacy: rlp), as in the L2 block. */
  txs: Uint8Array[];
}

export interface SpanBlock {
  timestamp: bigint;
  l1OriginNumber: bigint;
  txs: Uint8Array[];
}

export interface SpanBatch {
  type: "span";
  relTimestamp: bigint;
  l1OriginNum: bigint; // L1 origin number of the last block
  parentCheck: `0x${string}`; // first 20 bytes of the parent L2 block hash
  l1OriginCheck: `0x${string}`; // first 20 bytes of the last block's L1 origin hash
  blocks: SpanBlock[];
}

export type Batch = SingularBatch | SpanBatch;

export interface SpanContext {
  /** L2 genesis timestamp and block time (rollup config), to turn rel_timestamp into block timestamps. */
  genesisTimestamp: bigint;
  blockTime: bigint;
  /** L2 chain id, to rebuild the signed tx bytes (and hashes) from a span batch. */
  chainId: bigint;
}

function bytesOf(item: RlpItem | undefined, what: string): Uint8Array {
  if (!(item instanceof Uint8Array)) throw new Error(`${what}: not a byte string`);
  return item;
}
function uintOf(item: RlpItem | undefined, what: string): bigint {
  const b = bytesOf(item, what);
  if (b.length > 0 && b[0] === 0) throw new Error(`${what}: leading zero`);
  return b.length === 0 ? 0n : BigInt(hex(b));
}
/** Minimal big-endian bytes of a non-negative integer (RLP's integer form). */
function intBytes(v: bigint): Uint8Array {
  if (v === 0n) return new Uint8Array(0);
  let h = v.toString(16);
  if (h.length % 2) h = `0${h}`;
  return Uint8Array.from(Buffer.from(h, "hex"));
}
function stripZeros(b: Uint8Array): Uint8Array {
  let i = 0;
  while (i < b.length && b[i] === 0) i++;
  return b.subarray(i);
}

/** End offset of the RLP item starting at `at` (header only; the body is not checked here). */
function rlpItemEnd(data: Uint8Array, at: number): number {
  const p = data[at];
  if (p === undefined) throw new Error("rlp stream: truncated");
  const long = (n: number) => {
    if (at + 1 + n > data.length) throw new Error("rlp stream: truncated length");
    let len = 0;
    for (let i = 0; i < n; i++) len = len * 256 + data[at + 1 + i]!;
    return at + 1 + n + len;
  };
  let end: number;
  if (p < 0x80) end = at + 1;
  else if (p <= 0xb7) end = at + 1 + (p - 0x80);
  else if (p <= 0xbf) end = long(p - 0xb7);
  else if (p <= 0xf7) end = at + 1 + (p - 0xc0);
  else end = long(p - 0xf7);
  if (end > data.length) throw new Error("rlp stream: truncated item");
  return end;
}

/** Split a decompressed channel into its batches. */
export function decodeChannelBatches(channel: Uint8Array, ctx: SpanContext): Batch[] {
  const out: Batch[] = [];
  let pos = 0;
  while (pos < channel.length) {
    const end = rlpItemEnd(channel, pos);
    const b = bytesOf(rlpDecode(channel.subarray(pos, end)), "batch");
    pos = end;
    if (b.length === 0) throw new Error("batch: empty");
    if (b[0] === 0x00) out.push(decodeSingular(b.subarray(1)));
    else if (b[0] === 0x01) out.push(decodeSpan(b.subarray(1), ctx));
    else throw new Error(`batch: unknown type ${b[0]}`);
  }
  return out;
}

function decodeSingular(body: Uint8Array): SingularBatch {
  const it = rlpDecode(body);
  if (!Array.isArray(it) || it.length !== 5) throw new Error("singular batch: not a 5-item list");
  const txList = it[4];
  if (!Array.isArray(txList)) throw new Error("singular batch: tx list is not a list");
  // FM-31 part 6 (part 1 note 5): both hashes must be 32 bytes.
  const h32 = (x: RlpItem | undefined, what: string): ReturnType<typeof hex> => {
    const b = bytesOf(x, what);
    if (b.length !== 32) throw new Error(`${what} is ${b.length} bytes, expected 32`);
    return hex(b);
  };
  return {
    type: "singular",
    parentHash: h32(it[0], "singular batch parent_hash"),
    epochNumber: uintOf(it[1], "singular batch epoch_number"),
    epochHash: h32(it[2], "singular batch epoch_hash"),
    timestamp: uintOf(it[3], "singular batch timestamp"),
    txs: txList.map((t, i) => bytesOf(t, `singular batch tx ${i}`)),
  };
}

/** Bitlist as op-node writes it: ceil(n/8) bytes, a big-endian integer, bit i = item i. */
function readBits(r: Reader, n: number): boolean[] {
  const buf = r.take(Math.ceil(n / 8));
  const v = buf.length === 0 ? 0n : BigInt(hex(buf));
  if (v >> BigInt(n) !== 0n) throw new Error(`${r.what}: bitlist longer than ${n} bits`);
  return Array.from({ length: n }, (_, i) => ((v >> BigInt(i)) & 1n) === 1n);
}

const MAX_SPAN_BLOCKS = 10_000_000;
const MAX_SPAN_TXS = 10_000_000;

function decodeSpan(body: Uint8Array, ctx: SpanContext): SpanBatch {
  const r = new Reader(body, "span batch");
  const relTimestamp = r.uvarint();
  const l1OriginNum = r.uvarint();
  const parentCheck = hex(r.take(20));
  const l1OriginCheck = hex(r.take(20));
  const blockCount = r.uvarintNum(MAX_SPAN_BLOCKS);
  if (blockCount === 0) throw new Error("span batch: zero blocks");
  const originBits = readBits(r, blockCount);
  const txCounts: number[] = [];
  let total = 0;
  for (let i = 0; i < blockCount; i++) {
    const c = r.uvarintNum(MAX_SPAN_TXS);
    txCounts.push(c);
    total += c;
    if (total > MAX_SPAN_TXS) throw new Error("span batch: too many txs");
  }
  const creation = readBits(r, total);
  const yParity = readBits(r, total);
  const sigs = Array.from({ length: total }, () => ({ r: r.take(32), s: r.take(32) }));
  const tos = creation.map((c) => (c ? new Uint8Array(0) : r.take(20)));
  const datas: { type: number; fields: RlpItem[] }[] = [];
  for (let i = 0; i < total; i++) {
    const p = r.buf[r.pos];
    if (p === undefined) throw new Error("span batch: truncated tx data");
    let type = 0;
    // FM-31 part 6 (part 1 note 1): type 4 (EIP-7702 set-code, in span batches since Isthmus) next to 1 and 2.
    if (p < 0xc0) { type = r.u8(); if (type !== 1 && type !== 2 && type !== 4) throw new Error(`span batch: unsupported tx type ${type}`); }
    const end = rlpItemEnd(r.buf, r.pos);
    const item = rlpDecode(r.take(end - r.pos));
    const want = type === 0 ? 3 : type === 1 ? 4 : type === 2 ? 5 : 6;
    if (!Array.isArray(item) || item.length !== want) throw new Error(`span batch: tx data of type ${type} is not a ${want}-item list`);
    datas.push({ type, fields: item });
  }
  const nonces = Array.from({ length: total }, () => r.uvarint());
  const gases = Array.from({ length: total }, () => r.uvarint());
  const legacyCount = datas.filter((d) => d.type === 0).length;
  const protectedBits = readBits(r, legacyCount);
  if (r.left !== 0) throw new Error("span batch: trailing bytes");

  // Rebuild each signed tx (the bytes the L2 block holds, so keccak = the tx hash).
  const txs: Uint8Array[] = [];
  let legacyIdx = 0;
  for (let i = 0; i < total; i++) {
    const d = datas[i]!;
    const sig = sigs[i]!;
    const rr = stripZeros(sig.r);
    const ss = stripZeros(sig.s);
    const nonce = intBytes(nonces[i]!);
    const gas = intBytes(gases[i]!);
    const to = tos[i]!;
    const yp = yParity[i]! ? 1n : 0n;
    const chainId = intBytes(ctx.chainId);
    if (d.type === 0) {
      const [value, gasPrice, data] = d.fields;
      const v = protectedBits[legacyIdx++] ? ctx.chainId * 2n + 35n + yp : 27n + yp;
      txs.push(rlpEncode([nonce, bytesOf(gasPrice, "gas_price"), gas, to, bytesOf(value, "value"), bytesOf(data, "data"), intBytes(v), rr, ss]));
    } else if (d.type === 1) {
      const [value, gasPrice, data, access] = d.fields;
      txs.push(concatBytes([Uint8Array.of(1), rlpEncode([chainId, nonce, bytesOf(gasPrice, "gas_price"), gas, to, bytesOf(value, "value"), bytesOf(data, "data"), access!, intBytes(yp), rr, ss])]));
    } else if (d.type === 4) {
      // op-node spanBatchSetCodeTxData: [value, tip, max_fee, data, access_list, authorization_list]. A set-code tx
      // always has a `to` (op-node refuses a contract-creation bit on it).
      if (to.length === 0) throw new Error(`span batch: tx ${i} of type 4 has the contract-creation bit`);
      const [value, tip, maxFee, data, access, auth] = d.fields;
      if (!Array.isArray(access) || !Array.isArray(auth)) throw new Error(`span batch: tx ${i} of type 4: access or authorization list is not a list`);
      txs.push(concatBytes([Uint8Array.of(4), rlpEncode([chainId, nonce, bytesOf(tip, "max_priority_fee"), bytesOf(maxFee, "max_fee"), gas, to, bytesOf(value, "value"), bytesOf(data, "data"), access, auth, intBytes(yp), rr, ss])]));
    } else {
      const [value, tip, maxFee, data, access] = d.fields;
      txs.push(concatBytes([Uint8Array.of(2), rlpEncode([chainId, nonce, bytesOf(tip, "max_priority_fee"), bytesOf(maxFee, "max_fee"), gas, to, bytesOf(value, "value"), bytesOf(data, "data"), access!, intBytes(yp), rr, ss])]));
    }
  }

  // Block timestamps and L1 origins: origin bit i = block i moved to a new L1 origin; the last block's origin is
  // l1OriginNum, so earlier blocks count back.
  const blocks: SpanBlock[] = [];
  const first = ctx.genesisTimestamp + relTimestamp;
  let origin = l1OriginNum;
  const origins: bigint[] = new Array(blockCount);
  for (let i = blockCount - 1; i >= 0; i--) {
    origins[i] = origin;
    if (originBits[i] && i > 0) origin -= 1n;
  }
  let t = 0;
  for (let i = 0; i < blockCount; i++) {
    blocks.push({ timestamp: first + BigInt(i) * ctx.blockTime, l1OriginNumber: origins[i]!, txs: txs.slice(t, t + txCounts[i]!) });
    t += txCounts[i]!;
  }
  return { type: "span", relTimestamp, l1OriginNum, parentCheck, l1OriginCheck, blocks };
}

// ---------------------------------------------------------------------------------------------------- blobs

/** Decode an OP Stack blob (encoding version 0) into the batcher data it carries. */
export function decodeBlob(blob: Uint8Array): Uint8Array {
  if (blob.length !== BLOB_SIZE) throw new Error(`blob: ${blob.length} bytes, not ${BLOB_SIZE}`);
  if (blob[1] !== 0) throw new Error(`blob: unknown encoding version ${blob[1]}`);
  const outLen = (blob[2]! << 16) | (blob[3]! << 8) | blob[4]!;
  if (outLen > MAX_BLOB_DATA) throw new Error(`blob: length ${outLen} above ${MAX_BLOB_DATA}`);
  const data = new Uint8Array(BLOB_SIZE);
  data.set(blob.subarray(5, 32), 0);
  let opos = 28;
  let ipos = 32;
  const enc = [0, 0, 0, 0];
  const fe = (): number => {
    const b = blob[ipos]!;
    if (b & 0xc0) throw new Error(`blob: field element at ${ipos / 32} has high bits set`);
    data.set(blob.subarray(ipos + 1, ipos + 32), opos);
    opos += 32;
    ipos += 32;
    return b;
  };
  const reassemble = () => {
    opos--;
    const x = (enc[0]! & 0x3f) | ((enc[1]! & 0x30) << 2);
    const y = (enc[1]! & 0x0f) | ((enc[3]! & 0x0f) << 4);
    const z = (enc[2]! & 0x3f) | ((enc[3]! & 0x30) << 2);
    data[opos - 32] = z;
    data[opos - 64] = y;
    data[opos - 96] = x;
  };
  if (blob[0]! & 0xc0) throw new Error("blob: field element 0 has high bits set");
  enc[0] = blob[0]!;
  for (let i = 1; i < 4; i++) enc[i] = fe();
  reassemble();
  for (let round = 1; round < 1024; round++) {
    for (let j = 0; j < 4; j++) enc[j] = fe();
    reassemble();
  }
  for (let i = outLen; i < MAX_BLOB_DATA; i++) if (data[i] !== 0) throw new Error("blob: non-zero bytes after the data length");
  return data.slice(0, outLen);
}

// ---------------------------------------------------------------------------------------------------- lookup

export interface L2BlockInBatch {
  channelId: string;
  timestamp: bigint;
  l1OriginNumber: bigint;
  txHashes: `0x${string}`[];
}

/**
 * Everything one batcher tx publishes, from its data payloads (calldata, or each blob decoded): the L2 blocks of
 * every channel that is complete in it. Frames of a channel that also needs frames from other txs are listed under
 * `incomplete` (pass all payloads of those txs together to resolve them).
 */
export function blocksInBatcherData(payloads: readonly Uint8Array[], ctx: SpanContext): { blocks: L2BlockInBatch[]; incomplete: string[] } {
  const frames = payloads.flatMap((p) => parseFrames(p));
  const { complete, incomplete } = assembleChannels(frames);
  const blocks: L2BlockInBatch[] = [];
  for (const [channelId, compressed] of complete) {
    for (const b of decodeChannelBatches(decompressChannel(compressed), ctx)) {
      const list = b.type === "singular"
        ? [{ timestamp: b.timestamp, l1OriginNumber: b.epochNumber, txs: b.txs }]
        : b.blocks;
      for (const blk of list) {
        blocks.push({ channelId, timestamp: blk.timestamp, l1OriginNumber: blk.l1OriginNumber, txHashes: blk.txs.map((t) => hex(keccak256Bytes(t))) });
      }
    }
  }
  return { blocks, incomplete };
}

/**
 * Find the L2 block with `timestamp` in one batcher tx's payloads and check it carries `txHash`. Throws, naming the
 * channel or the block, when the block is missing, the tx is not in it, or any frame or batch is malformed.
 */
export function findTxInBatcherData(
  payloads: readonly Uint8Array[], ctx: SpanContext, timestamp: bigint, txHash: string,
): L2BlockInBatch {
  const { blocks, incomplete } = blocksInBatcherData(payloads, ctx);
  const blk = blocks.find((b) => b.timestamp === timestamp);
  if (!blk) {
    const more = incomplete.length ? ` (incomplete channels: ${incomplete.join(", ")})` : "";
    throw new Error(`batch: no L2 block with timestamp ${timestamp} in this batcher data${more}`);
  }
  if (!blk.txHashes.includes(txHash.toLowerCase() as `0x${string}`)) {
    throw new Error(`batch: L2 block ${timestamp} in channel ${blk.channelId} does not carry tx ${txHash}`);
  }
  return blk;
}
