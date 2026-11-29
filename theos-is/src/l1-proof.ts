// FM-31 part 3 (E5 publication): the offline proof that an anchor's L2 block was published on L1, for the export
// bundle. SIMULATED / PROTOTYPE. No chain, no network, no chain library: plain TypeScript plus two crypto modules
// (@noble/curves secp256k1 to recover the batcher tx's sender; micro-eth-signer's KZG module with the Ethereum
// trusted setup, to check each blob against its commitment). Neither talks to a chain.
//
// What an anchor receipt's `l1_inclusion` carries (L1InclusionProof) and what `verifyL1InclusionProof` checks:
//   L2 side   l2_tx_raw + l2_tx_proof: the anchor tx at the receipt's tx_index in the L2 header's transactionsRoot
//             (the L2 header is the FM-30 `inclusion.header_rlp`, which hashes to the receipt's l2_block_hash). So the
//             anchor tx hash, L2 block number, hash and timestamp the batch search names are the anchored ones.
//   L1 side   one L1TxProof per batcher tx that carries a frame of the channel: the L1 header RLP (hashes to the
//             payload's l1_block_hash, number = l1_block), the raw tx and its proof in the header's transactionsRoot
//             at tx_index; the tx goes to the BatchInbox, its sender (recovered) is the batcher, its chain id is the
//             L1's. Calldata payload = the tx input. Blob payload = the tx's blob versioned hash at blob_index, which
//             is 0x01 ++ sha256(kzg_commitment)[1:], and the KZG proof shows the blob is the committed one.
//   Batches   the payloads rebuild the named channel; the channel holds the L2 block (by timestamp) and the anchor tx
//             (checkInclusionPayloads); `l1` (the inclusion block) is the L1 block of the last payload.
// Trust that stays outside the bundle (the reader's job, with L1 data only): the L1 block hashes are on the L1
// canonical chain, and the BatchInbox and batcher are the chain's (rollup config / SystemConfig at that L1 block).
// Fails closed and names the part (stricter than op-node in places; see batch-decoder.ts).

import { createHash } from "node:crypto";
import { secp256k1 } from "@noble/curves/secp256k1.js";
import { KZG } from "micro-eth-signer/kzg.js";
import { trustedSetup } from "@paulmillr/trusted-setups/small-kzg.js";
import {
  assembleChannels, decodeBlob, findTxInBatcherData, parseFrames, type Frame, type SpanContext,
} from "./batch-decoder.js";
import { verifyTrieProof } from "./inclusion.js";
import { keccak256Bytes } from "./keccak.js";
import { rlpDecode, rlpEncode, type RlpItem } from "./rlp.js";

/** L1 chain id → its OP Stack L2 chain id, the only pairs read or accepted. */
export const OP_PAIRS: ReadonlyMap<number, number> = new Map([
  [3151908, 2151908], // local OP devnet (devnet/env.sh, FM-5)
  [11155111, 11155420], // Sepolia → OP Sepolia
]);

/** One payload that carries frames of the inclusion channel: an L1 batcher tx's calldata, or one of its blobs. */
export interface InclusionPayload {
  l1_block: number;
  l1_block_hash: string;
  tx: string;
  tx_index: number;
  kind: "calldata" | "blob";
  /** Calldata hex, or the raw blob (131072 bytes) hex. */
  data: string;
  /** Blob only: its position in the tx's blob list, versioned hash, KZG commitment and proof (from the beacon API). */
  blob_index?: number;
  versioned_hash?: string;
  kzg_commitment?: string;
  kzg_proof?: string;
}

/** Where an L2 block's data was published on L1 (the batch inclusion block) and the data that shows it. */
export interface L1Inclusion {
  l1_chain_id: number;
  l2_chain_id: number;
  l2: { block: number; hash: string; timestamp: number; tx: string; l1_origin: number };
  /** The L1 block of the batcher tx whose frame completed the channel holding the L2 block. */
  l1: { block: number; hash: string; tx: string };
  batcher: string;
  batch_inbox: string;
  channel_id: string;
  /** Every payload with a frame of that channel, in L1 order (enough to rebuild the channel offline). */
  payloads: InclusionPayload[];
  /** Span batch context used to decode (L2 genesis time, block time, chain id). */
  span: { genesis_l2_time: number; block_time: number; chain_id: number };
}

