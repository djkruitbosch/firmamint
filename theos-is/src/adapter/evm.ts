// EvmAdapter: the ChainAdapter for FM-4/FM-11's contracts (InstanceRegistry + AuditAnchor) on an allowed testnet:
// Anvil (31337), the local OP devnet, Sepolia, OP Sepolia (FM-15). SIMULATED / PROTOTYPE.
//
// Same method semantics as LocalAdapter; a contract revert becomes a ChainError whose `code` is the custom error.
// Only hashes and ids go on-chain (docs/plan.md):
//   instance id   bytes32 = keccak256(abi.encode(owner, keccak256(salt)))  <->  off-chain uuid (first 16 bytes,
//                 version 8 and variant bits set, like LocalAdapter's ids)
//   DID, data type, batch id   bytes32 = keccak256(utf8 string)
//   manifest version           bytes32 = the utf8 semver, right-padded (so getInstance can give it back)
// Callers and keys are addresses. Private keys come in from the caller (env in scripts) and stay in this object;
// they are never printed, logged or put in an error message.
//
// FM-32 (public, load-balanced RPCs such as OP Sepolia's): every read, simulate and gas estimate runs at an explicit
// block, max(latest, the session's highest receipt block), and is retried (bounded) while a backend answers
// "header not found"; ids of instances the session registered are kept, so they never depend on a log read; anchors
// are read once per batch; nonce and gas are set by the adapter; 429s are retried with backoff and the session can cap
// requests per second (src/adapter/transport.ts).

import {
  BaseError, ContractFunctionRevertedError, createPublicClient, createWalletClient, defineChain, encodeAbiParameters,
  encodeFunctionData, getAddress, hexToString, isAddress, keccak256, stringToHex, toBytes, zeroAddress, type Account,
  type Address, type Chain, type Hex, type PublicClient, type Transport,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { isHex32, type Hex32 } from "../canonical.js";
import { isFirmaDid, type FirmaDid } from "../did.js";
import { isAllowedChainId } from "../networks.js";
import type { RawHeader, RawReceipt } from "../inclusion.js";
import { verifyMerkleProof } from "../merkle.js";
import { parseAttestationId, traceLeaf, validateTrace, type Attestation, type TraceEvent } from "../trace.js";
import { auditAnchorAbi, instanceRegistryAbi } from "./abi.js";
import { isLagError, isRetryableHttp, newEvmSession, rpcTransport, type EvmSession } from "./transport.js";
import {
  ChainError, type AnchorRecord, type BlockRef, type Caller, type ChainAdapter, type ChainErrorCode, type ChainEvent,
  type InstanceRecord, type KeyRef, type Receipt,
} from "./types.js";

/**
 * The OP Stack L1Block predeploy (same address on every OP Stack chain): at any L2 block it holds the number and hash
 * of that block's L1 origin. Only read; on a chain without it (plain Anvil) `blockRef` gives `l1: null`.
 */
const L1_BLOCK = "0x4200000000000000000000000000000000000015" as const;
const l1BlockAbi = [
  { type: "function", name: "number", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "uint64" }] },
  { type: "function", name: "hash", stateMutability: "view", inputs: [], outputs: [{ name: "", type: "bytes32" }] },
] as const;

const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const SLUG = /^[a-z][a-z0-9_.-]{0,63}$/;
const UINT32_MAX = 0xffffffff;

/** The contract errors a ChainError can carry, with LocalAdapter's wording so both adapters refuse alike. */
const ERRORS: Record<ChainErrorCode, string> = {
  ZeroValue: "zero value",
  InstanceExists: "instance already registered",
  UnknownInstance: "unknown instance",
  NotOwner: "only the instance owner",
  AnchorKeyIsOwner: "anchor key must differ from the owner (admin keys separate)",
  VersionUsed: "version already set",
  DidExists: "did already registered",
  KeyRevokedAlready: "key already revoked",
  UnknownKey: "key is not a key of this instance",
  SameInstance: "consent to itself",
  ConsentExists: "consent already granted",
  NoConsent: "no such consent",
  AnchorKeyActive: "revoke the current anchor key first",
  KeyInUse: "key is already in use by this instance (owner, anchor key, controller key or proposed owner)",
  NotPendingOwner: "only the proposed owner may accept",
  NotAnchorKey: "only the instance's anchor key may anchor",
  AnchorKeyRevoked: "anchor key is revoked",
  BatchExists: "batch already anchored",
  IsPaused: "anchoring is paused by the contract owner",
  NotPaused: "anchoring is not paused",
};

