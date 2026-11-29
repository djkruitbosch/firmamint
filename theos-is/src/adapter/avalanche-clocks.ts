// Benchmark A's one Avalanche module (FM-42 part 2a, docs/benchmark-a.md §9.2): clock C3 "accepted (Snowman
// finality)" and C4 = C3 ("same event, by definition") on a LOCAL Avalanche L1 (Subnet-EVM, chain id 7311020) only (the
// workstream A exception in CLAUDE.md, benchmarking only). C1/C2 and the signing stay in op-clocks.ts (plain EVM RPC,
// one observation path for every chain). SIMULATED / PROTOTYPE: reads only, no key is used here, no RPC URL is ever
// written to a result.
//
// C3: the RPC node's `finalized` tag (in Subnet-EVM `finalized` and `safe` are the last ACCEPTED block, rpc/types.go
// `BlockNumber.IsAccepted`), polled every 1 s; the first poll with number ≥ the op's block sets C3 and writes the same
// value into C4. Before that, the accepted block at the op's height is read once: if it does not hold the tx, the C2
// block was rejected (`reorged = true`) and the op waits for its new block.

import { createPublicClient, custom, http, type Hex, type PublicClient, type Transport } from "viem";

/** The local Avalanche L1 (FM-40, `BENCHMARK_LOCAL_CHAIN_IDS`; §9.1). Anything else is refused. */
export const AVA_LOCAL = { chainId: 7311020 } as const;
/** Avalanche chains refused by name as well: Fuji C-Chain 43113, C-Chain mainnet 43114, the local C-Chain 43112 (not used, §9.1). */
export const AVA_REFUSED_CHAIN_IDS = [43113, 43114, 43112] as const;

/** §9.1: the L1's validator set the fault expectations depend on. */
export const AVA_VALIDATORS = { count: 5, weight: 100 } as const;

/** A JSON-RPC endpoint: a URL (CI, through the RPC gate) or a request function (tests' fake chains). */
export type Endpoint = string | ((method: string, params: unknown[]) => Promise<unknown>);

const transportOf = (e: Endpoint, calls?: { n: number }): Transport =>
  typeof e === "string"
    ? http(e, { retryCount: 0, timeout: 10_000, onFetchRequest: () => { if (calls) calls.n++; } })
    : custom({ request: async ({ method, params }: { method: string; params?: unknown }) => {
      if (calls) calls.n++;
      return e(method, (params as unknown[] | undefined) ?? []);
    } }, { retryCount: 0 });

export interface AcceptedBlock { number: number; txs: readonly Hex[] }

export class AvaClocks {
  private constructor(private readonly pub: PublicClient) {}

  /** Checks the chain id (7311020 only; 43113 / 43114 / 43112 refused by name) before any other call. */
  static async connect(o: { rpc: Endpoint; calls?: { n: number } }): Promise<AvaClocks> {
    const pub = createPublicClient({ transport: transportOf(o.rpc, o.calls) }) as PublicClient;
    const id = await pub.getChainId();
    if ((AVA_REFUSED_CHAIN_IDS as readonly number[]).includes(id)) {
      throw new Error(`bench: chain id ${id} is a public or unused Avalanche chain; refused (FM-42: local L1 ${AVA_LOCAL.chainId} only)`);
    }
    if (id !== AVA_LOCAL.chainId) throw new Error(`bench: chain id ${id} is not the local Avalanche L1 ${AVA_LOCAL.chainId}; refused`);
    return new AvaClocks(pub);
  }

  /** The last accepted block (the `finalized` tag), or null if the RPC did not answer. */
  async accepted(): Promise<AcceptedBlock | null> {
    try {
      const b = await this.pub.getBlock({ blockTag: "finalized", includeTransactions: false });
      return { number: Number(b.number), txs: (b.transactions as Hex[]).map((h) => h.toLowerCase() as Hex) };
    } catch {
      return null;
    }
  }

  /** The block number in the tx's receipt (after a rejected C2 block: its new block), or null if there is none yet. */
  async receiptBlock(hash: Hex): Promise<number | null> {
    try {
      return Number((await this.pub.getTransactionReceipt({ hash })).blockNumber);
    } catch {
      return null;
    }
  }