/** One L1 batcher tx, proven against its L1 block header. */
export interface L1TxProof {
  header_rlp: string;
  tx_index: number;
  /** The tx's EIP-2718 encoding (what the transactions trie holds; keccak = the tx hash). */
  tx_raw: string;
  proof: string[];
}

/** The bundle's `l1_inclusion` of one anchor receipt (FM-31 part 3). */
export interface L1InclusionProof extends L1Inclusion {
  /** The anchor tx (EIP-2718) and its proof in the L2 header's transactionsRoot, at the anchor receipt's tx_index. */
  l2_tx_raw: string;
  l2_tx_proof: string[];
  /** One per distinct batcher tx among the payloads, in L1 order. */
  l1_txs: L1TxProof[];
}

// ------------------------------------------------------------------------------------------------ small helpers

const lc = (s: string) => s.toLowerCase();
const toHex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;
function toBytes(h: unknown, what: string): Uint8Array {
  if (typeof h !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(h)) throw new Error(`${what}: not even-length hex`);
  return Uint8Array.from(Buffer.from(h.slice(2), "hex"));
}
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const big = (b: RlpItem | undefined, what: string): bigint => {
  if (!(b instanceof Uint8Array)) throw new Error(`${what}: not a byte string`);
  return b.length === 0 ? 0n : BigInt(toHex(b));
};
/** A non-negative integer as RLP's minimal big-endian bytes (zero = empty). */
function minBytes(v: bigint | number): Uint8Array {
  let h = BigInt(v).toString(16);
  if (h === "0") return new Uint8Array(0);
  if (h.length % 2) h = `0${h}`;
  return Uint8Array.from(Buffer.from(h, "hex"));
}
const idxKey = (i: number) => rlpEncode(minBytes(i));

/** EIP-4844 versioned hash of a KZG commitment: 0x01 ++ sha256(commitment)[1:]. */
export function versionedHash(commitment: string): string {
  const h = createHash("sha256").update(toBytes(commitment, "kzg commitment")).digest();
  h[0] = 0x01;
  return toHex(h);
}

let kzg: KZG | null = null;
/** verify_blob_kzg_proof (EIP-4844): the blob is the polynomial the commitment commits to. */
export function verifyBlobKzg(blob: string, commitment: string, proof: string): boolean {
  kzg ??= new KZG(trustedSetup);
  try {
    return kzg.verifyBlobProof(lc(blob), lc(commitment), lc(proof));
  } catch {
    return false;
  }
}

// ------------------------------------------------------------------------------------------------ headers and txs

/** Hash, number, timestamp and transactionsRoot of an RLP block header (London or later). */
export function readHeader(headerRlp: string, what: string): { hash: string; number: number; timestamp: number; txRoot: Uint8Array } {
  const raw = toBytes(headerRlp, what);
  const h = rlpDecode(raw);
  if (!Array.isArray(h) || h.length < 15) throw new Error(`${what}: not a block header`);
  const txRoot = h[4];
  if (!(txRoot instanceof Uint8Array) || txRoot.length !== 32) throw new Error(`${what}: no transactionsRoot`);
  const number = big(h[8], `${what} number`);
  const timestamp = big(h[11], `${what} timestamp`);
  if (number > BigInt(Number.MAX_SAFE_INTEGER) || timestamp > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`${what}: number out of range`);
  return { hash: toHex(keccak256Bytes(raw)), number: Number(number), timestamp: Number(timestamp), txRoot };
}

/** The raw tx at `index` under `txRoot`, checked by its proof; throws naming `what`. */
function provenTx(txRoot: Uint8Array, index: number, raw: string, proof: unknown, what: string): Uint8Array {
  if (!Number.isSafeInteger(index) || index < 0 || !Array.isArray(proof)) throw new Error(`${what}: proof malformed`);
  const tx = toBytes(raw, `${what} raw tx`);
  const nodes = proof.map((p, i) => toBytes(p, `${what} proof node ${i}`));
  let leaf: Uint8Array | null;
  try { leaf = verifyTrieProof(txRoot, idxKey(index), nodes); } catch (e) { leaf = null; void e; }
  if (leaf === null || !eq(leaf, tx)) throw new Error(`${what}: tx proof does not lead from the header's transactionsRoot to this tx`);
  return tx;
}

export interface DecodedL1Tx {
  hash: string;
  type: number;
  chainId: bigint | null;
  to: string | null;
  input: Uint8Array;
  blobVersionedHashes: string[];
  from: string;
}

