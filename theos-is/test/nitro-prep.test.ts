// FM-41 part 3: the nitro-prep guard (local testnode L2 412346 behind 127.0.0.1 only). SIMULATED / PROTOTYPE.
import { describe, expect, it } from "vitest";
import { NITRO_FUND_PER_KEY, NITRO_MIN_BALANCE, nitroPrepGuard } from "../src/adapter/nitro-prep.js";

describe("nitro-prep guard", () => {
  it("accepts only the local testnode L2 on 127.0.0.1", () => {
    expect(() => nitroPrepGuard("http://127.0.0.1:8547", 412346)).not.toThrow();
  });
  it.each([421614, 42161, 42170])("refuses the public Arbitrum chain %i by name", (id) => {
    expect(() => nitroPrepGuard("http://127.0.0.1:8547", id)).toThrow(/public Arbitrum chain/);
  });
  it.each([1, 10, 1337, 2151908, 11155420, 31337])("refuses chain %i (not the testnode L2)", (id) => {
    expect(() => nitroPrepGuard("http://127.0.0.1:8547", id)).toThrow(/not the local testnode L2/);
  });
  it.each(["http://localhost:8547", "https://127.0.0.1:8547", "http://10.0.0.2:8547", "http://127.0.0.1.example.com:8547", "http://127.0.0.1:8547/rpc"])(
    "refuses the RPC %s (not a plain 127.0.0.1 URL)", (url) => {
      expect(() => nitroPrepGuard(url, 412346)).toThrow(/127\.0\.0\.1/);
    });
  it("tops up below 1 devnet ETH to 10, never more", () => {
    expect(NITRO_MIN_BALANCE < NITRO_FUND_PER_KEY).toBe(true);
    expect(NITRO_FUND_PER_KEY).toBe(10n * 10n ** 18n);
  });
});
