// FM-41 review 2026-11-29 18:10: F1 on the Nitro testnode stops the sequencer, which is also the RPC. SIMULATED / PROTOTYPE.
import { describe, expect, it } from "vitest";
import { errorClassOf, errorDetailOf } from "../src/adapter/op-clocks.js";
import { errorBreakdown, fundsVerdict } from "../src/bench-run.js";

describe("bench resend after an outage (FM-41 F1)", () => {
  it("a restarting Nitro sequencer's answer is an outage (resend), not a refusal", () => {
    expect(errorClassOf(new Error("sequencer temporarily not available"))).toBe("rpc-unreachable");
    expect(errorClassOf(new Error("no sequencer"))).toBe("rpc-unreachable");
    expect(errorClassOf(new Error("nonce too low: address 0x.., tx: 5 state: 6"))).toBe("nonce");
    expect(errorClassOf(new Error("execution reverted"))).toBe("rpc-refused");
  });

  it("names the failed valid ops by phase/status/error_class, most first", () => {
    const rows = [
      { phase: "fault-F1", status: "rejected", error_class: "nonce" },
      { phase: "fault-F1", status: "rejected", error_class: "nonce" },
      { phase: "fault-F3", status: "reverted", error_class: "revert" },
      { phase: "steady-5", status: "error", error_class: "" },
    ];
    expect(errorBreakdown(rows)).toBe("fault-F1/rejected/nonce: 2, fault-F3/reverted/revert: 1, steady-5/error/none: 1");
  });

  it("an insufficient-funds answer from a stale node is resent, a real one stays rejected (review 20:10)", () => {
    const cost = 300_000n * 3_000_000_000n;
    expect(fundsVerdict({ head: 900, seen: 1500, balance: 0n, cost })).toBe("stale-head");
    expect(fundsVerdict({ head: 1500, seen: 1500, balance: 10n ** 19n, cost })).toBe("stale-state");
    expect(fundsVerdict({ head: null, seen: 1500, balance: 0n, cost })).toBe("no-answer");
    expect(fundsVerdict({ head: 1500, seen: 1500, balance: null, cost })).toBe("no-answer");
    expect(fundsVerdict({ head: 1501, seen: 1500, balance: cost - 1n, cost })).toBe("real");
    expect(fundsVerdict({ head: 3, seen: -1, balance: 0n, cost })).toBe("real");
  });

  it("logs the node's own words without a URL or the request body", () => {
    const e = Object.assign(new Error("long"), {
      details: "insufficient funds for gas * price + value: balance 0, tx cost 900000000000000",
      shortMessage: "The total cost exceeds the balance",
    });
    expect(errorDetailOf(e)).toBe("insufficient funds for gas * price + value: balance 0, tx cost 900000000000000");
    expect(errorDetailOf(new Error("refused at http://127.0.0.1:8547/x\nRequest body: {\"raw\":1}"))).toBe("refused at <url>");
  });
});
