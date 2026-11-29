// FM-41 part 3, fault F1b (docs/benchmark-a.md §8.3): the delayed inbox while the sequencer is down, on the LOCAL
// Arbitrum Nitro testnode only (L2 412346, L1 1337, 127.0.0.1). SIMULATED / PROTOTYPE, devnet ETH only.
// Reports the force-inclusion TIMING, not a force-inclusion call: the testnode window (5,760 L1 blocks / 86,400 s) is
// far longer than a CI job, and it is never lowered with `setMaxTimeVariation` (reviewer note (1) on PR #53).
//
//   node dist/src/adapter/nitro-f1b.js prepare <state.json>   (L2 up)   sign one 0-value L2 tx from the funnel to itself
//   node dist/src/adapter/nitro-f1b.js send <state.json>      (F1 down) put it in the L1 Inbox (`sendL2Message`), read the window
//   node dist/src/adapter/nitro-f1b.js check <state.json> <out.json> [max s]  (after the run) was it included on L2, and when
//
// Env: FM_RPC (L2), FM_L1_RPC, FM_ARB_SEQUENCER_INBOX, FM_ARB_INBOX, FM_NITRO_FUNNEL_KEY (the testnode's public funnel
// key, env only, never printed; the L1 key goes to the local L1 RPC only, reviewer note (2) on PR #53). Prints only
// hashes, blocks and times. The state file holds the signed L2 tx (public once sent), never a key.

import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  concat, createPublicClient, createWalletClient, defineChain, http, keccak256, parseGwei, type Hex, type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { ARB_LOCAL, ARB_REFUSED_CHAIN_IDS } from "./arbitrum-clocks.js";

/** Nitro's L2 message kind for one signed tx (`L2MessageKind_SignedTx`, arbos/incomingmessage.go). */
export const L2_MESSAGE_KIND_SIGNED_TX = "0x04" as const;