export interface EvmAdapterOptions {
  /** RPC of an allowed testnet (checked against eth_chainId on connect). */
  rpcUrl: string;
  /** Deployed InstanceRegistry and AuditAnchor (e.g. from deploy/op-sepolia.json). */
  registry: string;
  anchor: string;
  /** Private keys (0x + 64 hex) of the callers this adapter may send for. From env in scripts; never printed. */
  privateKeys: readonly string[];
  /** First block to read events from (the deploy block); default 0. */
  fromBlock?: number;
  /** Receipt polling interval in ms; default 1000 (tests on Anvil use less). */
  pollingIntervalMs?: number;
  /**
   * Read-your-writes state and rate cap shared by every adapter of one run (FM-32); default: this adapter's own.
   * Give all adapters of a run the same session, so instance A's adapter sees what B's adapter just wrote.
   */
  session?: EvmSession;
  /** HTTP retries for 429 / 5xx with backoff (FM-32); defaults 5 and 1000 ms. */
  retryCount?: number;
  retryDelayMs?: number;
  /** Retries while a backend hasn't got the block a read needs ("header not found"); defaults 10 and 1000 ms. */
  lagRetries?: number;
  lagDelayMs?: number;
}

/** Gas the adapter sets: the estimate (at the read block) plus a margin, as state may move a little before inclusion. */
const gasWithMargin = (g: bigint) => (g * 5n) / 4n + 20_000n;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** keccak256 of a utf8 string, as the contracts take a DID, data type or batch id. */
export function hashString(s: string): Hex32 {
  return keccak256(toBytes(s)) as Hex32;
}