  /** An accepted block by number (≤ the accepted head), or null. */
  async blockAt(n: number): Promise<AcceptedBlock | null> {
    try {
      const b = await this.pub.getBlock({ blockNumber: BigInt(n), includeTransactions: false });
      return { number: Number(b.number), txs: (b.transactions as Hex[]).map((h) => h.toLowerCase() as Hex) };
    } catch {
      return null;
    }
  }
}

/** One op as the settlement loop sees it (a subset of the runner's Live). */
export interface AvaOp {
  accepted: boolean; done: boolean; block: number | null; tSubmitMono: number; tx?: { hash: Hex };
  row: { status?: unknown; safe_ms?: unknown; finalized_ms?: unknown; reorged?: unknown; l2_block?: unknown };
}

/** What one C3 poll saw: the accepted head (null: no answer) and whether the preferred head was ahead of it. */
export interface AvaTick { acceptedHead: number | null; ahead: boolean }

/**
 * One C3 poll (every 1 s in the runner). Reads the accepted head; every open op whose block is at or below it is
 * checked against the accepted block at that height (one read per distinct height): tx there → C3 = C4 = now; tx not
 * there → the C2 block was rejected: `reorged = true`, the op's block is re-read from its receipt (null until there is
 * one), and C3 waits for that block. `preferredHead` is the runner's latest head (C2), for the "C2 ≈ C3 at this resolution" observation.
 */
export async function avaC3Tick(clocks: AvaClocks, ops: readonly AvaOp[], now: () => number, preferredHead: number | null): Promise<AvaTick> {
  const head = await clocks.accepted();
  if (!head) return { acceptedHead: null, ahead: false };
  // An op whose C2 block was rejected on an earlier poll: look for its new block again.
  for (const l of ops) {
    if (l.done || l.row.reorged !== true || l.block !== null || l.tx === undefined || l.row.safe_ms !== undefined) continue;
    l.block = await clocks.receiptBlock(l.tx.hash);
    if (l.block !== null) l.row.l2_block = l.block;
  }
  const open = ops.filter((l) => !l.done && l.accepted && l.block !== null && l.tx !== undefined && l.row.status !== "timeout"
    && l.row.safe_ms === undefined && l.block <= head.number);
  const byHeight = new Map<number, AcceptedBlock | null>();
  for (const blk of [...new Set(open.map((l) => l.block!))].sort((a, b) => a - b)) {
    byHeight.set(blk, blk === head.number ? head : await clocks.blockAt(blk));
  }
  const t = now();
  for (const l of open) {
    const b = byHeight.get(l.block!);
    if (!b) continue; // no answer: try again on the next poll
    if (b.txs.includes(l.tx!.hash.toLowerCase() as Hex)) {
      const ms = Math.round(t - l.tSubmitMono);
      l.row.safe_ms = ms;
      l.row.finalized_ms = ms; // §9.2: C4 = C3, same event, by definition
    } else {
      l.row.reorged = true;
      const nb = await clocks.receiptBlock(l.tx!.hash);
      l.block = nb !== null && nb !== b.number ? nb : null;
      l.row.l2_block = l.block ?? undefined;
    }
  }
  return { acceptedHead: head.number, ahead: preferredHead !== null && preferredHead > head.number };
}

/** The §9.2 fallback line: did the preferred head (C2) ever run ahead of the accepted head (C3)? */
export function c2VsC3Line(polls: number, aheadPolls: number): string {
  if (polls === 0) return "not observed (no C3 poll answered)";
  return aheadPolls === 0
    ? `C2 ≈ C3 at this resolution: the preferred head was never ahead of the accepted head in ${polls} polls (250 ms / 1 s)`
    : `preferred head ahead of the accepted head in ${aheadPolls} of ${polls} C3 polls`;
}

export interface ValidatorRow { nodeID: string; weight: string | number; balance?: string | number; validationID?: string }

/**
 * §9.1 validator check (review note c): exactly 5 validators, equal weight 100, all active (balance > 0 when the
 * P-Chain gives one). Input: `platform.getCurrentValidators` for the L1's subnet id. Returns the printable line; throws
 * (the run is refused) on anything else. Balances are printed at the start and the end (note b), so a validator that
 * ran out of balance can't look like an F5b halt.
 */