/** Decode a signed L1 tx (legacy / EIP-155, 2930, 1559, 4844) and recover its sender. Other types are refused. */
export function decodeL1Tx(raw: Uint8Array): DecodedL1Tx {
  if (raw.length === 0) throw new Error("tx: empty");
  const hash = toHex(keccak256Bytes(raw));
  const typed = raw[0]! < 0xc0;
  const type = typed ? raw[0]! : 0;
  const f = rlpDecode(typed ? raw.subarray(1) : raw);
  if (!Array.isArray(f)) throw new Error("tx: not a list");
  // Field layout per type: [index of `to`, of `data`, number of signed fields before y/v, r, s].
  const layout: Record<number, [number, number, number]> = { 0: [3, 5, 6], 1: [4, 6, 8], 2: [5, 7, 9], 3: [5, 7, 11] };
  const lay = layout[type];
  if (!lay) throw new Error(`tx: type ${type} is not a batcher tx type`);
  const [toAt, dataAt, nSigned] = lay;
  if (f.length !== nSigned + 3) throw new Error(`tx: type ${type} has ${f.length} fields`);
  const [v, r, s] = [big(f[nSigned], "tx v"), big(f[nSigned + 1], "tx r"), big(f[nSigned + 2], "tx s")];
  let chainId: bigint | null;
  let recovery: number;
  let preimage: Uint8Array;
  if (type === 0) {
    if (v === 27n || v === 28n) {
      chainId = null; recovery = Number(v - 27n);
      preimage = rlpEncode(f.slice(0, 6));
    } else if (v >= 35n) {
      chainId = (v - 35n) / 2n; recovery = Number((v - 35n) % 2n);
      preimage = rlpEncode([...f.slice(0, 6), minBytes(chainId), new Uint8Array(0), new Uint8Array(0)]);
    } else {
      throw new Error(`tx: legacy v ${v} is not 27, 28 or EIP-155`);
    }
  } else {
    chainId = big(f[0], "tx chain id");
    if (v > 1n) throw new Error(`tx: y parity ${v}`);
    recovery = Number(v);
    const body = rlpEncode(f.slice(0, nSigned));
    preimage = new Uint8Array(1 + body.length);
    preimage[0] = type;
    preimage.set(body, 1);
  }
  const sig = new Uint8Array(65);
  sig[0] = recovery;
  sig.set(toBytes(`0x${r.toString(16).padStart(64, "0")}`, "r"), 1);
  sig.set(toBytes(`0x${s.toString(16).padStart(64, "0")}`, "s"), 33);
  if (r === 0n || s === 0n || r >= secp256k1.Point.CURVE().n || s >= secp256k1.Point.CURVE().n) throw new Error("tx: bad signature values");
  const pub = secp256k1.recoverPublicKey(sig, keccak256Bytes(preimage), { prehash: false });
  const full = secp256k1.Point.fromBytes(pub).toBytes(false);
  const from = toHex(keccak256Bytes(full.subarray(1)).subarray(12));
  const toItem = f[toAt];
  if (!(toItem instanceof Uint8Array) || (toItem.length !== 0 && toItem.length !== 20)) throw new Error("tx: bad to");
  const input = f[dataAt];
  if (!(input instanceof Uint8Array)) throw new Error("tx: bad data");
  let blobVersionedHashes: string[] = [];
  if (type === 3) {
    const list = f[10];
    if (!Array.isArray(list) || list.some((x) => !(x instanceof Uint8Array) || x.length !== 32)) throw new Error("tx: bad blob versioned hashes");
    blobVersionedHashes = (list as Uint8Array[]).map(toHex);
  }
  return { hash, type, chainId, to: toItem.length ? toHex(toItem) : null, input, blobVersionedHashes, from };
}

// ------------------------------------------------------------------------------------------------ batches

/**
 * Check an L1Inclusion from its payloads alone (no chain, no L1 headers): each blob matches its versioned hash, the
 * payloads hold the named channel, the channel holds the L2 block (by timestamp) and that block carries the anchor
 * tx, and the last payload is the inclusion tx. Throws, naming the channel, the block or the payload. The L1 headers,
 * txs, senders and KZG proofs are checked by `verifyL1InclusionProof`.
 */
