// Benchmark A's one OP Stack module (FM-37, docs/benchmark-a.md §2): signing and sending the bench txs, and the four
// clocks C1 accepted / C2 included (unsafe block) / C3 safe / C4 finalized, from the plain RPC's block tags. Also the
// OP fee fields of a receipt (L2 execution, L1 data `l1Fee`, Isthmus operator fee). SIMULATED / PROTOTYPE: testnet
// and local chain ids only (refused otherwise, before any key is used); keys from the caller (env vars), never printed;
// no RPC URL is ever written to a result.

import {
  createPublicClient, encodeFunctionData, http, keccak256, serializeTransaction, type Hex, type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { auditAnchorAbi, instanceRegistryAbi } from "./abi.js";

/** OP Stack L2 predeploy GasPriceOracle (specs: predeploys.md#gaspriceoracle), the same address on every OP chain. */
export const GAS_PRICE_ORACLE: Hex = "0x420000000000000000000000000000000000000F";
const gasPriceOracleAbi = [{
  type: "function", name: "getL1Fee", stateMutability: "view", inputs: [{ name: "_data", type: "bytes" }], outputs: [{ type: "uint256" }],
}] as const;

/**
 * OP Sepolia's pinned L1 values (superchain registry, `superchain/configs/sepolia/op.toml`): the SystemConfig proxy on
 * Sepolia (the runner reads the OptimismPortal and the delays from it on-chain) and the sequencing window (a rollup
 * config value, not readable from L1 contracts, so it is printed as "pinned").
 */
export const OP_SEPOLIA_PINNED = { l1ChainId: 11155111, systemConfig: "0x034edD2A225f7f429A63E0f1D2084B9E0A93b538" as Hex, seqWindowSize: 3600 } as const;

const l1ParamsAbi = [
  { type: "function", name: "optimismPortal", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "proofMaturityDelaySeconds", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "disputeGameFinalityDelaySeconds", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "anchorStateRegistry", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

export interface L1Params { withdrawal: string; sequencingWindow: string }

/**
 * The withdrawal-window values (§2: named, never waited for), read on L1 from the pinned SystemConfig: its
 * OptimismPortal's `proofMaturityDelaySeconds()`, and `disputeGameFinalityDelaySeconds()` from the portal or (newer
 * versions) its AnchorStateRegistry. Every value is labelled with where it came from; a getter that does not answer is
 * "not read", never guessed. Errors never carry the RPC URL.
 */
export async function readOpL1Params(l1RpcUrl: string, pinned: typeof OP_SEPOLIA_PINNED): Promise<L1Params> {
  const seq = `${pinned.seqWindowSize} L1 blocks (pinned registry value, not read on-chain)`;
  const l1 = createPublicClient({ transport: http(l1RpcUrl, { retryCount: 1, timeout: 15_000 }) });
  const call = async <T>(address: Hex, functionName: (typeof l1ParamsAbi)[number]["name"]): Promise<T | null> => {
    try {
      return (await l1.readContract({ address, abi: l1ParamsAbi, functionName })) as T;
    } catch {
      return null;
    }
  };
  try {
    if ((await l1.getChainId()) !== pinned.l1ChainId) return { withdrawal: "not read (L1 chain id mismatch)", sequencingWindow: seq };
    const block = await l1.getBlockNumber();
    const portal = await call<Hex>(pinned.systemConfig, "optimismPortal");
    if (!portal) return { withdrawal: `not read (pinned SystemConfig ${pinned.systemConfig} did not answer optimismPortal())`, sequencingWindow: seq };
    const maturity = await call<bigint>(portal, "proofMaturityDelaySeconds");
    let finality = await call<bigint>(portal, "disputeGameFinalityDelaySeconds");
    let finalityFrom = "OptimismPortal.disputeGameFinalityDelaySeconds()";
    if (finality === null) {
      const asr = await call<Hex>(portal, "anchorStateRegistry");
      if (asr) {
        finality = await call<bigint>(asr, "disputeGameFinalityDelaySeconds");
        finalityFrom = `AnchorStateRegistry ${asr}.disputeGameFinalityDelaySeconds()`;
      }
    }
    const v = (x: bigint | null) => (x === null ? "not read" : `${x} s`);
    return {
      withdrawal: `read on-chain at L1 block ${block} via pinned SystemConfig ${pinned.systemConfig} → OptimismPortal ${portal}: `
        + `proofMaturityDelaySeconds() = ${v(maturity)}; ${finalityFrom} = ${v(finality)} (named, never waited for)`,
      sequencingWindow: seq,
    };
  } catch {
    return { withdrawal: "not read (the L1 RPC did not answer)", sequencingWindow: seq };
  }
}

/** A2: `n` fresh throwaway keys, in memory only (never printed, never written). */
export const freshKeys = (n: number): string[] => Array.from({ length: n }, () => generatePrivateKey());

/**
 * Chain ids the bench may run on (local Anvil for tests, the local OP devnet L2, OP Sepolia, and, for the workstream A
 * benchmark only, the local nitro-testnode L2 412346 (FM-41) and the local Avalanche L1 7311020 (FM-42): FM-40, local
 * networks only).
 */
export const BENCH_CHAIN_IDS = [31337, 2151908, 11155420, 412346, 7311020] as const;

export interface BenchTx { raw: Hex; hash: Hex; bytes: number; nonce: number; gas: bigint; maxFeePerGas: bigint }

export type SendOutcome =
  | { kind: "accepted"; hash: Hex }
  | { kind: "refused"; errorClass: string; detail: string }
  | { kind: "unreachable" };

export interface OpReceipt {
  status: "success" | "reverted"; blockNumber: number; gasUsed: bigint; effectiveGasPrice: bigint; l1Fee: bigint; operatorFee: bigint;
}

export interface BlockSeen { number: number; timestamp: number; txs: readonly Hex[] }

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Short error class from an RPC error, never the raw body (it could hold a URL). */
export function errorClassOf(e: unknown): string {
  const m = (e instanceof Error ? `${e.message} ${(e as { details?: string }).details ?? ""}` : String(e)).toLowerCase();
  if (/fetch failed|econnrefused|econnreset|socket|network|timed? ?out|other side closed|terminated/.test(m)) return "rpc-unreachable";
  // A Nitro sequencer that is restarting answers before it sequences again (FM-41 F1): an outage, so resend.
  if (/sequencer temporarily not available|no sequencer|sequencer is not (active|ready)/.test(m)) return "rpc-unreachable";
  if (/intrinsic gas|gas too low/.test(m)) return "intrinsic-gas";
  if (/nonce too low|nonce too high|already known|replacement/.test(m)) return "nonce";
  if (/insufficient funds/.test(m)) return "funds";
  if (/underpriced|fee cap|max fee/.test(m)) return "fee";
  return "rpc-refused";
}

/**
 * The node's own words for a refusal, for the log (FM-41 review 2026-11-29 20:10): viem's short message or the first
 * line of `details`, with any URL and anything after "Request body" removed, at most 200 characters.
 */
export function errorDetailOf(e: unknown): string {
  const o = e as { shortMessage?: string; details?: string; message?: string };
  const raw = e instanceof Error ? (o.details || o.shortMessage || o.message || "") : String(e);
  return raw.split(/request body|\n/i)[0]!.replace(/[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>").trim().slice(0, 200);
}

/** Isthmus operator fee (specs isthmus/exec-engine.md#operator-fee): gasUsed × scalar / 1e6 + constant. 0 without the fields. */
export function operatorFeeOf(gasUsed: bigint, scalar: unknown, constant: unknown): bigint {
  if (scalar === undefined || scalar === null || constant === undefined || constant === null) return 0n;
  return (gasUsed * BigInt(scalar as string)) / 1_000_000n + BigInt(constant as string);
}

export class OpBench {
  private constructor(
    private readonly pub: PublicClient,
    readonly chainId: number,
    private readonly accounts: PrivateKeyAccount[],
    private readonly registry: Hex,
    private readonly anchor: Hex,
    /** JSON-RPC requests made (for `rpc_calls`). */
    public calls = { n: 0 },
  ) {}

  static async connect(o: { rpcUrl: string; keys: readonly string[]; registry: string; anchor: string; allowedChainIds: readonly number[] }): Promise<OpBench> {
    const calls = { n: 0 };
    const pub = createPublicClient({
      transport: http(o.rpcUrl, { retryCount: 0, timeout: 10_000, onFetchRequest: () => { calls.n++; } }),
    });
    const id = await pub.getChainId();
    if (!o.allowedChainIds.includes(id) || !(BENCH_CHAIN_IDS as readonly number[]).includes(id)) {
      throw new Error(`bench: chain id ${id} is not allowed for this profile; refused before any key is used`);
    }
    for (const k of o.keys) if (!/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error("bench: a bench key is not 0x + 64 hex (value not shown)");
    const accounts = o.keys.map((k) => privateKeyToAccount(k as Hex));
    const b = new OpBench(pub as PublicClient, id, accounts, o.registry as Hex, o.anchor as Hex, calls);
    return b;
  }

  address(j: number): Hex {
    return this.accounts[j]!.address;
  }

  async nonce(j: number): Promise<number> {
    return this.pub.getTransactionCount({ address: this.address(j), blockTag: "pending" });
  }

  async maxFee(): Promise<{ maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }> {
    const blk = await this.pub.getBlock({ blockTag: "latest" });
    const base = blk.baseFeePerGas ?? 1_000_000_000n;
    const tip = 1_000_000n;
    return { maxFeePerGas: base * 3n + tip, maxPriorityFeePerGas: tip };
  }

  instanceIdFor(owner: number, salt: Hex): Promise<Hex> {
    return this.pub.readContract({ address: this.registry, abi: instanceRegistryAbi, functionName: "instanceIdFor", args: [this.address(owner), salt] }) as Promise<Hex>;
  }

  /** Setup (not measured): sender j registers bench instance j with anchor key = sender (j+1) mod S. Skips one that exists. */
  async registerRing(salts: readonly Hex[], feeIn?: { maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<Hex[]> {
    const ids: Hex[] = [];
    const fee = feeIn ?? await this.maxFee();
    const pending: Hex[] = [];
    for (let j = 0; j < salts.length; j++) {
      const id = await this.instanceIdFor(j, salts[j]!);
      ids.push(id);
      const owner = (await this.pub.readContract({ address: this.registry, abi: instanceRegistryAbi, functionName: "ownerOf", args: [id] })) as Hex;
      if (owner !== "0x0000000000000000000000000000000000000000") continue;
      const data = encodeFunctionData({ abi: instanceRegistryAbi, functionName: "registerInstance", args: [salts[j]!, this.address((j + 1) % salts.length)] });
      const tx = await this.sign(j, { to: this.registry, data, gas: 300_000n, nonce: await this.nonce(j), ...fee });
      pending.push(await this.pub.sendRawTransaction({ serializedTransaction: tx.raw }));
    }
    for (const h of pending) {
      const rc = await this.pub.waitForTransactionReceipt({ hash: h, pollingInterval: 250, timeout: 120_000 });
      if (rc.status !== "success") throw new Error(`bench: registerInstance ${h} reverted`);
    }
    return ids;
  }

  async sign(j: number, t: { to: Hex; data?: Hex; value?: bigint; gas: bigint; nonce: number; maxFeePerGas: bigint; maxPriorityFeePerGas: bigint }): Promise<BenchTx> {
    const raw = await this.accounts[j]!.signTransaction({
      type: "eip1559", chainId: this.chainId, to: t.to, data: t.data, value: t.value ?? 0n, gas: t.gas, nonce: t.nonce,
      maxFeePerGas: t.maxFeePerGas, maxPriorityFeePerGas: t.maxPriorityFeePerGas,
    }, { serializer: serializeTransaction });
    return { raw, hash: keccak256(raw), bytes: (raw.length - 2) / 2, nonce: t.nonce, gas: t.gas, maxFeePerGas: t.maxFeePerGas };
  }

  anchorCall(instanceId: Hex, batchId: Hex, root: Hex, count: number): { to: Hex; data: Hex } {
    return { to: this.anchor, data: encodeFunctionData({ abi: auditAnchorAbi, functionName: "anchorBatch", args: [instanceId, batchId, root, count] }) };
  }

  manifestCall(instanceId: Hex, manifestHash: Hex, version: Hex): { to: Hex; data: Hex } {
    return { to: this.registry, data: encodeFunctionData({ abi: instanceRegistryAbi, functionName: "setManifest", args: [instanceId, manifestHash, version] }) };
  }

  /** C1: one eth_sendRawTransaction. "already known" counts as accepted (a resend of the same signed tx). */
  async send(tx: BenchTx): Promise<SendOutcome> {
    try {
      const h = await this.pub.sendRawTransaction({ serializedTransaction: tx.raw });
      return { kind: "accepted", hash: h };
    } catch (e) {
      const c = errorClassOf(e);
      const m = (e instanceof Error ? `${e.message} ${(e as { details?: string }).details ?? ""}` : String(e)).toLowerCase();
      if (/already known/.test(m)) return { kind: "accepted", hash: tx.hash };
      return c === "rpc-unreachable" ? { kind: "unreachable" } : { kind: "refused", errorClass: c, detail: errorDetailOf(e) };
    }
  }

  /** Sender j's balance at the node's latest block; null if the RPC did not answer. */
  async balance(j: number): Promise<bigint | null> {
    try {
      return await this.pub.getBalance({ address: this.address(j), blockTag: "latest" });
    } catch {
      return null;
    }
  }

  /** The node's latest block number; null if the RPC did not answer. */
  async head(): Promise<number | null> {
    try {
      return Number(await this.pub.getBlockNumber({ cacheTime: 0 }));
    } catch {
      return null;
    }
  }

  /** Whether the node knows this tx hash (pending or included); null if the RPC did not answer. */
  async known(hash: Hex): Promise<boolean | null> {
    try {
      await this.pub.getTransaction({ hash });
      return true;
    } catch (e) {
      return errorClassOf(e) === "rpc-unreachable" ? null : false;
    }
  }

  /** The block at a tag or number, with its tx hashes; null if the RPC did not answer. */
  async block(tag: "latest" | "safe" | "finalized" | number): Promise<BlockSeen | null> {
    try {
      const b = typeof tag === "number"
        ? await this.pub.getBlock({ blockNumber: BigInt(tag), includeTransactions: false })
        : await this.pub.getBlock({ blockTag: tag, includeTransactions: false });
      return { number: Number(b.number), timestamp: Number(b.timestamp), txs: b.transactions as Hex[] };
    } catch {
      return null;
    }
  }

  async receipt(hash: Hex): Promise<OpReceipt | null> {
    try {
      const r = (await this.pub.getTransactionReceipt({ hash })) as unknown as Record<string, unknown> & {
        status: "success" | "reverted"; blockNumber: bigint; gasUsed: bigint; effectiveGasPrice: bigint;
      };
      const l1 = r.l1Fee === undefined || r.l1Fee === null ? 0n : BigInt(r.l1Fee as string);
      return {
        status: r.status, blockNumber: Number(r.blockNumber), gasUsed: r.gasUsed, effectiveGasPrice: r.effectiveGasPrice, l1Fee: l1,
        operatorFee: operatorFeeOf(r.gasUsed, r.operatorFeeScalar, r.operatorFeeConstant),
      };
    } catch {
      return null;
    }
  }

  /**
   * L1 data fee estimate of a signed tx (§1.5): `GasPriceOracle.getL1Fee(raw)` on the L2 predeploy. The signed bytes are
   * a little longer than the unsigned ones the spec prices, so the estimate is on the high side. 0 on a local Anvil.
   */
  async l1FeeOf(raw: Hex): Promise<bigint> {
    if (this.chainId === 31337) return 0n;
    return (await this.pub.readContract({ address: GAS_PRICE_ORACLE, abi: gasPriceOracleAbi, functionName: "getL1Fee", args: [raw] })) as bigint;
  }

  /**
   * Worst case for the whole plan (§1.5): Σ gasLimit × maxFeePerGas + Σ L1 fee estimates. `l1Fees` is one estimate per
   * tx (already with its margin). The runner never signs with a maxFeePerGas above the one used here (fee ceiling).
   */
  static worstCase(gasLimits: readonly bigint[], maxFeePerGas: bigint, l1Fees: readonly bigint[] = []): bigint {
    return gasLimits.reduce((s, g) => s + g * maxFeePerGas, 0n) + l1Fees.reduce((s, f) => s + f, 0n);
  }

  static sleep = sleep;
}
