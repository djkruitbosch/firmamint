// Anchor tx inclusion proof (FM-30, exit criterion E5). SIMULATED / PROTOTYPE.
//
// For one anchored batch the export bundle carries:
//   header_rlp    the RLP of the L2 block header; keccak256(header_rlp) must be the receipt's l2_block_hash, and the
//                 header's number must be l2_block
//   tx_index      the anchor tx's index in that block
//   receipt       the anchor tx's receipt in its consensus encoding (EIP-2718 typed, as in the receipts trie)
//   proof         the Merkle-Patricia nodes from the header's receiptsRoot to that receipt (key = rlp(tx_index))
//   anchor_contract  the AuditAnchor address whose BatchAnchored log the receipt must hold
// `verifyInclusion` checks all of it with no chain call: header -> block hash, proof -> receiptsRoot, receipt status 1,
// and a BatchAnchored(instanceId, batchId, root, count, anchorKey) log of that contract with this batch's root, count,
// batch id (keccak256 of the utf8 id) and an instance id whose uuid is this instance.
//
// Building it (`buildInclusion`) takes the block and its receipts as the RPC returns them (JSON, hex quantities) and
// re-encodes them; the receipts root it gets must equal the header's, so a wrong encoding is caught at export time.
// The OP Stack deposit receipt (type 0x7e) carries depositNonce and depositReceiptVersion after the four common fields.
// No chain library here (src/adapter/ only): keccak.ts and rlp.ts are plain TypeScript.

import { keccak256Bytes, keccak256Hex } from "./keccak.js";
import { concatBytes, rlpDecode, rlpEncode, type RlpItem } from "./rlp.js";
import type { Hex32 } from "./canonical.js";

type Hex = `0x${string}`;

/** A block header as eth_getBlockByNumber returns it (only the consensus fields are read). */
export interface RawHeader {
  hash: string; number: string;
  parentHash: string; sha3Uncles: string; miner: string; stateRoot: string; transactionsRoot: string;
  receiptsRoot: string; logsBloom: string; difficulty: string; gasLimit: string; gasUsed: string;
  timestamp: string; extraData: string; mixHash: string; nonce: string;
  baseFeePerGas?: string; withdrawalsRoot?: string; blobGasUsed?: string; excessBlobGas?: string;
  parentBeaconBlockRoot?: string; requestsHash?: string;
  [k: string]: unknown;
}

/** A receipt as eth_getTransactionReceipt / eth_getBlockReceipts returns it. */
export interface RawReceipt {
  transactionHash: string; transactionIndex: string; type?: string; status?: string; root?: string;
  cumulativeGasUsed: string; logsBloom: string;
  logs: { address: string; topics: string[]; data: string }[];
  depositNonce?: string | null; depositReceiptVersion?: string | null;
  [k: string]: unknown;
}

export interface AnchorInclusion {
  header_rlp: Hex;
  tx_index: number;
  receipt: Hex;
  proof: Hex[];
  anchor_contract: Hex;
}

/** topic0 of AuditAnchor's BatchAnchored(bytes32 indexed instanceId, bytes32 indexed batchId, bytes32 root, uint32 count, address indexed anchorKey). */
export const BATCH_ANCHORED_TOPIC = keccak256Hex(new TextEncoder().encode("BatchAnchored(bytes32,bytes32,bytes32,uint32,address)"));

// ---- hex helpers -----------------------------------------------------------------------------------------------

function bytes(hex: string, what: string): Uint8Array {
  if (typeof hex !== "string" || !/^0x([0-9a-fA-F]{2})*$/.test(hex)) throw new Error(`${what}: not even-length hex`);
  return Uint8Array.from(Buffer.from(hex.slice(2), "hex"));
}

/** A JSON-RPC quantity (0x-hex, no leading zeros) as RLP's minimal big-endian bytes (zero = empty). */
function quantity(q: string, what: string): Uint8Array {
  if (typeof q !== "string" || !/^0x[0-9a-fA-F]+$/.test(q)) throw new Error(`${what}: not a hex quantity`);
  let h = q.slice(2).replace(/^0+/, "");
  if (h.length % 2) h = `0${h}`;
  return Uint8Array.from(Buffer.from(h, "hex"));
}

const toHex = (b: Uint8Array): Hex => `0x${Buffer.from(b).toString("hex")}`;
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && Buffer.compare(Buffer.from(a), Buffer.from(b)) === 0;
const bigOf = (b: Uint8Array) => (b.length === 0 ? 0n : BigInt(toHex(b)));

// ---- encodings -------------------------------------------------------------------------------------------------

const OPTIONAL_HEADER: readonly [keyof RawHeader, "q" | "b"][] = [
  ["baseFeePerGas", "q"], ["withdrawalsRoot", "b"], ["blobGasUsed", "q"], ["excessBlobGas", "q"],
  ["parentBeaconBlockRoot", "b"], ["requestsHash", "b"],
];