export function checkInclusionPayloads(inc: L1Inclusion): void {
  const ctx: SpanContext = { genesisTimestamp: BigInt(inc.span.genesis_l2_time), blockTime: BigInt(inc.span.block_time), chainId: BigInt(inc.span.chain_id) };
  const datas = inc.payloads.map((p) => {
    if (p.kind === "blob") {
      if (!p.kzg_commitment || versionedHash(p.kzg_commitment) !== p.versioned_hash) {
        throw new Error(`l1-inclusion: blob ${p.blob_index} of tx ${p.tx}: commitment does not match its versioned hash`);
      }
      return decodeBlob(toBytes(p.data, "blob"));
    }
    return toBytes(p.data, "calldata");
  });
  const seen = new Set<number>();
  const frames = datas.flatMap((d) => parseFrames(d))
    .filter((f) => f.channelId === inc.channel_id && !seen.has(f.frameNumber) && seen.add(f.frameNumber) !== undefined);
  if (frames.length === 0) throw new Error(`l1-inclusion: no frame of channel ${inc.channel_id} in the payloads`);
  const ch = assembleChannels(frames).complete.get(inc.channel_id);
  if (!ch) throw new Error(`l1-inclusion: channel ${inc.channel_id} is not complete in the payloads`);
  // findTxInBatcherData works on whole payloads; rebuild one payload with only this channel's frames.
  findTxInBatcherData([rebuildBatcherData(frames)], ctx, BigInt(inc.l2.timestamp), inc.l2.tx);
  const last = inc.payloads[inc.payloads.length - 1];
  if (!last || last.l1_block !== inc.l1.block || lc(last.tx) !== lc(inc.l1.tx) || lc(last.l1_block_hash) !== lc(inc.l1.hash)) {
    throw new Error(`l1-inclusion: the last payload is not the inclusion tx ${inc.l1.tx} (L1 block ${inc.l1.block})`);
  }
}