const inboxAbi = [
  { type: "function", name: "sendL2Message", stateMutability: "nonpayable", inputs: [{ type: "bytes" }], outputs: [{ type: "uint256" }] },
] as const;
const sequencerInboxAbi = [
  {
    type: "function", name: "maxTimeVariation", stateMutability: "view", inputs: [],
    outputs: [{ type: "uint256" }, { type: "uint256" }, { type: "uint256" }, { type: "uint256" }],
  },
  { type: "function", name: "isDelayBufferable", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;

export interface F1bState {
  l2_tx: Hex; signed: Hex; from: Hex; nonce: number;
  l1_tx?: Hex; l1_block?: number; l1_time_s?: number; l1_send_unix_ms?: number;
  delay_blocks?: string; delay_seconds?: string; delay_bufferable?: string;
  deadline_l1_block?: string; deadline_unix_s?: string; send_error?: string;
}

export interface F1bResult extends F1bState {
  included: boolean; l2_block: number | null; included_seen_unix_ms: number | null; included_after_send_ms: number | null;
  sequencer_back_unix_ms: number | null; note: string;
}

/** The message `sendL2Message` takes for a signed L2 tx: kind byte 0x04, then the signed tx bytes. */
export function signedTxMessage(signed: Hex): Hex {
  return concat([L2_MESSAGE_KIND_SIGNED_TX, signed]);
}

/** The force-inclusion deadline of a delayed message (SequencerInbox.forceInclusion: block + delayBlocks, time + delaySeconds). */
export function forceInclusionDeadline(l1Block: bigint, l1TimeS: bigint, delayBlocks: bigint, delaySeconds: bigint): { block: bigint; time: bigint } {
  return { block: l1Block + delayBlocks, time: l1TimeS + delaySeconds };
}

function localRpc(url: string | undefined, name: string): string {
  if (!url || !/^http:\/\/127\.0\.0\.1:\d+\/?$/.test(url)) throw new Error(`nitro-f1b: ${name} is not a 127.0.0.1 RPC; refused`);
  return url;
}

async function client(url: string, want: number): Promise<PublicClient> {
  const c = createPublicClient({ transport: http(url) });
  const id = await c.getChainId();
  if ((ARB_REFUSED_CHAIN_IDS as readonly number[]).includes(id) || id !== want) throw new Error(`nitro-f1b: chain ${id} is not ${want}; refused`);
  return c as PublicClient;
}

const need = (env: NodeJS.ProcessEnv, k: string): string => {
  const v = env[k];
  if (!v) throw new Error(`nitro-f1b: ${k} is not set`);
  return v;
};
const isAddr = (a: string): a is Hex => /^0x[0-9a-fA-F]{40}$/.test(a);

export async function prepare(env: NodeJS.ProcessEnv): Promise<F1bState> {
  const l2Url = localRpc(env.FM_RPC, "FM_RPC");
  const l2 = await client(l2Url, ARB_LOCAL.l2ChainId);
  const funnel = privateKeyToAccount(need(env, "FM_NITRO_FUNNEL_KEY") as Hex);
  const nonce = await l2.getTransactionCount({ address: funnel.address, blockTag: "latest" });
  const gp = await l2.getGasPrice();
  const gasPrice = gp * 4n > parseGwei("1") ? gp * 4n : parseGwei("1");
  const signed = await funnel.signTransaction({
    type: "legacy", chainId: ARB_LOCAL.l2ChainId, nonce, to: funnel.address, value: 0n, gas: 100_000n, gasPrice,
  });
  return { l2_tx: keccak256(signed), signed, from: funnel.address, nonce };
}

export async function send(env: NodeJS.ProcessEnv, st: F1bState): Promise<F1bState> {
  const l1Url = localRpc(env.FM_L1_RPC, "FM_L1_RPC");
  const l1 = await client(l1Url, ARB_LOCAL.l1ChainId);
  const inbox = need(env, "FM_ARB_INBOX");
  const seqInbox = need(env, "FM_ARB_SEQUENCER_INBOX");
  if (!isAddr(inbox) || !isAddr(seqInbox)) throw new Error("nitro-f1b: FM_ARB_INBOX / FM_ARB_SEQUENCER_INBOX is not an address");
  const chain = defineChain({
    id: ARB_LOCAL.l1ChainId, name: "nitro-testnode-l1-local", nativeCurrency: { name: "devnet ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [l1Url] } },
  });
  const funnel = privateKeyToAccount(need(env, "FM_NITRO_FUNNEL_KEY") as Hex);
  const wallet = createWalletClient({ account: funnel, chain, transport: http(l1Url) });
  const t0 = Date.now();
  const l1Tx = await wallet.writeContract({ address: inbox, abi: inboxAbi, functionName: "sendL2Message", args: [signedTxMessage(st.signed)] });
  const r = await l1.waitForTransactionReceipt({ hash: l1Tx, timeout: 90_000 });
  if (r.status !== "success") throw new Error(`nitro-f1b: sendL2Message reverted (${l1Tx})`);
  const blk = await l1.getBlock({ blockNumber: r.blockNumber });
  const out: F1bState = { ...st, l1_tx: l1Tx, l1_block: Number(r.blockNumber), l1_time_s: Number(blk.timestamp), l1_send_unix_ms: t0 };
  try {
    const v = (await l1.readContract({ address: seqInbox, abi: sequencerInboxAbi, functionName: "maxTimeVariation" })) as readonly bigint[];
    const d = forceInclusionDeadline(r.blockNumber, blk.timestamp, v[0]!, v[2]!);
    Object.assign(out, { delay_blocks: String(v[0]), delay_seconds: String(v[2]), deadline_l1_block: String(d.block), deadline_unix_s: String(d.time) });
  } catch { out.delay_blocks = "not read"; }
  try {
    out.delay_bufferable = String(await l1.readContract({ address: seqInbox, abi: sequencerInboxAbi, functionName: "isDelayBufferable" }));
  } catch { out.delay_bufferable = "not read"; }
  return out;
}

export async function check(env: NodeJS.ProcessEnv, st: F1bState, maxWaitS: number, sequencerBackMs: number | null): Promise<F1bResult> {
  const base = { sequencer_back_unix_ms: sequencerBackMs };
  if (!st.l1_tx) {
    return { ...st, ...base, included: false, l2_block: null, included_seen_unix_ms: null, included_after_send_ms: null, note: `not sent: ${st.send_error ?? "no L1 tx"}` };
  }
  const l2 = await client(localRpc(env.FM_RPC, "FM_RPC"), ARB_LOCAL.l2ChainId);
  const stop = Date.now() + maxWaitS * 1000;
  for (;;) {
    const rc = await l2.getTransactionReceipt({ hash: st.l2_tx }).catch(() => null);
    if (rc) {
      const seen = Date.now();
      return {
        ...st, ...base, included: true, l2_block: Number(rc.blockNumber), included_seen_unix_ms: seen,
        included_after_send_ms: st.l1_send_unix_ms ? seen - st.l1_send_unix_ms : null,
        note: "included by the sequencer from the delayed inbox after it came back (no forceInclusion call)",
      };
    }
    if (Date.now() > stop) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return { ...st, ...base, included: false, l2_block: null, included_seen_unix_ms: null, included_after_send_ms: null, note: `not seen on L2 within ${maxWaitS} s after the run` };
}

/** The F1b block for the job summary (markdown). No key, no RPC URL. */
export function f1bMarkdown(r: F1bResult): string {
  const s = (ms: number | null) => (ms === null ? "n/a" : `${(ms / 1000).toFixed(1)} s`);
  return [
    "### F1b: delayed inbox while the sequencer is down (timing only, SIMULATED / PROTOTYPE)",
    "",
    "| Item | Value |",
    "|---|---|",
    `| L2 tx (signed, sent through the L1 Inbox) | \`${r.l2_tx}\` (from the testnode funnel, nonce ${r.nonce}) |`,
    `| L1 tx / block | ${r.l1_tx ? `\`${r.l1_tx}\` / ${r.l1_block}` : "not sent"} |`,
    `| Window: delayBlocks / delaySeconds | ${r.delay_blocks ?? "not read"} / ${r.delay_seconds ?? "not read"} (testnode default, never lowered) |`,
    `| Delay buffer (isDelayBufferable) | ${r.delay_bufferable ?? "not read"} |`,
    `| forceInclusion possible from | L1 block ${r.deadline_l1_block ?? "n/a"}, unix ${r.deadline_unix_s ?? "n/a"} (named, not waited for) |`,
    `| Included on L2 | ${r.included ? `yes, L2 block ${r.l2_block}, seen ${s(r.included_after_send_ms)} after the L1 send` : "no"} |`,
    `| Note | ${r.note} |`,
    "",
  ].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [cmd, stateFile, outFile, maxS] = process.argv.slice(2);
  const run = async () => {
    if (!stateFile) throw new Error("nitro-f1b: usage prepare|send|check <state.json> [out.json] [max s]");
    if (cmd === "prepare") {
      writeFileSync(stateFile, `${JSON.stringify(await prepare(process.env))}\n`);
      return "F1b prepared";
    }
    const st = JSON.parse(readFileSync(stateFile, "utf8")) as F1bState;
    if (cmd === "send") {
      let out: F1bState;
      try { out = await send(process.env, st); } catch (e) { out = { ...st, send_error: (e instanceof Error ? e.message : String(e)).split("\n")[0]!.slice(0, 200) }; }
      writeFileSync(stateFile, `${JSON.stringify(out)}\n`);
      return out.l1_tx ? `F1b sent: L1 block ${out.l1_block}, L2 tx ${out.l2_tx}` : `F1b not sent: ${out.send_error}`;
    }
    if (cmd === "check") {
      if (!outFile) throw new Error("nitro-f1b: check needs <out.json>");
      const back = process.env.FM_F1B_SEQUENCER_BACK_MS ? Number(process.env.FM_F1B_SEQUENCER_BACK_MS) : null;
      const r = await check(process.env, st, Number(maxS ?? 600), back);
      writeFileSync(outFile, `${JSON.stringify(r, null, 2)}\n`);
      return f1bMarkdown(r);
    }
    throw new Error(`nitro-f1b: unknown command ${cmd}`);
  };
  run().then((m) => console.log(m), (e: unknown) => { console.error((e instanceof Error ? e.message : String(e)).split("\n")[0]); process.exit(1); });
}
