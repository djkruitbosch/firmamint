// FM-31 part 2 (E5 publication): find the L1 block whose batcher data carries an L2 block, on an OP Stack chain.
// SIMULATED / PROTOTYPE. Reads only: no key, no send, no value. Allowed pairs only: the local OP devnet (L1 3151908,
// L2 2151908) and, later, OP Sepolia (L1 Sepolia 11155111, L2 11155420); anything else is refused before any scan.
//
// How (OP Stack derivation spec, protocol/derivation):
//   1. op-node `optimism_rollupConfig`: BatchInbox, SystemConfig, genesis, block time, channel timeout, sequencing window.
//   2. The batcher: `SystemConfig.batcherHash()` on L1 (the rollup config's genesis batcher if the call gives nothing).
//   3. The L2 block (hash, timestamp, txs) from the L2 RPC; its L1 origin from op-node `optimism_outputAtBlock`.
//   4. Wait (bounded) until op-node's safe head reaches the block: then its data is on L1, at or before the L1 block the
//      derivation has read (`current_l1`).
//   5. Scan L1 blocks [origin - channel_timeout, min(current_l1, origin + seq_window_size)] for txs from the batcher to
//      the BatchInbox. Payload = the calldata, or each blob of a type-3 tx from the beacon API, checked against the tx's
//      versioned hash (0x01 ++ sha256(kzg_commitment)[1:]). Frames are joined per channel in L1 order; when a channel
//      completes, it is decoded (src/batch-decoder.ts); the channel that holds the L2 block's timestamp names the
//      inclusion block = the L1 block of the frame that completed it.
//   6. The anchor tx must be in that L2 block in the batch; the result is checked again from the kept payloads alone,
//      as the offline check (part 3) will.
// The KZG proof of each blob (blob ↔ commitment) is fetched and kept; src/l1-proof.ts verifies it offline (part 3),
// with the L1 headers and txs from buildL1InclusionProof. Fails closed: a malformed frame or batch in the range throws.
//
// Part 5 (OP Sepolia, no op-node; the provider has no `optimism_*` namespace, lead note 2026-11-28):
//   1'. The rollup config is a pinned value (`OP_SEPOLIA_ROLLUP`, superchain registry), checked on the chain where it
//       can be: L2 block 0's timestamp = genesis l2_time, `SystemConfig.batchInbox()` on L1 = the pinned BatchInbox
//       (part 7: or, where that getter is gone upstream, `SystemConfig.l2ChainId()` = the pinned L2 chain id), and
//       the L2 block's timestamp = l2_time + n × block_time. channel_timeout is the larger pre-Granite 300 (a wider scan).
//   3'. The L1 origin from the L2 `L1Block` predeploy (`number()`, `hash()` at the L2 block), hash-checked on L1.
//   4'. Safe: the L2 RPC's `safe` block ≥ the block; the scan's upper end is L1 `eth_blockNumber`.
//   2'. The batcher is read at both ends of the scanned range (part 2 review note 1); if it changed inside, refuse.
//   Blobs: `blob_sidecars` first; if the beacon refuses it (after Fulu, part 2 review note 4), `/eth/v1/beacon/blobs`
//   with the versioned hashes, and the commitment and proof are computed from the blob here (KZG, small trusted setup).
//   The offline check (src/l1-proof.ts) is unchanged: it checks versioned hash and KZG proof the same way.

import {
  assembleChannels, decodeBlob, decodeChannelBatches, decompressChannel, parseFrames, type Frame, type SpanContext,
} from "../batch-decoder.js";
import { encodeHeader, type RawHeader } from "../inclusion.js";
import { keccak256Bytes, keccak256Hex } from "../keccak.js";
import { KZG } from "micro-eth-signer/kzg.js";
import { trustedSetup } from "@paulmillr/trusted-setups/small-kzg.js";
import {
  OP_PAIRS, checkInclusionPayloads, transactionsTrie, versionedHash,
  type InclusionPayload, type L1Inclusion, type L1InclusionProof, type L1TxProof,
} from "../l1-proof.js";

/** One JSON-RPC call (`method`, `params`) → result; throws on an error answer. */
export type JsonRpc = (method: string, params: unknown[]) => Promise<unknown>;
/** One beacon API GET (`path` from `/eth/...`) → parsed JSON; throws on a non-200 answer. */
export type BeaconGet = (path: string) => Promise<unknown>;

export { OP_PAIRS, checkInclusionPayloads, versionedHash };
export type { InclusionPayload, L1Inclusion };

export interface InclusionEndpoints {
  l1: JsonRpc;
  l2: JsonRpc;
  /** op-node RPC (`optimism_*`). Null on a provider without it (OP Sepolia): then `rollup` must be given (part 5). */
  opNode: JsonRpc | null;
  /** L1 beacon API, needed only when the batcher posts blobs. */
  beacon: BeaconGet | null;
  /** A pinned rollup config, used only when `opNode` is null; checked on the chain before any scan. */
  rollup?: RollupInfo;
}