/** Batcher data (version 0) holding exactly these frames. */
function rebuildBatcherData(frames: readonly Frame[]): Uint8Array {
  const parts: Uint8Array[] = [Uint8Array.of(0)];
  for (const f of frames) {
    const h = new Uint8Array(22);
    h.set(toBytes(f.channelId, "channel id"), 0);
    new DataView(h.buffer).setUint16(16, f.frameNumber);
    new DataView(h.buffer).setUint32(18, f.data.length);
    parts.push(h, f.data, Uint8Array.of(f.isLast ? 1 : 0));
  }
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

// ------------------------------------------------------------------------------------------------ the offline check

export interface L1InclusionWant {
  /** The bundle's chain id (the L2). */
  l2ChainId: number;
  l2Block: number;
  l2BlockHash: string;
  /** The FM-30 L2 header RLP (already checked to hash to l2BlockHash) and the anchor tx's index in it. */
  l2HeaderRlp: string;
  l2TxIndex: number;
  /** The anchor tx hash the receipt names, or null when it says "already-on-chain". */
  anchorTx: string | null;
}

/**
 * Check one anchor's `l1_inclusion` with no chain call (see the header). Returns the problems; empty = the L2 block's
 * data, with the anchor tx, is proven to be in the named L1 batcher tx(s). Never throws.
 */
export function verifyL1InclusionProof(p: L1InclusionProof, want: L1InclusionWant): string[] {
  try {
    if (!p || typeof p !== "object" || !Array.isArray(p.payloads) || !Array.isArray(p.l1_txs) || !p.l2 || !p.l1 || !p.span) {
      return ["l1_inclusion malformed"];
    }
    if (OP_PAIRS.get(p.l1_chain_id) !== p.l2_chain_id || p.l2_chain_id !== want.l2ChainId || p.span.chain_id !== want.l2ChainId) {
      return [`l1_inclusion: chain pair L1 ${p.l1_chain_id} / L2 ${p.l2_chain_id} is not this bundle's OP Stack testnet pair`];
    }
    // L2 side: the anchor tx is in the anchored L2 block, and the block's number, hash and timestamp are the anchored ones.
    const l2h = readHeader(want.l2HeaderRlp, "L2 header");
    if (lc(l2h.hash) !== lc(want.l2BlockHash) || l2h.number !== want.l2Block) return ["l1_inclusion: L2 header is not the anchored block"];
    if (p.l2.block !== want.l2Block || lc(p.l2.hash) !== lc(want.l2BlockHash) || p.l2.timestamp !== l2h.timestamp) {
      return [`l1_inclusion: names L2 block ${p.l2.block} (time ${p.l2.timestamp}), not the anchored block ${want.l2Block} (time ${l2h.timestamp})`];
    }
    const l2Tx = provenTx(l2h.txRoot, want.l2TxIndex, p.l2_tx_raw, p.l2_tx_proof, "l1_inclusion: L2 anchor tx");
    const l2TxHash = toHex(keccak256Bytes(l2Tx));
    if (lc(p.l2.tx) !== l2TxHash || (want.anchorTx !== null && lc(want.anchorTx) !== l2TxHash)) {
      return ["l1_inclusion: the anchor tx it names is not the tx at the receipt's index in the L2 block"];
    }
    // L1 side: every batcher tx proven under its L1 header, from the batcher to the BatchInbox.
    const txs = new Map<string, DecodedL1Tx & { block: number; blockHash: string; index: number }>();
    const order: [number, number][] = [];
    for (const [i, t] of p.l1_txs.entries()) {
      const what = `l1_inclusion: L1 tx ${i}`;
      const h = readHeader(t?.header_rlp, `${what} header`);
      const raw = provenTx(h.txRoot, t.tx_index, t.tx_raw, t.proof, what);
      const d = decodeL1Tx(raw);
      if (d.chainId !== BigInt(p.l1_chain_id)) return [`${what} (${d.hash}): chain id ${d.chainId} is not L1 ${p.l1_chain_id}`];
      if (d.to === null || lc(d.to) !== lc(p.batch_inbox)) return [`${what} (${d.hash}): not sent to the BatchInbox`];
      if (lc(d.from) !== lc(p.batcher)) return [`${what} (${d.hash}): sender ${d.from} is not the batcher`];
      txs.set(d.hash, { ...d, block: h.number, blockHash: h.hash, index: t.tx_index });
      order.push([h.number, t.tx_index]);
    }
    for (let i = 1; i < order.length; i++) {
      const [a, b] = [order[i - 1]!, order[i]!];
      if (a[0] > b[0] || (a[0] === b[0] && a[1] >= b[1])) return ["l1_inclusion: L1 txs are not in L1 order"];
    }
    let lastAt: [number, number] = [-1, -1];
    for (const [i, pl] of p.payloads.entries()) {
      const what = `l1_inclusion: payload ${i} (${pl?.kind} of tx ${pl?.tx})`;
      const t = txs.get(lc(String(pl?.tx)));
      if (!t) return [`${what}: its L1 tx is not proven`];
      if (pl.l1_block !== t.block || lc(pl.l1_block_hash) !== lc(t.blockHash) || pl.tx_index !== t.index) return [`${what}: L1 block or index differs from the proven tx`];
      if (t.block < lastAt[0] || (t.block === lastAt[0] && t.index < lastAt[1])) return [`${what}: payloads are not in L1 order`];
      lastAt = [t.block, t.index];
      if (pl.kind === "calldata") {
        if (t.type === 3 || lc(pl.data) !== toHex(t.input)) return [`${what}: data is not the tx's calldata`];
      } else if (pl.kind === "blob") {
        const bi = pl.blob_index;
        if (t.type !== 3 || !Number.isSafeInteger(bi) || lc(String(pl.versioned_hash)) !== t.blobVersionedHashes[bi as number]) {
          return [`${what}: versioned hash is not the tx's blob ${bi}`];
        }
        if (!pl.kzg_commitment || versionedHash(pl.kzg_commitment) !== lc(String(pl.versioned_hash))) return [`${what}: commitment does not match the versioned hash`];
        if (!pl.kzg_proof || !verifyBlobKzg(pl.data, pl.kzg_commitment, pl.kzg_proof)) return [`${what}: KZG proof does not show the blob is the committed one`];
      } else {
        return [`${what}: unknown kind`];
      }
    }
    if (!txs.has(lc(p.l1.tx)) || txs.get(lc(p.l1.tx))!.block !== p.l1.block || lc(txs.get(lc(p.l1.tx))!.blockHash) !== lc(p.l1.hash)) {
      return ["l1_inclusion: the inclusion tx is not a proven L1 tx in the named L1 block"];
    }
    // Batches: the payloads hold the channel, the channel the L2 block and the anchor tx.
    checkInclusionPayloads(p);
    return [];
  } catch (e) {
    const m = e instanceof Error ? e.message : String(e);
    return [m.startsWith("l1_inclusion:") ? m : `l1_inclusion: ${m}`];
  }
}

// ------------------------------------------------------------------------------------------------ building

/** Transactions trie root of `raws` and the proof for `index` (same trie as receipts: key = rlp(index)). */
export { receiptsTrie as transactionsTrie } from "./inclusion.js";
