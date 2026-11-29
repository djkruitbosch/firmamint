// FM-32: the RPC plumbing EvmAdapter needs on a public, load-balanced, rate-limited testnet RPC (OP Sepolia's
// sepolia.optimism.io). SIMULATED / PROTOTYPE, allowed testnets only; nothing here signs or holds a key.
//
// Two problems the first OP Sepolia milestone run hit (FM-24 run 45701296780):
//   1. Read-after-write: the RPC spreads requests over backends that can be a block or two behind the one that gave a
//      receipt, so a read right after a write may see the old state (or "header not found" for the new block).
//      An `EvmSession` keeps the highest block this run has seen in a receipt (`seenBlock`); EvmAdapter reads, simulates
//      and estimates at `max(latest, seenBlock)` and retries, bounded, while a backend answers "unknown block".
//      It also remembers the instances the run registered, so an id never has to be found in a log read again.
//   2. Rate limits: HTTP 429 and similar. `rpcTransport` retries them with backoff (`retryCount`, `retryDelayMs`);
//      a shared `RateLimiter` spaces every HTTP request of the run (retries included) to at most N per second.

import { createPublicClient, http, type Hex, type HttpTransport, type Transport } from "viem";

/** Spaces calls to at most `perSecond` per second (one shared slot clock; no burst). */
export interface RateLimiter {
  readonly perSecond: number;
  /** Resolves when the caller may send its request. */
  take(): Promise<void>;
}

export function rateLimiter(perSecond: number): RateLimiter {
  if (!Number.isFinite(perSecond) || perSecond <= 0) throw new Error("rateLimiter: perSecond must be > 0");
  const gap = 1000 / perSecond;
  let next = 0;
  return {
    perSecond,
    async take() {
      const now = Date.now();
      const at = Math.max(now, next);
      next = at + gap;
      if (at > now) await new Promise((r) => setTimeout(r, at - now));
    },
  };
}

/** Shared by every EvmAdapter of one run on one chain (instances A, B, C and the restore): read-your-writes state. */
export interface EvmSession {
  /** Highest block number of a receipt any adapter of this session got. Reads never go below it. */
  seenBlock: bigint;
  /** uuid -> on-chain instance id, for every instance this session registered or found registered (never undone). */
  readonly registered: Map<string, Hex>;
  /** `${instanceId}|${batchHash}` -> anchor (an anchor can't change once set: BatchExists), so it is read once. */
  readonly anchors: Map<string, { root: Hex; count: bigint; blockNumber: bigint }>;
  /** Next nonce per sender address (lower case) this session used, so a lagging pending count can't reuse one. */
  readonly nonces: Map<string, number>;
  /** Optional cap on HTTP requests per second for every adapter of this session. */
  readonly limiter: RateLimiter | null;
  /** Count of anchor reads that went to the chain (tests check E3's verify path stays at one per batch). */
  anchorReads: number;
}

export function newEvmSession(o: { maxRequestsPerSecond?: number } = {}): EvmSession {
  return {
    seenBlock: 0n, registered: new Map(), anchors: new Map(), nonces: new Map(), anchorReads: 0,
    limiter: o.maxRequestsPerSecond ? rateLimiter(o.maxRequestsPerSecond) : null,
  };
}

export interface RpcTransportOptions {
  /** Retries of a 429 / 5xx / limit-exceeded answer (backoff: retryDelayMs × 2^n). Default 5. */
  retryCount?: number;
  /** Base backoff in ms. Default 1000. */
  retryDelayMs?: number;
  limiter?: RateLimiter | null;
}

/**
 * viem http transport with retries and backoff for a rate limit or a passing server error only (HTTP 408 / 429 / 5xx,
 * JSON-RPC 429 / -32005 / -32007). A refused or reset connection is NOT retried: that is an outage (E3's RPC gate),
 * and the anchor loop queues and retries later itself. Every HTTP request goes through `limiter` if given.
 */
export function rpcTransport(url: string, o: RpcTransportOptions = {}): Transport {
  const limiter = o.limiter ?? null;
  const retries = o.retryCount ?? 5;
  const delay = o.retryDelayMs ?? 1000;
  const inner = http(url, {
    retryCount: 0,
    ...(limiter ? { fetchFn: async (input: RequestInfo | URL, init?: RequestInit) => { await limiter.take(); return fetch(input, init); } } : {}),
  });
  return ((cfg: Parameters<HttpTransport>[0]) => {
    const t = inner(cfg);
    const request = (async (args: unknown, opts: unknown) => {
      for (let i = 0; ; i++) {
        try {
          return await (t.request as (a: unknown, b: unknown) => Promise<unknown>)(args, opts);
        } catch (e) {
          if (i >= retries || !isRetryableHttp(e)) throw e;
          await new Promise((r) => setTimeout(r, delay * 2 ** i));
        }
      }
    }) as typeof t.request;
    return { ...t, request };
  }) as Transport;
}

/** The chain id at `url` (through the same retrying, rate-capped transport). */
export async function rpcChainId(url: string, limiter: RateLimiter | null = null): Promise<number> {
  return createPublicClient({ transport: rpcTransport(url, { limiter }) }).getChainId();
}

/**
 * Does this error mean "the backend that answered hasn't got that block yet"? (geth/op-geth: "header not found";
 * others: "unknown block", "block not found", "after last accepted block", ...). Such a read is retried.
 */
export function isLagError(e: unknown): boolean {
  const parts: string[] = [];
  let x: unknown = e;
  for (let i = 0; x && i < 8; i++) {
    const o = x as { message?: unknown; details?: unknown; shortMessage?: unknown; cause?: unknown };
    for (const v of [o.message, o.details, o.shortMessage]) if (typeof v === "string") parts.push(v);
    x = o.cause;
  }
  return /header not found|unknown block|block not found|block at number .* could not be found|block .*not (yet )?(available|found)|after last accepted block|requested block .*(ahead|beyond)|future block|block number .*(ahead|beyond|greater)/i
    .test(parts.join(" | "));
}

/** A rate limit or a passing server error (HTTP 408 / 429 / 5xx, or JSON-RPC 429 / -32005 / -32007): worth a retry. */
export function isRetryableHttp(e: unknown): boolean {
  let x: unknown = e;
  for (let i = 0; x && i < 8; i++) {
    const o = x as { status?: unknown; code?: unknown; cause?: unknown };
    if (typeof o.status === "number" && [408, 429, 500, 502, 503, 504].includes(o.status)) return true;
    if (typeof o.code === "number" && [429, -32005, -32007].includes(o.code)) return true;
    x = o.cause;
  }
  return false;
}