export interface RollupInfo {
  l1ChainId: number;
  l2ChainId: number;
  batchInbox: string; // lower case
  systemConfig: string; // lower case
  genesisBatcher: string; // lower case
  genesisL1: number;
  genesisL2Time: bigint;
  blockTime: bigint;
  seqWindowSize: number;
  channelTimeout: number;
}

/**
 * OP Sepolia's rollup config, pinned from the superchain registry (`superchain/configs/sepolia/op.toml`), for the
 * no-op-node path (part 5). SIMULATED / PROTOTYPE use only. The run checks batch_inbox (SystemConfig.batchInbox() on
 * L1), genesis l2_time (L2 block 0) and block_time (the L2 block's timestamp); genesis_l1 and seq_window only bound the
 * scan; channel_timeout is the pre-Granite 300 so the scan starts earlier than needed, never later; the genesis batcher
 * is used only if SystemConfig.batcherHash() gives nothing. Reviewer: compare with the registry.
 */
export const OP_SEPOLIA_ROLLUP: RollupInfo = Object.freeze({
  l1ChainId: 11155111,
  l2ChainId: 11155420,
  batchInbox: "0xff00000000000000000000000000000011155420",
  systemConfig: "0x034edd2a225f7f429a63e0f1d2084b9e0a93b538",
  genesisBatcher: "0x8f23bb38f531600e5d8fddaaec41f13fab46e98c",
  genesisL1: 4071408,
  genesisL2Time: 1691802540n,
  blockTime: 2n,
  seqWindowSize: 3600,
  channelTimeout: 300,
});

/** The L2 `L1Block` predeploy (OP Stack): its `number()` and `hash()` are the L1 origin of the block it is read at. */
export const L1_BLOCK_PREDEPLOY = "0x4200000000000000000000000000000000000015";

// ------------------------------------------------------------------------------------------------ small helpers

const lc = (s: string) => s.toLowerCase();
const isHex = (s: unknown, bytes?: number): s is string =>
  typeof s === "string" && /^0x[0-9a-fA-F]*$/.test(s) && s.length % 2 === 0 && (bytes === undefined || s.length === 2 + bytes * 2);
const num = (v: unknown, what: string): number => {
  if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) return v;
  if (typeof v === "string" && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) {
    const n = Number(BigInt(v));
    if (Number.isSafeInteger(n)) return n;
  }
  throw new Error(`l1-inclusion: ${what} is not a number (${JSON.stringify(v)})`);
};
const toBytes = (h: string) => Uint8Array.from(Buffer.from(h.slice(2), "hex"));
const toHex = (b: Uint8Array) => `0x${Buffer.from(b).toString("hex")}`;
const q = (n: number) => `0x${n.toString(16)}`;
const obj = (v: unknown, what: string): Record<string, unknown> => {
  if (!v || typeof v !== "object") throw new Error(`l1-inclusion: ${what} missing`);
  return v as Record<string, unknown>;
};

const selector = (sig: string) => toHex(keccak256Bytes(new TextEncoder().encode(sig)).subarray(0, 4));
const BATCHER_HASH_SELECTOR = selector("batcherHash()");
const BATCH_INBOX_SELECTOR = selector("batchInbox()");
const L2_CHAIN_ID_SELECTOR = selector("l2ChainId()");
const L1BLOCK_NUMBER_SELECTOR = selector("number()");
const L1BLOCK_HASH_SELECTOR = selector("hash()");
/** SystemConfig `ConfigUpdate(uint256 indexed version, UpdateType indexed updateType, bytes data)`; BATCHER = 0. */
const CONFIG_UPDATE_TOPIC = toHex(keccak256Bytes(new TextEncoder().encode("ConfigUpdate(uint256,uint8,bytes)")));
const UPDATE_TYPE_BATCHER = `0x${"0".repeat(64)}`;

// ------------------------------------------------------------------------------------------------ endpoints

/** Per-call fetch timeout (part 2 review note 5): a hung endpoint fails the call instead of the whole job. */
export const FETCH_TIMEOUT_MS = 30_000;

/** A JSON-RPC client over fetch (no chain library). One try per call; errors name the method, never a URL secret. */
export function jsonRpc(url: string, timeoutMs = FETCH_TIMEOUT_MS): JsonRpc {
  let id = 0;
  return async (method, params) => {
    const res = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }), signal: AbortSignal.timeout(timeoutMs),
    }).catch((e: unknown) => { throw new Error(`l1-inclusion: ${method}: ${(e as Error).name === "TimeoutError" ? `no answer in ${timeoutMs} ms` : "request failed"}`); });
    if (!res.ok) throw new Error(`l1-inclusion: ${method}: HTTP ${res.status}`);
    const body = (await res.json()) as { result?: unknown; error?: { message?: string } };
    if (body.error) throw new Error(`l1-inclusion: ${method}: ${body.error.message ?? "error"}`);
    return body.result;
  };
}