/** The header's RLP (London .. Prague / Isthmus fields, whichever the block has, in order). */
export function encodeHeader(h: RawHeader): Uint8Array {
  const fields: RlpItem[] = [
    bytes(h.parentHash, "parentHash"), bytes(h.sha3Uncles, "sha3Uncles"), bytes(h.miner, "miner"),
    bytes(h.stateRoot, "stateRoot"), bytes(h.transactionsRoot, "transactionsRoot"), bytes(h.receiptsRoot, "receiptsRoot"),
    bytes(h.logsBloom, "logsBloom"), quantity(h.difficulty, "difficulty"), quantity(h.number, "number"),
    quantity(h.gasLimit, "gasLimit"), quantity(h.gasUsed, "gasUsed"), quantity(h.timestamp, "timestamp"),
    bytes(h.extraData, "extraData"), bytes(h.mixHash, "mixHash"), bytes(h.nonce, "nonce"),
  ];
  let gap = false;
  for (const [k, kind] of OPTIONAL_HEADER) {
    const v = h[k];
    if (v === undefined || v === null) { gap = true; continue; }
    if (gap) throw new Error(`header: ${String(k)} present after a missing field`);
    fields.push(kind === "q" ? quantity(v as string, String(k)) : bytes(v as string, String(k)));
  }
  return rlpEncode(fields);
}

/** The receipt's consensus encoding (what the receipts trie holds). */
export function encodeReceipt(r: RawReceipt): Uint8Array {
  if (r.status === undefined || r.status === null) throw new Error("receipt: pre-Byzantium receipt (no status)");
  const status = quantity(r.status, "status");
  const fields: RlpItem[] = [
    status, quantity(r.cumulativeGasUsed, "cumulativeGasUsed"), bytes(r.logsBloom, "logsBloom"),
    (r.logs ?? []).map((l) => [bytes(l.address, "log address"), l.topics.map((t) => bytes(t, "topic")), bytes(l.data, "log data")]),
  ];
  const type = Number(quantity(r.type ?? "0x0", "type").reduce((n, x) => n * 256 + x, 0));
  if (type === 0x7e) {
    if (r.depositNonce !== undefined && r.depositNonce !== null) fields.push(quantity(r.depositNonce, "depositNonce"));
    if (r.depositReceiptVersion !== undefined && r.depositReceiptVersion !== null) {
      fields.push(quantity(r.depositReceiptVersion, "depositReceiptVersion"));
    }
  }
  const body = rlpEncode(fields);
  if (type === 0) return body;
  if (type > 0x7f) throw new Error(`receipt: unknown type ${type}`);
  return concatBytes([Uint8Array.of(type), body]);
}

// ---- Merkle-Patricia trie (receipts) ---------------------------------------------------------------------------

function nibbles(key: Uint8Array): number[] {
  const out: number[] = [];
  for (const b of key) out.push(b >> 4, b & 0x0f);
  return out;
}