export function checkValidatorSet(validators: readonly ValidatorRow[]): string {
  if (validators.length !== AVA_VALIDATORS.count) {
    throw new Error(`bench: the L1 has ${validators.length} validators, not ${AVA_VALIDATORS.count}; refused (§9.1)`);
  }
  const weights = validators.map((v) => BigInt(v.weight));
  if (weights.some((w) => w !== BigInt(AVA_VALIDATORS.weight))) {
    throw new Error(`bench: validator weights ${weights.join("/")} are not ${AVA_VALIDATORS.count} × ${AVA_VALIDATORS.weight}; refused (§9.1)`);
  }
  const inactive = validators.filter((v) => v.balance !== undefined && BigInt(v.balance) <= 0n);
  if (inactive.length) throw new Error(`bench: ${inactive.length} validator(s) with balance 0 (inactive); refused (§9.1)`);
  return validators.map((v) => `${v.nodeID} weight ${v.weight}${v.balance === undefined ? "" : ` balance ${v.balance} nAVAX (local test value)`}`).join("; ");
}

/** §9.3: F5 / F5b `injected` comes from the fault script's observation (ports closed, the RPC node's peers), never assumed. */
export interface NodeFaultMark { observed_down?: boolean; observed_detail?: string }

export function nodeFaultInjected(mark: NodeFaultMark | undefined): { injected: boolean; detail: string } {
  if (!mark || mark.observed_down === undefined) return { injected: false, detail: "no observation in the fault mark (observed_down missing)" };
  return { injected: mark.observed_down === true, detail: mark.observed_detail ?? (mark.observed_down ? "stopped nodes observed down" : "stopped nodes not observed down") };
}

/** Parameters printed with every A4 result (§9.1: printed, not tuned; values come from the CI script, never guessed). */
export function avaParams(env: NodeJS.ProcessEnv, c2c3: string): Record<string, string> {
  return {
    "consensus parameters (snowParameters, from the nodes)": env.FM_AVA_SNOW ?? "not read",
    "validators at the start (platform.getCurrentValidators)": env.FM_AVA_VALIDATORS_START ?? "not read",
    "versions that ran (avalanche-cli, avalanchego, subnet-evm)": env.FM_AVA_VERSIONS ?? "not read",
    "C3 = C4": "same event, by definition (Snowman single-decision finality, docs/benchmark-a.md §9.2); not a measured gap",
    "C2 vs C3": c2c3,
    "parent-chain DA": "none (an Avalanche L1 does not publish its blocks to another chain, §9.1)",
  };
}

/** §9.6: printed with every A4 result. */
export const LIMITS_AVALANCHE_LOCAL = [
  "The network is ours: 5 L1 validators and the local primary network on one CI runner (no real network latency between validators, which is most of Snowman's time on a real network), all roles held by us, block times as the pinned versions set them. It proves code and mechanism, not decentralisation or production performance.",
  "C1 is the RPC node's mempool, not Avalanche's \"accepted\"; C2 is one node's preferred block, by polling at 250 ms.",
  "C3 = C4 by definition (single-decision finality), not a measured gap; acceptance is as seen by the RPC node, polled at 1 s.",
  "The consensus parameters are the node defaults (K 20, α 15, β 20); an L1 can set others, which changes both latency and the fault bounds of docs/benchmark-a.md §9.3.",
  "No parent-chain DA: the comparison with a rollup (§7.1) is about different security models, not one number.",
  "Fees are testnet fees on a local chain: they show the fee structure, not a price.",
  "All RPC traffic goes through the local RPC gate (needed for F2), which adds a local hop to every clock.",
  "p99 with n < 1,000 is close to the max (with n = 100 it is the second-largest value).",
  "F1 and F3 don't apply; F4 and F6-F9 are not run (docs/benchmark-a.md §9.3). The P-Chain's continuous fee and validator balances are the local network's test values.",
  "No comparison with the OP or Arbitrum numbers and no numeric winner in A4: one run, one setup (docs/benchmark-a.md §7, §9.5).",
];