/** A beacon API client over fetch. */
export function beaconHttp(url: string, timeoutMs = FETCH_TIMEOUT_MS): BeaconGet {
  const base = url.replace(/\/+$/, "");
  return async (path) => {
    const what = path.split("/").slice(0, 5).join("/");
    const res = await fetch(`${base}${path}`, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeoutMs) })
      .catch((e: unknown) => { throw new Error(`l1-inclusion: beacon ${what}: ${(e as Error).name === "TimeoutError" ? `no answer in ${timeoutMs} ms` : "request failed"}`); });
    if (!res.ok) throw new Error(`l1-inclusion: beacon ${path.split("/").slice(0, 5).join("/")}: HTTP ${res.status}`);
    return res.json();
  };
}

// ------------------------------------------------------------------------------------------------ rollup config

/** Read the rollup config from op-node and check the chain pair is allowed. */
export async function readRollupInfo(opNode: JsonRpc): Promise<RollupInfo> {
  const c = obj(await opNode("optimism_rollupConfig", []), "rollup config");
  const g = obj(c.genesis, "rollup config genesis");
  const sc = obj(g.system_config, "rollup config genesis.system_config");
  const l1ChainId = num(c.l1_chain_id, "l1_chain_id");
  const l2ChainId = num(c.l2_chain_id, "l2_chain_id");
  if (OP_PAIRS.get(l1ChainId) !== l2ChainId) {
    throw new Error(`l1-inclusion: chain pair L1 ${l1ChainId} / L2 ${l2ChainId} is not an allowed OP Stack testnet pair; refused`);
  }
  for (const [k, v] of [["batch_inbox_address", c.batch_inbox_address], ["l1_system_config_address", c.l1_system_config_address], ["batcherAddr", sc.batcherAddr]] as const) {
    if (!isHex(v, 20)) throw new Error(`l1-inclusion: rollup config ${k} is not an address`);
  }
  return {
    l1ChainId, l2ChainId,
    batchInbox: lc(c.batch_inbox_address as string),
    systemConfig: lc(c.l1_system_config_address as string),
    genesisBatcher: lc(sc.batcherAddr as string),
    genesisL1: num(obj(g.l1, "genesis.l1").number, "genesis.l1.number"),
    genesisL2Time: BigInt(num(g.l2_time, "genesis.l2_time")),
    blockTime: BigInt(num(c.block_time, "block_time")),
    seqWindowSize: num(c.seq_window_size, "seq_window_size"),
    channelTimeout: num(c.channel_timeout, "channel_timeout"),
  };
}

async function requireChain(rpc: JsonRpc, want: number, what: string): Promise<void> {
  const got = num(await rpc("eth_chainId", []), `${what} chain id`);
  if (got !== want) throw new Error(`l1-inclusion: ${what} RPC has chain id ${got}, expected ${want}; refused`);
}

/** Part 5: the rollup config for the endpoints, from op-node or the pinned value; the chain pair checked. */
export async function resolveRollup(ep: InclusionEndpoints): Promise<RollupInfo> {
  if (ep.opNode) return readRollupInfo(ep.opNode);
  const r = ep.rollup;
  if (!r) throw new Error("l1-inclusion: no op-node RPC and no pinned rollup config");
  if (OP_PAIRS.get(r.l1ChainId) !== r.l2ChainId) {
    throw new Error(`l1-inclusion: chain pair L1 ${r.l1ChainId} / L2 ${r.l2ChainId} is not an allowed OP Stack testnet pair; refused`);
  }
  return r;
}

/** A JSON-RPC answer that says the call reverted (as `jsonRpc` words it: `<method>: execution reverted ...`). */
const isRevert = (e: unknown): boolean => e instanceof Error && /\brevert/i.test(e.message);

/**
 * Part 5: check a pinned rollup config on the chain (after the chain ids): L2 genesis time, then the SystemConfig.
 * Part 7: upstream removed `SystemConfig.batchInbox()` (ethereum-optimism/optimism #21641, Jul 2026: the batch inbox
 * "lives only in the rollup config"), and OP Sepolia's upgraded SystemConfig reverts on it (run 46245607842). Where the
 * getter still answers (older contracts) it must equal the pinned BatchInbox. Where it reverts, `SystemConfig.l2ChainId()`
 * must equal the pinned L2 chain id instead (the pinned SystemConfig belongs to this L2). The BatchInbox itself then rests
 * on the reviewed registry pin, and a wrong inbox finds no batcher frames, so the lookup still fails closed.
 */