/** The off-chain uuid of an on-chain instance id: its first 16 bytes with version 8 and the RFC variant set. */
export function uuidFromInstanceId(id: Hex): string {
  const h = Buffer.from(id.slice(2, 34), "hex");
  h[6] = (h[6]! & 0x0f) | 0x80;
  h[8] = (h[8]! & 0x3f) | 0x80;
  const x = h.toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

export class EvmAdapter implements ChainAdapter {
  readonly chainId: number;
  readonly registry: Address;
  readonly anchor: Address;
  readonly #public: PublicClient;
  readonly #chain: Chain;
  readonly #transport: Transport;
  readonly #session: EvmSession;
  readonly #retryCount: number;
  readonly #retryDelay: number;
  readonly #lagRetries: number;
  readonly #lagDelay: number;
  readonly #accounts = new Map<string, Account>();
  readonly #fromBlock: bigint;
  readonly #polling: number;
  /** uuid -> on-chain bytes32 instance id. */
  readonly #ids = new Map<string, Hex>();
  /** keccak256 -> the string it hashes (DIDs, data types, batch ids this adapter has seen), for events(). */
  readonly #names = new Map<string, string>();

  private constructor(o: EvmAdapterOptions, chainId: number, pub: PublicClient, transport: Transport, session: EvmSession) {
    this.chainId = chainId;
    this.registry = getAddress(o.registry);
    this.anchor = getAddress(o.anchor);
    this.#public = pub;
    this.#transport = transport;
    this.#session = session;
    this.#retryCount = o.retryCount ?? 5;
    this.#retryDelay = o.retryDelayMs ?? 1000;
    this.#lagRetries = o.lagRetries ?? 10;
    this.#lagDelay = o.lagDelayMs ?? 1000;
    this.#fromBlock = BigInt(o.fromBlock ?? 0);
    this.#polling = o.pollingIntervalMs ?? 1000;
    this.#chain = defineChain({
      id: chainId, name: `testnet ${chainId}`, nativeCurrency: { name: "test ether", symbol: "tETH", decimals: 18 },
      rpcUrls: { default: { http: [o.rpcUrl] } }, testnet: true,
    });
    for (const k of o.privateKeys) {
      if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error("privateKeys: each must be 0x + 64 hex (value not shown)");
      const acct = privateKeyToAccount(k as Hex);
      this.#accounts.set(acct.address.toLowerCase(), acct);
    }
  }

  /**
   * Connect to an RPC: refuses a chain id that is not an allowed testnet (mainnets above all), and checks that both
   * contracts exist there and belong together.
   */
  static async connect(o: EvmAdapterOptions): Promise<EvmAdapter> {
    if (!isAddress(o.registry) || !isAddress(o.anchor)) throw new Error("registry / anchor: not an address");
    const session = o.session ?? newEvmSession();
    const transport = rpcTransport(o.rpcUrl, { retryCount: o.retryCount, retryDelayMs: o.retryDelayMs, limiter: session.limiter });
    const pub = createPublicClient({ transport, pollingInterval: o.pollingIntervalMs ?? 1000 });
    const chainId = await pub.getChainId();
    if (!isAllowedChainId(chainId)) {
      throw new Error(`chain id ${chainId} is not an allowed testnet (theos-is/src/networks.ts); refused`);
    }
    const a = new EvmAdapter(o, chainId, pub as PublicClient, transport, session);
    for (const addr of [a.registry, a.anchor]) {
      const code = await a.#consistent((blockNumber) => pub.getCode({ address: addr, blockNumber }));
      if (!code || code === "0x") throw new Error(`no contract at ${addr} on chain ${chainId}`);
    }
    const linked = await a.#consistent((blockNumber) =>
      pub.readContract({ address: a.anchor, abi: auditAnchorAbi, functionName: "registry", blockNumber }));
    if (getAddress(linked) !== a.registry) throw new Error("AuditAnchor.registry() is not the given InstanceRegistry");
    return a;
  }

  /** The addresses this adapter can send for (public; FM-33 checks the kill-switch key is the AuditAnchor owner). */
  senders(): string[] {
    return [...this.#accounts.values()].map((a) => a.address);
  }

  // ---- ids ----------------------------------------------------------------------------------------------------

  instanceIdFor(registrant: Caller, salt: string): string {
    const owner = addr(registrant, "registrant");
    need(salt, "salt");
    const id = keccak256(encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [owner, hashString(salt)]));
    const uuid = uuidFromInstanceId(id);
    this.#ids.set(uuid, id);
    return uuid;
  }

  /**
   * The on-chain id of a uuid; null if no instance with that uuid is registered (as far as the logs show). An
   * instance stays registered for good (the owner can't become zero), so a found id is kept in the session.
   */
  async #resolve(uuid: string): Promise<Hex | null> {
    const registered = this.#session.registered.get(uuid);
    if (registered) return registered;
    const known = this.#ids.get(uuid);
    if (known) {
      const owner = await this.#read("ownerOf", [known]);
      if (owner !== zeroAddress) {
        this.#session.registered.set(uuid, known);
        return known;
      }
    }
    const logs = await this.#consistent((toBlock) => this.#public.getContractEvents({
      address: this.registry, abi: instanceRegistryAbi, eventName: "InstanceRegistered", fromBlock: this.#fromBlock, toBlock,
    }));
    for (const l of logs) {
      const id = l.args.instanceId as Hex;
      const u = uuidFromInstanceId(id);
      this.#ids.set(u, id);
      this.#session.registered.set(u, id);
    }
    return this.#session.registered.get(uuid) ?? null;
  }

  /** As #resolve, but an unknown uuid becomes an id no registrant can have, so the contract refuses it itself. */
  async #idOrUnknown(uuid: string): Promise<Hex> {
    return (await this.#resolve(uuid)) ?? hashString(`firmamint.unknown-instance/${uuid}`);
  }

  // ---- writes -------------------------------------------------------------------------------------------------

  async registerInstance(caller: Caller, a: { salt: string; anchorKey: KeyRef }): Promise<Receipt & { instanceId: string }> {
    addr(caller, "caller");
    need(a.salt, "salt");
    const anchorKey = addr(a.anchorKey, "anchorKey");
    const instanceId = this.instanceIdFor(caller, a.salt);
    const r = await this.#send(caller, this.registry, instanceRegistryAbi, "registerInstance", [hashString(a.salt), anchorKey]);
    // Our own receipt says it is registered: later calls never need a (possibly lagging) read to find it.
    this.#session.registered.set(instanceId, this.#ids.get(instanceId)!);
    return { ...r, instanceId };
  }

  async transferInstanceOwnership(caller: Caller, a: { instanceId: string; newOwner: Caller | null }): Promise<Receipt> {
    const newOwner = a.newOwner === null ? zeroAddress : addr(a.newOwner, "newOwner");
    return this.#send(caller, this.registry, instanceRegistryAbi, "transferInstanceOwnership",
      [await this.#idOrUnknown(a.instanceId), newOwner]);
  }

  async acceptInstanceOwnership(caller: Caller, a: { instanceId: string }): Promise<Receipt> {
    return this.#send(caller, this.registry, instanceRegistryAbi, "acceptInstanceOwnership",
      [await this.#idOrUnknown(a.instanceId)]);
  }

  async setAnchorKey(caller: Caller, a: { instanceId: string; newKey: KeyRef }): Promise<Receipt> {
    return this.#send(caller, this.registry, instanceRegistryAbi, "setAnchorKey",
      [await this.#idOrUnknown(a.instanceId), addr(a.newKey, "newKey")]);
  }

  async setManifest(caller: Caller, a: { instanceId: string; manifestHash: Hex32; version: string }): Promise<Receipt> {
    if (!isHex32(a.manifestHash)) throw new ChainError("manifestHash: not 32 bytes hex");
    if (!SEMVER.test(a.version) || a.version.length > 32) throw new ChainError("version: not semver (max 32 chars)");
    try {
      return await this.#send(caller, this.registry, instanceRegistryAbi, "setManifest",
        [await this.#idOrUnknown(a.instanceId), a.manifestHash, stringToHex(a.version, { size: 32 })]);
    } catch (e) {
      if (e instanceof ChainError && e.code === "VersionUsed") throw new ChainError(`version ${a.version} already set`, "VersionUsed");
      throw e;
    }
  }

  async registerDid(caller: Caller, a: { instanceId: string; did: FirmaDid; controllerKey: KeyRef }): Promise<Receipt> {
    if (!isFirmaDid(a.did)) throw new ChainError("did: not a did:firma");
    const ctrl = addr(a.controllerKey, "controllerKey");
    return this.#send(caller, this.registry, instanceRegistryAbi, "registerDid",
      [await this.#idOrUnknown(a.instanceId), this.#name(a.did), ctrl]);
  }

  async revokeKey(caller: Caller, a: { instanceId: string; key: KeyRef }): Promise<Receipt> {
    return this.#send(caller, this.registry, instanceRegistryAbi, "revokeKey",
      [await this.#idOrUnknown(a.instanceId), addr(a.key, "key")]);
  }

  async anchorBatch(caller: Caller, a: { instanceId: string; batchId: string; root: Hex32; count: number }): Promise<Receipt> {
    const id = await this.#resolve(a.instanceId);
    if (!id) throw new ChainError(ERRORS.UnknownInstance, "UnknownInstance");
    if (!SLUG.test(a.batchId) && !/^[0-9]{1,20}$/.test(a.batchId)) throw new ChainError("batchId: slug or number");
    if (!isHex32(a.root)) throw new ChainError("root: not 32 bytes hex");
    if (!Number.isSafeInteger(a.count) || a.count < 1 || a.count > UINT32_MAX) throw new ChainError("count: 1 to 2^32-1");
    return this.#send(caller, this.anchor, auditAnchorAbi, "anchorBatch", [id, this.#name(a.batchId), a.root, a.count]);
  }

  /**
   * FM-35 (E11): the exact AuditAnchor call `anchorBatch` would send (target and calldata), without sending it, so the
   * same call can go in as an L1 deposit tx when the sequencer ignores the anchor key. Same checks as anchorBatch.
   */
  async anchorBatchCall(a: { instanceId: string; batchId: string; root: Hex32; count: number }): Promise<{ to: Address; data: Hex }> {
    const id = await this.#resolve(a.instanceId);
    if (!id) throw new ChainError(ERRORS.UnknownInstance, "UnknownInstance");
    if (!SLUG.test(a.batchId) && !/^[0-9]{1,20}$/.test(a.batchId)) throw new ChainError("batchId: slug or number");
    if (!isHex32(a.root)) throw new ChainError("root: not 32 bytes hex");
    if (!Number.isSafeInteger(a.count) || a.count < 1 || a.count > UINT32_MAX) throw new ChainError("count: 1 to 2^32-1");
    return {
      to: this.anchor,
      data: encodeFunctionData({ abi: auditAnchorAbi, functionName: "anchorBatch", args: [id, this.#name(a.batchId), a.root, a.count] } as never),
    };
  }

  /** FM-33: AuditAnchor.pause(), owner only (the contract's NotOwner / IsPaused refusals pass through). */
  async pauseAnchoring(caller: Caller): Promise<Receipt> {
    return this.#send(caller, this.anchor, auditAnchorAbi, "pause", []);
  }

  /** FM-33: AuditAnchor.unpause(), owner only. */
  async unpauseAnchoring(caller: Caller): Promise<Receipt> {
    return this.#send(caller, this.anchor, auditAnchorAbi, "unpause", []);
  }

  async anchoringPaused(): Promise<boolean> {
    return (await this.#consistent((blockNumber) =>
      this.#public.readContract({ address: this.anchor, abi: auditAnchorAbi, functionName: "paused", blockNumber }))) === true;
  }

  async anchorOwner(): Promise<Caller> {
    return getAddress(await this.#consistent((blockNumber) =>
      this.#public.readContract({ address: this.anchor, abi: auditAnchorAbi, functionName: "owner", blockNumber })));
  }

  async grantConsent(caller: Caller, a: { from: string; to: string; dataType: string }): Promise<Receipt> {
    return this.#send(caller, this.registry, instanceRegistryAbi, "grantConsent", await this.#consentArgs(a));
  }

  async revokeConsent(caller: Caller, a: { from: string; to: string; dataType: string }): Promise<Receipt> {
    return this.#send(caller, this.registry, instanceRegistryAbi, "revokeConsent", await this.#consentArgs(a));
  }

  async #consentArgs(a: { from: string; to: string; dataType: string }): Promise<readonly [Hex, Hex, Hex]> {
    if (!SLUG.test(a.dataType)) throw new ChainError("dataType: slug");
    return [await this.#idOrUnknown(a.from), await this.#idOrUnknown(a.to), this.#name(a.dataType)];
  }

  // ---- reads --------------------------------------------------------------------------------------------------

  async verifyTrace(trace: TraceEvent, att: Attestation): Promise<boolean> {
    if (validateTrace(trace).length) return false;
    const pid = parseAttestationId(att.attestation_id);
    if (!pid || pid.instanceId !== trace.instance_id || pid.batchId !== att.batch_id || pid.leafIndex !== att.leaf_index) return false;
    if (trace.firmamint_attestation_id !== null && trace.firmamint_attestation_id !== att.attestation_id) return false;
    const anchor = await this.getAnchor(trace.instance_id, att.batch_id);
    if (!anchor || anchor.root !== att.root || att.leaf_index >= anchor.count) return false;
    const leaf = traceLeaf(trace);
    if (!verifyMerkleProof(leaf, att.proof, anchor.root)) return false;
    // The chain checks it too (AuditAnchor.verifyTrace, same Merkle rules).
    const id = (await this.#resolve(trace.instance_id))!;
    return this.#consistent((blockNumber) => this.#public.readContract({
      address: this.anchor, abi: auditAnchorAbi, functionName: "verifyTrace",
      args: [id, hashString(att.batch_id), leaf, BigInt(att.leaf_index), [...att.proof] as Hex[]], blockNumber,
    }));
  }

  async getInstance(instanceId: string): Promise<InstanceRecord | null> {
    const id = await this.#resolve(instanceId);
    if (!id) return null;
    const [owner, anchorKey, pending, n] = await Promise.all([
      this.#read("ownerOf", [id]), this.#read("anchorKeyOf", [id]), this.#read("pendingOwnerOf", [id]),
      this.#read("manifestCount", [id]),
    ]);
    const manifests: { hash: Hex32; version: string; block: number }[] = [];
    for (let i = 0n; i < (n as bigint); i++) {
      const m = (await this.#read("manifestAt", [id, i])) as { manifestHash: Hex; version: Hex; blockNumber: bigint };
      manifests.push({ hash: m.manifestHash as Hex32, version: hexToString(m.version, { size: 32 }), block: Number(m.blockNumber) });
    }
    const last = manifests[manifests.length - 1];
    return {
      instanceId, owner: getAddress(owner as Address), anchorKey: getAddress(anchorKey as Address),
      pendingOwner: pending === zeroAddress ? null : getAddress(pending as Address),
      manifestHash: last?.hash ?? null, manifestVersion: last?.version ?? null, manifests,
    };
  }

  async getAnchor(instanceId: string, batchId: string): Promise<AnchorRecord | null> {
    const id = await this.#resolve(instanceId);
    if (!id) return null;
    // An anchor never changes once set (BatchExists), so each batch is read from the chain once per session.
    // #name: a batch id read here is also known to events() from now on (FM-43: a sharer ranks a receiver's batch).
    const key = `${id}|${this.#name(batchId)}`;
    let a = this.#session.anchors.get(key);
    if (!a) {
      this.#session.anchorReads++;
      const got = await this.#consistent((blockNumber) => this.#public.readContract({
        address: this.anchor, abi: auditAnchorAbi, functionName: "getAnchor", args: [id, hashString(batchId)], blockNumber,
      }));
      if (/^0x0{64}$/.test(got.root)) return null;
      a = { root: got.root, count: BigInt(got.count), blockNumber: BigInt(got.blockNumber) };
      this.#session.anchors.set(key, a);
    }
    return { instanceId, batchId, root: a.root as Hex32, count: Number(a.count), block: Number(a.blockNumber) };
  }

  async hasConsent(from: string, to: string, dataType: string): Promise<boolean> {
    const [f, t] = [await this.#resolve(from), await this.#resolve(to)];
    if (!f || !t) return false;
    // #name: a data type read here is also known to events() (FM-43: the receiver finds the ConsentRevoked event).
    return (await this.#read("hasConsent", [f, t, this.#name(dataType)])) as boolean;
  }

  async isKeyRevoked(instanceId: string, key: KeyRef): Promise<boolean> {
    if (!isAddress(key)) return false;
    const id = await this.#resolve(instanceId);
    if (!id) return false;
    return (await this.#read("isKeyRevoked", [id, getAddress(key)])) as boolean;
  }

  async blockRef(block: number): Promise<BlockRef> {
    if (!Number.isSafeInteger(block) || block < 0) throw new ChainError(`no block ${block}`);
    const blockNumber = BigInt(block);
    const b = await this.#retryLag(() => this.#public.getBlock({ blockNumber }));
    let l1: BlockRef["l1"] = null;
    const code = await this.#retryLag(() => this.#public.getCode({ address: L1_BLOCK, blockNumber })).catch(() => undefined);
    if (code && code !== "0x") {
      try {
        const [n, h] = await Promise.all([
          this.#public.readContract({ address: L1_BLOCK, abi: l1BlockAbi, functionName: "number", blockNumber }),
          this.#public.readContract({ address: L1_BLOCK, abi: l1BlockAbi, functionName: "hash", blockNumber }),
        ]);
        l1 = { number: Number(n), hash: h as Hex32 };
      } catch {
        l1 = null; // state at that block no longer served (non-archive RPC): the offline check then names the batch
      }
    }
    return { block, hash: (b.hash ?? null) as Hex32 | null, l1 };
  }

  /**
   * The block's header and every receipt in it, raw from the RPC (FM-30). eth_getBlockReceipts where the RPC serves
   * it, else one eth_getTransactionReceipt per tx (the public OP Sepolia RPC does not serve the first).
   */
  async blockReceipts(block: number): Promise<{ header: RawHeader; receipts: RawReceipt[]; anchorContract: string }> {
    if (!Number.isSafeInteger(block) || block < 0) throw new ChainError(`no block ${block}`);
    const rpc = this.#public.request as unknown as (a: { method: string; params: unknown[] }) => Promise<unknown>;
    const tag = `0x${block.toString(16)}`;
    // A lagging backend answers null for a block it hasn't got yet: retried like "header not found".
    const header = await this.#retryLag(async () => {
      const h = (await rpc({ method: "eth_getBlockByNumber", params: [tag, false] })) as (RawHeader & { transactions: string[] }) | null;
      if (!h || !Array.isArray(h.transactions)) throw new ChainError(`no block ${block} (block not found)`);
      return h;
    });
    let receipts: RawReceipt[] | null = null;
    try {
      const all = await rpc({ method: "eth_getBlockReceipts", params: [tag] });
      if (Array.isArray(all) && all.length === header.transactions.length) receipts = all as RawReceipt[];
    } catch {
      receipts = null;
    }
    // One receipt per tx, one after the other (the session's rate cap applies to each request, FM-32).
    if (!receipts) {
      receipts = [];
      for (const h of header.transactions) {
        receipts.push(await this.#retryLag(async () => {
          const r = (await rpc({ method: "eth_getTransactionReceipt", params: [h] })) as RawReceipt | null;
          if (!r) throw new ChainError(`receipt of ${h} in block ${block} not found yet (block not found)`);
          return r;
        }));
      }
    }
    return { header, receipts, anchorContract: this.anchor };
  }

  /** The registry's and the anchor's events, in chain order, in LocalAdapter's shape (ids as uuids). */
  async events(): Promise<readonly ChainEvent[]> {
    const [reg, anc] = await this.#consistent((toBlock) => Promise.all([
      this.#public.getContractEvents({ address: this.registry, abi: instanceRegistryAbi, fromBlock: this.#fromBlock, toBlock }),
      this.#public.getContractEvents({ address: this.anchor, abi: auditAnchorAbi, fromBlock: this.#fromBlock, toBlock }),
    ]));
    const logs = [...reg, ...anc].sort((x, y) =>
      Number((x.blockNumber ?? 0n) - (y.blockNumber ?? 0n)) || (x.logIndex ?? 0) - (y.logIndex ?? 0));
    const out: ChainEvent[] = [];
    const u = (h: unknown) => uuidFromInstanceId(h as Hex);
    const ad = (h: unknown) => (h === zeroAddress ? "" : getAddress(h as Address));
    const nm = (h: unknown) => this.#names.get(h as string) ?? (h as string);
    for (const l of logs) {
      const g = (l as unknown as { args: Record<string, unknown> }).args;
      const block = Number(l.blockNumber ?? 0n);
      const push = (name: ChainEvent["name"], args: ChainEvent["args"]) => out.push({ name, block, args });
      switch (l.eventName) {
        case "InstanceRegistered": push(l.eventName, { instanceId: u(g.instanceId), owner: ad(g.owner), anchorKey: ad(g.anchorKey) }); break;
        case "ManifestSet": push(l.eventName, {
          instanceId: u(g.instanceId), manifestHash: g.manifestHash as string, version: hexToString(g.version as Hex, { size: 32 }),
        }); break;
        case "DidRegistered": push(l.eventName, { instanceId: u(g.instanceId), did: nm(g.didHash), controllerKey: ad(g.controllerKey) }); break;
        case "KeyRevoked": push(l.eventName, { instanceId: u(g.instanceId), key: ad(g.key) }); break;
        case "AnchorKeySet": push(l.eventName, { instanceId: u(g.instanceId), previousKey: ad(g.previousKey), newKey: ad(g.newKey) }); break;
        case "InstanceOwnershipTransferStarted": push(l.eventName, {
          instanceId: u(g.instanceId), owner: ad(g.owner), pendingOwner: ad(g.pendingOwner),
        }); break;
        case "InstanceOwnershipTransferred": push(l.eventName, {
          instanceId: u(g.instanceId), previousOwner: ad(g.previousOwner), newOwner: ad(g.newOwner),
        }); break;
        case "ConsentGranted": case "ConsentRevoked":
          push(l.eventName, { from: u(g.from), to: u(g.to), dataType: nm(g.dataType) }); break;
        case "BatchAnchored": push(l.eventName, {
          instanceId: u(g.instanceId), batchId: nm(g.batchId), root: g.root as string, count: Number(g.count),
        }); break;
        case "Paused": case "Unpaused": push(l.eventName, { by: ad(g.by) }); break; // FM-33
        default: break; // RollbackPointMarked, ownership of AuditAnchor: not part of the seam.
      }
    }
    return out;
  }

  // ---- plumbing -----------------------------------------------------------------------------------------------

  #name(s: string): Hex32 {
    const h = hashString(s);
    this.#names.set(h, s);
    return h;
  }

  #read(functionName: string, args: readonly unknown[]): Promise<unknown> {
    return this.#consistent((blockNumber) =>
      this.#public.readContract({ address: this.registry, abi: instanceRegistryAbi, functionName, args, blockNumber } as never));
  }

  /** The block every read runs at: the latest the RPC reports, but never below a receipt this session has seen. */
  async #readBlock(): Promise<bigint> {
    // Not cached: another adapter (instance B's) may have written a block ago, and a read must see that too.
    const latest = await this.#public.getBlockNumber({ cacheTime: 0 });
    return latest > this.#session.seenBlock ? latest : this.#session.seenBlock;
  }

  /** Run `fn` again (bounded) while the backend that answered hasn't got the block it needs yet. */
  async #retryLag<T>(fn: () => Promise<T>): Promise<T> {
    for (let i = 0; ; i++) {
      try {
        return await fn();
      } catch (e) {
        if (i >= this.#lagRetries || !isLagError(e)) throw e;
        await sleep(this.#lagDelay);
      }
    }
  }

  /** Read-your-writes: `fn` gets the block to read at (see #readBlock), retried while a backend lags behind it. */
  #consistent<T>(fn: (blockNumber: bigint) => Promise<T>): Promise<T> {
    return this.#retryLag(async () => fn(await this.#readBlock()));
  }

  #saw(block: bigint): void {
    if (block > this.#session.seenBlock) this.#session.seenBlock = block;
  }

  async #send(caller: Caller, address: Address, abi: typeof instanceRegistryAbi | typeof auditAnchorAbi,
    functionName: string, args: readonly unknown[]): Promise<Receipt> {
    const account = this.#accounts.get(addr(caller, "caller").toLowerCase());
    if (!account) throw new Error(`no private key for caller ${getAddress(caller)} in this adapter`);
    try {
      // Simulate and estimate at the read block, so a backend behind our last receipt can't make them revert.
      const gas = await this.#consistent(async (blockNumber) => {
        await this.#public.simulateContract({ address, abi, functionName, args, account, blockNumber } as never);
        return this.#public.estimateContractGas({ address, abi, functionName, args, account, blockNumber } as never);
      });
      // The nonce: the RPC's pending count, but never below the next one this session already used for the account.
      const key = account.address.toLowerCase();
      const pending = await this.#public.getTransactionCount({ address: account.address, blockTag: "pending" });
      const nonce = Math.max(pending, this.#session.nonces.get(key) ?? 0);
      const wallet = createWalletClient({ account, chain: this.#chain, transport: this.#transport });
      const prepared = await wallet.prepareTransactionRequest({
        account, chain: this.#chain, to: address, data: encodeFunctionData({ abi, functionName, args } as never),
        gas: gasWithMargin(gas), nonce,
      } as never);
      const signed = await wallet.signTransaction(prepared as never);
      const hash = keccak256(signed);
      // viem never retries eth_sendRawTransaction; we do, on a rate limit or a 5xx, with backoff. Safe: it is the same
      // signed tx (same nonce, same hash), and "already known" means an earlier try got through.
      for (let i = 0; ; i++) {
        try {
          await wallet.sendRawTransaction({ serializedTransaction: signed });
          break;
        } catch (e) {
          if (/already known|known transaction|already imported/i.test(e instanceof Error ? e.message : String(e))) break;
          if (i >= this.#retryCount || !isRetryableHttp(e)) throw e;
          await sleep(this.#retryDelay * 2 ** i);
        }
      }
      this.#session.nonces.set(key, nonce + 1);
      const rc = await this.#public.waitForTransactionReceipt({ hash, pollingInterval: this.#polling });
      this.#saw(rc.blockNumber);
      if (rc.status !== "success") throw new ChainError(`transaction ${hash} reverted`);
      return { tx: hash, block: Number(rc.blockNumber) };
    } catch (e) {
      throw toChainError(e);
    }
  }
}

/** A viem revert becomes a ChainError with the contract's custom error as `code`; anything else passes through. */
function toChainError(e: unknown): unknown {
  if (e instanceof ChainError || !(e instanceof BaseError)) return e;
  const rev = e.walk((x) => x instanceof ContractFunctionRevertedError) as ContractFunctionRevertedError | null;
  const name = rev?.data?.errorName;
  if (name && name in ERRORS) return new ChainError(ERRORS[name as ChainErrorCode], name as ChainErrorCode);
  if (rev) return new ChainError(`reverted${name ? ` (${name})` : ""}`);
  return e;
}

function need(v: unknown, what: string): void {
  if (typeof v !== "string" || v.length === 0) throw new ChainError(`${what}: required`);
}

function addr(v: unknown, what: string): Address {
  need(v, what);
  if (!isAddress(v as string)) throw new ChainError(`${what}: not an address`);
  return getAddress(v as string);
}