function hexPrefix(path: number[], leaf: boolean): Uint8Array {
  const flag = (leaf ? 2 : 0) + (path.length % 2);
  const all = path.length % 2 ? [flag, ...path] : [flag, 0, ...path];
  const out = new Uint8Array(all.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = (all[2 * i]! << 4) | all[2 * i + 1]!;
  return out;
}

function decodeHexPrefix(b: Uint8Array): { path: number[]; leaf: boolean } {
  if (b.length === 0) throw new Error("trie: empty path");
  const n = nibbles(b);
  const flag = n[0]!;
  if (flag > 3) throw new Error("trie: bad path flag");
  return { path: flag % 2 ? n.slice(1) : n.slice(2), leaf: flag >= 2 };
}

interface Entry { key: number[]; value: Uint8Array }

/** Reference to a node from its parent: the node itself if its RLP is under 32 bytes, else its hash. */
function ref(node: RlpItem): RlpItem {
  const enc = rlpEncode(node);
  return enc.length < 32 ? node : keccak256Bytes(enc);
}

/** Build the (sub)trie of `entries` at nibble `depth`; collects the encoded nodes on `target`'s path into `proof`. */
function build(entries: Entry[], depth: number, target: number[] | null, proof: Uint8Array[]): RlpItem {
  let node: RlpItem;
  if (entries.length === 1) {
    const e = entries[0]!;
    node = [hexPrefix(e.key.slice(depth), true), e.value];
  } else {
    let common = 0;
    const first = entries[0]!.key;
    while (entries.every((e) => e.key.length > depth + common && e.key[depth + common] === first[depth + common])) common++;
    if (common > 0) {
      const onPath = target !== null && target.slice(depth, depth + common).every((x, i) => x === first[depth + i]);
      node = [hexPrefix(first.slice(depth, depth + common), false), ref(build(entries, depth + common, onPath ? target : null, proof))];
    } else {
      const branch: RlpItem[] = [];
      for (let n = 0; n < 16; n++) {
        const sub = entries.filter((e) => e.key.length > depth && e.key[depth] === n);
        const onPath = target !== null && target[depth] === n;
        branch.push(sub.length ? ref(build(sub, depth + 1, onPath ? target : null, proof)) : new Uint8Array(0));
      }
      const here = entries.filter((e) => e.key.length === depth);
      if (here.length > 1) throw new Error("trie: duplicate key");
      branch.push(here[0]?.value ?? new Uint8Array(0));
      node = branch;
    }
  }
  if (target !== null) proof.push(rlpEncode(node)); // children push first; reversed at the end (root first)
  return node;
}

/** Receipts root of `values` (index i at key rlp(i)) and the proof for `index`. */
export function receiptsTrie(values: readonly Uint8Array[], index: number): { root: Uint8Array; proof: Uint8Array[] } {
  if (values.length === 0) throw new Error("trie: no receipts");
  const keyOf = (i: number) => nibbles(rlpEncode(quantity(`0x${i.toString(16)}`, "index")));
  const entries = values.map((value, i) => ({ key: keyOf(i), value }));
  const proof: Uint8Array[] = [];
  const root = build(entries, 0, keyOf(index), proof);
  proof.reverse();
  // A small node is embedded in its parent and not hashed on its own; keep only the root and hashed nodes.
  const kept = proof.filter((p, i) => i === 0 || p.length >= 32);
  return { root: keccak256Bytes(rlpEncode(root)), proof: kept };
}

/** Walk `proof` from `root` along `key`; the value there, or null if the proof shows it absent. Throws if malformed. */
export function verifyTrieProof(root: Uint8Array, key: Uint8Array, proof: readonly Uint8Array[]): Uint8Array | null {
  const path = nibbles(key);
  let pos = 0;
  let used = 0;
  let want: RlpItem = root;
  for (let step = 0; step < 4 * 64 + 2; step++) {
    let node: RlpItem;
    if (want instanceof Uint8Array) {
      if (want.length !== 32) throw new Error("trie: bad node reference");
      const enc = proof[used++];
      if (!enc || !eq(keccak256Bytes(enc), want)) throw new Error("trie: proof node does not hash to its reference");
      node = rlpDecode(enc);
    } else {
      node = want;
    }
    if (!Array.isArray(node)) throw new Error("trie: node is not a list");
    let next: RlpItem;
    if (node.length === 17) {
      if (pos === path.length) { const v = node[16]!; finish(used, proof); return v instanceof Uint8Array && v.length ? v : null; }
      next = node[path[pos]!]!;
      pos++;
    } else if (node.length === 2) {
      const hp = node[0];
      if (!(hp instanceof Uint8Array)) throw new Error("trie: bad path");
      const { path: p, leaf } = decodeHexPrefix(hp);
      if (!p.every((x, i) => path[pos + i] === x)) { finish(used, proof); return null; }
      pos += p.length;
      if (leaf) {
        finish(used, proof);
        const v = node[1];
        if (!(v instanceof Uint8Array)) throw new Error("trie: leaf value is a list");
        return pos === path.length ? v : null;
      }
      next = node[1]!;
    } else {
      throw new Error("trie: node of wrong size");
    }
    if (next instanceof Uint8Array && next.length === 0) { finish(used, proof); return null; }
    want = next;
  }
  throw new Error("trie: proof too deep");
}

function finish(used: number, proof: readonly Uint8Array[]): void {
  if (used !== proof.length) throw new Error("trie: proof has extra nodes");
}

// ---- build and verify ------------------------------------------------------------------------------------------

/**
 * The inclusion proof of the BatchAnchored log for `root` in block `header`, from that block's receipts (all of them,
 * in tx order). Throws if the re-encoded header or receipts don't give the block's hash / receiptsRoot, or if no
 * receipt holds that log.
 */
export function buildInclusion(
  header: RawHeader, receipts: readonly RawReceipt[], find: { anchorContract: string; root: Hex32; batchId: string; tx?: string },
): AnchorInclusion {
  const headerRlp = encodeHeader(header);
  if (keccak256Hex(headerRlp) !== header.hash.toLowerCase()) throw new Error(`block ${header.number}: re-encoded header does not hash to the block hash`);
  const sorted = [...receipts].sort((a, b) => Number(a.transactionIndex) - Number(b.transactionIndex));
  sorted.forEach((r, i) => { if (Number(r.transactionIndex) !== i) throw new Error(`block ${header.number}: receipts incomplete`); });
  const contract = find.anchorContract.toLowerCase();
  const batchTopic = keccak256Hex(new TextEncoder().encode(find.batchId));
  const idx = sorted.findIndex((r) => (find.tx === undefined || r.transactionHash.toLowerCase() === find.tx.toLowerCase())
    && r.logs.some((l) => l.address.toLowerCase() === contract && l.topics[0]?.toLowerCase() === BATCH_ANCHORED_TOPIC
      && l.topics[2]?.toLowerCase() === batchTopic && l.data.toLowerCase().startsWith(find.root.toLowerCase())));
  if (idx < 0) throw new Error(`block ${header.number}: no BatchAnchored log for batch ${find.batchId}`);
  const encoded = sorted.map(encodeReceipt);
  const { root, proof } = receiptsTrie(encoded, idx);
  if (toHex(root) !== header.receiptsRoot.toLowerCase()) throw new Error(`block ${header.number}: re-encoded receipts do not give the receiptsRoot`);
  return { header_rlp: toHex(headerRlp), tx_index: idx, receipt: toHex(encoded[idx]!), proof: proof.map(toHex), anchor_contract: contract as Hex };
}

/** The off-chain uuid of an on-chain bytes32 instance id (same rule as the EvmAdapter's uuidFromInstanceId). */
export function uuidOfInstanceTopic(id: Uint8Array): string {
  const h = Buffer.from(id.subarray(0, 16));
  h[6] = (h[6]! & 0x0f) | 0x80;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/**
 * Check an inclusion proof offline. Returns the problems (empty = proven): the header hashes to `l2BlockHash` and has
 * number `l2Block`; the proof leads from its receiptsRoot to the receipt; the receipt succeeded and holds the
 * BatchAnchored log for this instance, batch, root and count. Never throws.
 */
export function verifyInclusion(
  inc: AnchorInclusion, want: { instanceId: string; batchId: string; root: Hex32; count: number; l2Block: number; l2BlockHash: Hex32 },
): string[] {
  try {
    if (!inc || !Number.isSafeInteger(inc.tx_index) || inc.tx_index < 0 || !Array.isArray(inc.proof)) return ["inclusion proof malformed"];
    const headerRlp = bytes(inc.header_rlp, "header_rlp");
    if (keccak256Hex(headerRlp) !== want.l2BlockHash.toLowerCase()) return ["L2 block header does not hash to the L2 block hash"];
    const header = rlpDecode(headerRlp);
    if (!Array.isArray(header) || header.length < 15) return ["L2 block header malformed"];
    const [receiptsRoot, number] = [header[5], header[8]];
    if (!(receiptsRoot instanceof Uint8Array) || receiptsRoot.length !== 32 || !(number instanceof Uint8Array)) return ["L2 block header malformed"];
    if (bigOf(number) !== BigInt(want.l2Block)) return [`L2 block header is block ${bigOf(number)}, not ${want.l2Block}`];
    const receipt = bytes(inc.receipt, "receipt");
    const key = rlpEncode(quantity(`0x${inc.tx_index.toString(16)}`, "tx_index"));
    const atLeaf = verifyTrieProof(receiptsRoot, key, inc.proof.map((p) => bytes(p, "proof node")));
    if (atLeaf === null || !eq(atLeaf, receipt)) return ["receipt proof does not lead from the header's receiptsRoot to this receipt"];
    const body = receipt[0]! >= 0xc0 ? receipt : receipt.subarray(1);
    const fields = rlpDecode(body);
    if (!Array.isArray(fields) || fields.length < 4 || !Array.isArray(fields[3])) return ["receipt malformed"];
    if (!(fields[0] instanceof Uint8Array) || bigOf(fields[0]) !== 1n) return ["anchor tx did not succeed (receipt status is not 1)"];
    const contract = bytes(inc.anchor_contract, "anchor_contract");
    const topic0 = bytes(BATCH_ANCHORED_TOPIC, "topic");
    const batchTopic = keccak256Bytes(new TextEncoder().encode(want.batchId));
    const root = bytes(want.root, "root");
    const found = (fields[3] as RlpItem[]).some((log) => {
      if (!Array.isArray(log) || log.length !== 3) return false;
      const [addr, topics, data] = log;
      if (!(addr instanceof Uint8Array) || !eq(addr, contract) || !Array.isArray(topics) || topics.length !== 4) return false;
      if (!(data instanceof Uint8Array) || data.length !== 64) return false;
      const [t0, tInst, tBatch] = topics as Uint8Array[];
      return eq(t0!, topic0) && eq(tBatch!, batchTopic) && uuidOfInstanceTopic(tInst!) === want.instanceId
        && eq(data.subarray(0, 32), root) && bigOf(data.subarray(32, 64)) === BigInt(want.count);
    });
    if (!found) return ["receipt holds no BatchAnchored log of the anchor contract for this instance, batch, root and count"];
    return [];
  } catch (e) {
    return [`inclusion proof unreadable: ${e instanceof Error ? e.message : String(e)}`];
  }
}