async function checkPinnedRollup(ep: InclusionEndpoints, r: RollupInfo): Promise<void> {
  const g = obj(await ep.l2("eth_getBlockByNumber", ["0x0", false]), "L2 block 0");
  if (BigInt(num(g.timestamp, "L2 block 0 timestamp")) !== r.genesisL2Time) {
    throw new Error(`l1-inclusion: pinned rollup config: L2 genesis time ${r.genesisL2Time} does not match L2 block 0; refused`);
  }
  let out: unknown;
  try {
    out = await ep.l1("eth_call", [{ to: r.systemConfig, data: BATCH_INBOX_SELECTOR }, "latest"]);
  } catch (e) {
    if (!isRevert(e)) throw e; // a network or provider error is not a missing getter: fail
    out = null;
  }
  if (out !== null) {
    if (!isHex(out, 32) || lc(`0x${(out as string).slice(26)}`) !== r.batchInbox) {
      throw new Error("l1-inclusion: pinned rollup config: SystemConfig.batchInbox() on L1 does not match the pinned BatchInbox; refused");
    }
    return;
  }
  let id: unknown;
  try {
    id = await ep.l1("eth_call", [{ to: r.systemConfig, data: L2_CHAIN_ID_SELECTOR }, "latest"]);
  } catch (e) {
    if (!isRevert(e)) throw e;
    throw new Error("l1-inclusion: pinned rollup config: the SystemConfig on L1 has neither batchInbox() nor l2ChainId(); refused");
  }
  if (!isHex(id, 32) || BigInt(id as string) !== BigInt(r.l2ChainId)) {
    throw new Error("l1-inclusion: pinned rollup config: SystemConfig.l2ChainId() on L1 does not match the pinned L2 chain id; refused");
  }
}

/** The batcher in SystemConfig on L1 at `tag` (bytes32, address in the low 20 bytes); the genesis batcher if unset. */
async function batcherAt(l1: JsonRpc, r: RollupInfo, tag: string): Promise<string> {
  const out = await l1("eth_call", [{ to: r.systemConfig, data: BATCHER_HASH_SELECTOR }, tag]);
  if (!isHex(out, 32)) return r.genesisBatcher;
  const addr = `0x${(out as string).slice(26)}`;
  return /^0x0{40}$/.test(addr) ? r.genesisBatcher : lc(addr);
}

/** Default `eth_getLogs` window for the ConfigUpdate check when the full range is refused (Alchemy free plan: 10). */
export const DEFAULT_LOGS_WINDOW = 10;

/**
 * SystemConfig `ConfigUpdate(BATCHER)` logs over L1 `from..to` (part 6 review fix). One query over the whole range
 * first; if the RPC refuses it (e.g. a provider's block-range cap), the same query in windows of `window` blocks.
 * Fail-closed: any window that errors or answers no list throws, so the check is never skipped.
 */
