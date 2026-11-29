// FM-41 part 3: F1b helpers (delayed inbox timing on the local Nitro testnode). SIMULATED / PROTOTYPE.
import { describe, expect, it } from "vitest";
import { keccak256 } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { check, f1bMarkdown, forceInclusionDeadline, prepare, send, signedTxMessage, type F1bResult } from "../src/adapter/nitro-f1b.js";

// A throwaway test key (keccak of a SIMULATED label), never a real key.
const KEY = keccak256(new TextEncoder().encode("SIMULATED / PROTOTYPE: FM-41 f1b test key"));

describe("nitro-f1b helpers", () => {
  it("wraps a signed tx as L2 message kind 0x04", () => {
    expect(signedTxMessage("0xf86c01")).toBe("0x04f86c01");
  });
  it("computes the force-inclusion deadline from the window", () => {
    expect(forceInclusionDeadline(100n, 1_000n, 5_760n, 86_400n)).toEqual({ block: 5_860n, time: 87_400n });
  });
  it("refuses a non-127.0.0.1 RPC before any call", async () => {
    await expect(prepare({ FM_RPC: "http://localhost:8547", FM_NITRO_FUNNEL_KEY: KEY })).rejects.toThrow(/127\.0\.0\.1/);
    const st = { l2_tx: "0x00", signed: "0x00", from: privateKeyToAccount(KEY).address, nonce: 0 } as const;
    await expect(send({ FM_L1_RPC: "https://example.org", FM_NITRO_FUNNEL_KEY: KEY, FM_ARB_INBOX: "0x", FM_ARB_SEQUENCER_INBOX: "0x" }, st)).rejects.toThrow(/127\.0\.0\.1/);
  });
  it("reports a tx that was never sent without touching an RPC", async () => {
    const r = await check({}, { l2_tx: "0x01", signed: "0x02", from: "0x0000000000000000000000000000000000000001", nonce: 3, send_error: "boom" }, 1, null);
    expect(r.included).toBe(false);
    expect(r.note).toBe("not sent: boom");
  });
  it("prints the timing table without keys or URLs", () => {
    const r: F1bResult = {
      l2_tx: "0xaa", signed: "0xbb", from: "0x0000000000000000000000000000000000000001", nonce: 7, l1_tx: "0xcc", l1_block: 50,
      delay_blocks: "5760", delay_seconds: "86400", delay_bufferable: "false", deadline_l1_block: "5810", deadline_unix_s: "99",
      included: true, l2_block: 120, included_seen_unix_ms: 2, included_after_send_ms: 61_500, sequencer_back_unix_ms: 1, note: "n",
    };
    const md = f1bMarkdown(r);
    expect(md).toContain("yes, L2 block 120, seen 61.5 s after the L1 send");
    expect(md).toContain("5760 / 86400");
    expect(md).not.toMatch(/http|0xbb/);
  });
});