async function batcherUpdatesIn(l1: JsonRpc, r: RollupInfo, from: number, to: number, window: number): Promise<unknown[]> {
  const query = (a: number, b: number) =>
    l1("eth_getLogs", [{ address: r.systemConfig, fromBlock: q(a), toBlock: q(b), topics: [CONFIG_UPDATE_TOPIC, null, UPDATE_TYPE_BATCHER] }]);
  let whole: unknown;
  try {
    whole = await query(from, to);
  } catch {
    whole = undefined; // refused: windowed below
  }
  if (Array.isArray(whole)) return whole;
  if (!Number.isInteger(window) || window < 1) throw new Error(`l1-inclusion: logs window ${window} is not a positive integer`);
  const out: unknown[] = [];
  for (let a = from; a <= to; a += window) {
    const b = Math.min(to, a + window - 1);
    const part = await query(a, b);
    if (!Array.isArray(part)) throw new Error(`l1-inclusion: SystemConfig ConfigUpdate logs ${a}..${b}: no list`);
    out.push(...part);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ blobs

/**
 * One blob of an L1 block, by its versioned hash `vh`. From `blob_sidecars` it comes with the node's commitment and
 * proof. From `/blobs` (part 6) it comes alone: `commitment`/`proof` stay null until the blob is used in a found
 * channel, and then they are computed locally and checked against `vh` (`completeBlob`). A KZG commitment costs ~2 s
 * on the small trusted setup, so it is only spent on the blobs that end up in the proof, not on every blob scanned.
 */
interface Sidecar { vh: string; blob: string; commitment: string | null; proof: string | null }

async function beaconSlotOf(beacon: BeaconGet, timestamp: number, cache: { genesis?: number; sps?: number }): Promise<number> {
  if (cache.genesis === undefined) cache.genesis = num(obj(obj(await beacon("/eth/v1/beacon/genesis"), "beacon genesis").data, "beacon genesis").genesis_time, "genesis_time");
  if (cache.sps === undefined) cache.sps = num(obj(obj(await beacon("/eth/v1/config/spec"), "beacon spec").data, "beacon spec").SECONDS_PER_SLOT, "SECONDS_PER_SLOT");
  const d = timestamp - cache.genesis;
  if (d < 0 || d % cache.sps !== 0) throw new Error(`l1-inclusion: L1 timestamp ${timestamp} is not on a beacon slot`);
  return d / cache.sps;
}

let kzg: KZG | undefined;

/** The blobs `vhs` at `slot`: `blob_sidecars` when the node serves it, else one `/blobs` request per versioned hash. */
async function blobsAt(beacon: BeaconGet, slot: number, vhs: string[]): Promise<Sidecar[]> {
  let sidecarsErr: Error;
  try { return await sidecarsAt(beacon, slot); } catch (e) { sidecarsErr = e as Error; }
  const out: Sidecar[] = [];
  for (const vh of vhs) {
    let data: unknown;
    try {
      data = obj(await beacon(`/eth/v1/beacon/blobs/${slot}?versioned_hashes=${vh}`), "blobs").data;
    } catch (e) {
      throw new Error(`${sidecarsErr.message}; ${(e as Error).message}`);
    }
    // One hash asked, so exactly one blob back: no reliance on the answer's order (part 5 review note c).
    if (!Array.isArray(data) || data.length !== 1) throw new Error(`l1-inclusion: blobs at slot ${slot}: expected one blob for ${vh}, got ${Array.isArray(data) ? data.length : "no list"}`);
    if (!isHex(data[0], 131072)) throw new Error(`l1-inclusion: blob ${vh} at slot ${slot} is malformed`);
    out.push({ vh, blob: lc(data[0] as string), commitment: null, proof: null });
  }
  return out;
}

/** Fill a `/blobs` payload's commitment and proof, computed locally, and check the commitment against its hash. */
function completeBlob(p: InclusionPayload): void {
  if (p.kind !== "blob" || (p.kzg_commitment && p.kzg_proof)) return;
  kzg ??= new KZG(trustedSetup);
  const commitment = lc(kzg.blobToKzgCommitment(p.data));
  if (versionedHash(commitment) !== lc(String(p.versioned_hash))) {
    throw new Error(`l1-inclusion: blob ${p.versioned_hash} of tx ${p.tx} (L1 block ${p.l1_block}) does not match its versioned hash`);
  }
  p.kzg_commitment = commitment;
  p.kzg_proof = lc(kzg.computeBlobProof(p.data, commitment));
}

async function sidecarsAt(beacon: BeaconGet, slot: number): Promise<Sidecar[]> {
  const data = obj(await beacon(`/eth/v1/beacon/blob_sidecars/${slot}`), "blob sidecars").data;
  if (!Array.isArray(data)) throw new Error(`l1-inclusion: blob sidecars at slot ${slot}: no data list`);
  return data.map((s, i) => {
    const o = obj(s, `blob sidecar ${i}`);
    if (!isHex(o.blob, 131072) || !isHex(o.kzg_commitment, 48) || !isHex(o.kzg_proof, 48)) {
      throw new Error(`l1-inclusion: blob sidecar ${i} at slot ${slot} is malformed`);
    }
    const commitment = lc(o.kzg_commitment as string);
    return { vh: versionedHash(commitment), blob: lc(o.blob as string), commitment, proof: lc(o.kzg_proof as string) };
  });
}

// ------------------------------------------------------------------------------------------------ the search

export interface FindOptions {
  l2Block: number;
  /** The anchor tx that must be in that L2 block (and so in the batch). */
  txHash: string;
  /** How long to wait for op-node's safe head to reach the block. Default 300 s. */
  waitSafeMs?: number;
  pollMs?: number;
  /** `eth_getLogs` window (blocks) if the RPC refuses the whole range for the ConfigUpdate check. Default 10. */
  logsWindow?: number;
  /** Progress lines (no secrets); default silent. */
  log?: (line: string) => void;
}

interface Tagged { frame: Frame; src: InclusionPayload }

/** Find where `l2Block` was published on L1, with the payloads that prove it. See the header for the steps. */
export async function findL1Inclusion(ep: InclusionEndpoints, o: FindOptions): Promise<L1Inclusion> {
  const log = o.log ?? (() => {});
  const r = await resolveRollup(ep);
  await requireChain(ep.l1, r.l1ChainId, "L1");
  await requireChain(ep.l2, r.l2ChainId, "L2");
  if (!ep.opNode) await checkPinnedRollup(ep, r);
  if (!isHex(o.txHash, 32)) throw new Error("l1-inclusion: txHash is not 32 bytes hex");
  const txHash = lc(o.txHash);

  const blk = obj(await ep.l2("eth_getBlockByNumber", [q(o.l2Block), false]), `L2 block ${o.l2Block}`);
  const l2Hash = lc(String(blk.hash));
  const l2Time = num(blk.timestamp, "L2 timestamp");
  const l2Txs = Array.isArray(blk.transactions) ? (blk.transactions as string[]).map(lc) : [];
  if (!l2Txs.includes(txHash)) throw new Error(`l1-inclusion: tx ${txHash} is not in L2 block ${o.l2Block}`);

  const opNode = ep.opNode;
  let origin: number;
  if (opNode) {
    const out = obj(await opNode("optimism_outputAtBlock", [q(o.l2Block)]), "outputAtBlock");
    const ref = obj(out.blockRef, "outputAtBlock.blockRef");
    if (lc(String(ref.hash)) !== l2Hash) throw new Error(`l1-inclusion: op-node and L2 RPC disagree on L2 block ${o.l2Block}'s hash`);
    origin = num(obj(ref.l1origin, "blockRef.l1origin").number, "l1origin.number");
  } else {
    // 3'. the L1 origin from the L1Block predeploy at this L2 block, hash-checked on L1.
    if (BigInt(l2Time) !== r.genesisL2Time + BigInt(o.l2Block) * r.blockTime) {
      throw new Error(`l1-inclusion: pinned rollup config: L2 block ${o.l2Block}'s timestamp does not fit genesis time and block time; refused`);
    }
    const at = q(o.l2Block);
    const n = await ep.l2("eth_call", [{ to: L1_BLOCK_PREDEPLOY, data: L1BLOCK_NUMBER_SELECTOR }, at]);
    const h = await ep.l2("eth_call", [{ to: L1_BLOCK_PREDEPLOY, data: L1BLOCK_HASH_SELECTOR }, at]);
    if (!isHex(n, 32) || !isHex(h, 32)) throw new Error(`l1-inclusion: L1Block predeploy gave no L1 origin at L2 block ${o.l2Block}`);
    origin = num(BigInt(n as string).toString(), "L1Block.number()");
    const ob = obj(await ep.l1("eth_getBlockByNumber", [q(origin), false]), `L1 origin block ${origin}`);
    if (lc(String(ob.hash)) !== lc(h as string)) throw new Error(`l1-inclusion: L1Block predeploy and L1 RPC disagree on L1 block ${origin}'s hash`);
  }

  // 4. wait for the safe head.
  const deadline = Date.now() + (o.waitSafeMs ?? 300_000);
  let currentL1: number;
  for (;;) {
    let safe: number;
    if (opNode) {
      const s = obj(await opNode("optimism_syncStatus", []), "syncStatus");
      safe = num(obj(s.safe_l2, "safe_l2").number, "safe_l2.number");
      currentL1 = num(obj(s.current_l1, "current_l1").number, "current_l1.number");
    } else {
      safe = num(obj(await ep.l2("eth_getBlockByNumber", ["safe", false]), "L2 safe block").number, "L2 safe block number");
      currentL1 = num(await ep.l1("eth_blockNumber", []), "L1 block number");
    }
    if (safe >= o.l2Block) break;
    if (Date.now() >= deadline) throw new Error(`l1-inclusion: L2 block ${o.l2Block} not safe after ${Math.round((o.waitSafeMs ?? 300_000) / 1000)} s (safe head ${safe})`);
    log(`waiting for safe head: ${safe} < ${o.l2Block}`);
    await new Promise((res) => setTimeout(res, o.pollMs ?? 2_000));
  }

  const ctx: SpanContext = { genesisTimestamp: r.genesisL2Time, blockTime: r.blockTime, chainId: BigInt(r.l2ChainId) };
  const from = Math.max(r.genesisL1, origin - r.channelTimeout);
  const to = Math.min(currentL1, origin + r.seqWindowSize);
  // 2'. the batcher at both ends of the range (part 2 review note 1): a change inside the range is refused.
  const batcher = await batcherAt(ep.l1, r, q(from));
  const batcherEnd = await batcherAt(ep.l1, r, q(to));
  if (batcherEnd !== batcher) throw new Error(`l1-inclusion: the batcher changed between L1 blocks ${from} and ${to}; refused`);
  // Part 6 (part 5 review note a): a batcher change that is undone inside the range keeps both ends equal, so the
  // SystemConfig's ConfigUpdate(BATCHER) logs over the range must be empty too.
  const updates = await batcherUpdatesIn(ep.l1, r, from, to, o.logsWindow ?? DEFAULT_LOGS_WINDOW);
  if (updates.length > 0) throw new Error(`l1-inclusion: the batcher was updated ${updates.length} time(s) between L1 blocks ${from} and ${to}; refused`);
  log(`scan L1 ${from}..${to} for ${batcher} -> ${r.batchInbox} (L2 block ${o.l2Block}, origin ${origin})`);

  const byChannel = new Map<string, Tagged[]>();
  const done = new Set<string>();
  const slotCache: { genesis?: number; sps?: number } = {};
  for (let n = from; n <= to; n++) {
    const b = obj(await ep.l1("eth_getBlockByNumber", [q(n), true]), `L1 block ${n}`);
    const bHash = lc(String(b.hash));
    const txs = Array.isArray(b.transactions) ? (b.transactions as Record<string, unknown>[]) : [];
    let sidecars: Sidecar[] | null = null;
    for (const tx of txs) {
      if (lc(String(tx.to ?? "")) !== r.batchInbox || lc(String(tx.from ?? "")) !== batcher) continue;
      const base = { l1_block: n, l1_block_hash: bHash, tx: lc(String(tx.hash)), tx_index: num(tx.transactionIndex, "tx index") };
      const payloads: { src: InclusionPayload; data: Uint8Array }[] = [];
      const vhs = Array.isArray(tx.blobVersionedHashes) ? (tx.blobVersionedHashes as string[]).map(lc) : [];
      if (num(tx.type ?? "0x0", "tx type") === 3) {
        if (!ep.beacon) throw new Error(`l1-inclusion: batcher tx ${base.tx} posts blobs; a beacon API endpoint is needed`);
        const slot = await beaconSlotOf(ep.beacon, num(b.timestamp, "L1 timestamp"), slotCache);
        const missing = vhs.filter((vh) => !sidecars?.some((s) => s.vh === vh));
        if (missing.length > 0) sidecars = [...(sidecars ?? []), ...(await blobsAt(ep.beacon, slot, missing))];
        vhs.forEach((vh, i) => {
          const sc = sidecars!.find((s) => s.vh === vh);
          if (!sc) throw new Error(`l1-inclusion: no blob sidecar for ${vh} (tx ${base.tx}, L1 block ${n})`);
          payloads.push({
            src: {
              ...base, kind: "blob", data: sc.blob, blob_index: i, versioned_hash: vh,
              ...(sc.commitment && sc.proof ? { kzg_commitment: sc.commitment, kzg_proof: sc.proof } : {}),
            },
            data: decodeBlob(toBytes(sc.blob)),
          });
        });
      } else {
        const input = String(tx.input ?? "0x");
        payloads.push({ src: { ...base, kind: "calldata", data: lc(input) }, data: toBytes(input) });
      }
      for (const p of payloads) {
        let frames: Frame[];
        try { frames = parseFrames(p.data); } catch (e) { throw new Error(`l1-inclusion: batcher tx ${base.tx} (L1 block ${n}): ${(e as Error).message}`); }
        const touched = new Set<string>();
        for (const f of frames) {
          if (done.has(f.channelId)) continue; // a frame after the channel completed is ignored, as op-node does
          const list = byChannel.get(f.channelId) ?? [];
          if (list.some((t) => t.frame.frameNumber === f.frameNumber)) continue; // duplicate frame: ignored, as op-node does
          list.push({ frame: f, src: p.src });
          byChannel.set(f.channelId, list);
          touched.add(f.channelId);
        }
        for (const id of touched) {
          const list = byChannel.get(id)!;
          const { complete } = assembleChannels(list.map((t) => t.frame));
          const data = complete.get(id);
          if (!data) continue;
          done.add(id);
          byChannel.delete(id);
          let hit = false;
          try {
            for (const batch of decodeChannelBatches(decompressChannel(data), ctx)) {
              const ts = batch.type === "singular" ? [batch.timestamp] : batch.blocks.map((x) => x.timestamp);
              if (ts.includes(BigInt(l2Time))) hit = true;
            }
          } catch (e) {
            throw new Error(`l1-inclusion: channel ${id} (completed in L1 block ${n}): ${(e as Error).message}`);
          }
          if (!hit) continue;
          const srcs: InclusionPayload[] = [];
          for (const t of list) if (!srcs.includes(t.src)) srcs.push(t.src);
          srcs.forEach(completeBlob); // part 6: KZG only for the blobs that carry the found channel
          const result: L1Inclusion = {
            l1_chain_id: r.l1ChainId, l2_chain_id: r.l2ChainId,
            l2: { block: o.l2Block, hash: l2Hash, timestamp: l2Time, tx: txHash, l1_origin: origin },
            l1: { block: n, hash: bHash, tx: base.tx },
            batcher, batch_inbox: r.batchInbox, channel_id: id, payloads: srcs,
            span: { genesis_l2_time: Number(r.genesisL2Time), block_time: Number(r.blockTime), chain_id: r.l2ChainId },
          };
          checkInclusionPayloads(result); // the same check part 3 runs offline, from the kept payloads alone
          log(`L2 block ${o.l2Block} published in L1 block ${n} (tx ${base.tx}, channel ${id}, ${srcs.length} payload(s))`);
          return result;
        }
      }
    }
  }
  throw new Error(`l1-inclusion: L2 block ${o.l2Block} (timestamp ${l2Time}) not found in batcher data of L1 blocks ${from}..${to}`);
}

const BATCH_ANCHORED_TOPIC = toHex(keccak256Bytes(new TextEncoder().encode("BatchAnchored(bytes32,bytes32,bytes32,uint32,address)")));

/** The newest `BatchAnchored` event of AuditAnchor `anchor` on the L2 (from block `fromBlock`): its tx and L2 block. */
export async function latestAnchorTx(l2: JsonRpc, anchor: string, fromBlock = 0): Promise<{ tx: string; block: number } | null> {
  if (!isHex(anchor, 20)) throw new Error("l1-inclusion: AuditAnchor address is not an address");
  const logs = await l2("eth_getLogs", [{ address: anchor, topics: [BATCH_ANCHORED_TOPIC], fromBlock: q(fromBlock), toBlock: "latest" }]);
  if (!Array.isArray(logs) || logs.length === 0) return null;
  const last = obj(logs[logs.length - 1], "log");
  return { tx: lc(String(last.transactionHash)), block: num(last.blockNumber, "log blockNumber") };
}

// ------------------------------------------------------------------------------------------------ part 3: proofs

/** Block `n`'s header RLP and the raw tx at `txHash` with its transactionsRoot proof, re-checked against the header. */
async function txInBlock(rpc: JsonRpc, n: number, txHash: string, what: string): Promise<L1TxProof> {
  const blk = obj(await rpc("eth_getBlockByNumber", [q(n), false]), `${what} block ${n}`) as unknown as RawHeader & { transactions?: unknown };
  const headerRlp = encodeHeader(blk);
  if (keccak256Hex(headerRlp) !== lc(blk.hash)) throw new Error(`l1-inclusion: ${what} block ${n}: re-encoded header does not hash to the block hash`);
  const hashes = Array.isArray(blk.transactions) ? (blk.transactions as string[]).map(lc) : [];
  const index = hashes.indexOf(lc(txHash));
  if (index < 0) throw new Error(`l1-inclusion: ${what} tx ${txHash} is not in block ${n}`);
  const raws: Uint8Array[] = [];
  for (let i = 0; i < hashes.length; i++) {
    const raw = await rpc("eth_getRawTransactionByBlockNumberAndIndex", [q(n), q(i)]);
    if (!isHex(raw) || (raw as string).length < 4) throw new Error(`l1-inclusion: ${what} block ${n} tx ${i}: no raw tx`);
    raws.push(toBytes(raw as string));
    if (toHex(keccak256Bytes(raws[i]!)) !== hashes[i]) throw new Error(`l1-inclusion: ${what} block ${n} tx ${i}: raw tx does not hash to its tx hash`);
  }
  const { root, proof } = transactionsTrie(raws, index);
  if (toHex(root) !== lc(blk.transactionsRoot)) throw new Error(`l1-inclusion: ${what} block ${n}: re-encoded txs do not give the transactionsRoot`);
  return { header_rlp: toHex(headerRlp), tx_index: index, tx_raw: toHex(raws[index]!), proof: proof.map(toHex) };
}

/**
 * Part 3: the bundle's `l1_inclusion` for a found inclusion: the anchor tx proven in its L2 block, and each batcher tx
 * proven in its L1 block (header + transactionsRoot proof). Reads only. Throws if a re-encoding does not give the
 * block's hash or root, so a wrong encoding is caught at export time.
 */
export async function buildL1InclusionProof(ep: Pick<InclusionEndpoints, "l1" | "l2">, inc: L1Inclusion): Promise<L1InclusionProof> {
  const l2 = await txInBlock(ep.l2, inc.l2.block, inc.l2.tx, "L2");
  const l1_txs: L1TxProof[] = [];
  const seen = new Set<string>();
  for (const p of inc.payloads) {
    if (seen.has(p.tx)) continue;
    seen.add(p.tx);
    l1_txs.push(await txInBlock(ep.l1, p.l1_block, p.tx, "L1"));
  }
  return { ...inc, l2_tx_raw: l2.tx_raw, l2_tx_proof: l2.proof, l1_txs };
}

/**
 * Part 4: the `l1Inclusion` hook of `Instance.exportBundle` (ExportOptions) for one OP Stack chain: for an anchor
 * receipt, find its batch inclusion block (findL1Inclusion) and build the bundle's proof (buildL1InclusionProof).
 * Reads only. A receipt whose tx is "already-on-chain" is found by its FM-30 inclusion's tx index in the L2 block.
 */
export function l1InclusionProvider(
  ep: InclusionEndpoints, o: Pick<FindOptions, "waitSafeMs" | "pollMs" | "log"> = {},
): (anchor: { batch_id: string; l2_block: number; tx: string; inclusion: { tx_index: number } | null }) => Promise<L1InclusionProof> {
  return async (a) => {
    let tx = a.tx;
    if (!isHex(tx, 32)) {
      if (!a.inclusion) throw new Error(`l1-inclusion: batch ${a.batch_id}: no anchor tx hash and no inclusion proof to find it`);
      const t = obj(await ep.l2("eth_getTransactionByBlockNumberAndIndex", [q(a.l2_block), q(a.inclusion.tx_index)]), `L2 block ${a.l2_block} tx ${a.inclusion.tx_index}`);
      tx = String(t.hash);
    }
    const inc = await findL1Inclusion(ep, { l2Block: a.l2_block, txHash: tx, ...o });
    return buildL1InclusionProof(ep, inc);
  };
}
