// FM-42 part 2b: the avalanche-prep guard (local L1 7311020 behind 127.0.0.1 only) and the §9.1 validator rows.
// SIMULATED / PROTOTYPE (made-up node ids, local test values).
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { afterAll, describe, expect, it } from "vitest";
import { AVA_FUND_PER_KEY, AVA_MIN_BALANCE, avaPrepGuard, findEwoqKey, funderGuard, validatorCheck, validatorRows } from "../src/adapter/avalanche-prep.js";
import { checkValidatorSet } from "../src/adapter/avalanche-clocks.js";

const RPC = "http://127.0.0.1:9650/ext/bc/2Xyz9SIMULATEDblockchainIdAbc/rpc";

describe("avalanche-prep guard", () => {
  it("accepts only the local L1 7311020 on 127.0.0.1 (with the /ext/bc/<id>/rpc path)", () => {
    expect(() => avaPrepGuard(RPC, 7311020)).not.toThrow();
  });
  it.each([43113, 43114, 43112])("refuses %i by name (Fuji, C-Chain, local C-Chain)", (id) => {
    expect(() => avaPrepGuard(RPC, id)).toThrow(/public or C-Chain id/);
  });
  it.each([1, 10, 412346, 2151908, 11155420, 31337])("refuses chain %i (not the local L1)", (id) => {
    expect(() => avaPrepGuard(RPC, id)).toThrow(/not the local L1/);
  });
  it.each([
    "http://localhost:9650/ext/bc/x/rpc", "https://127.0.0.1:9650/ext/bc/x/rpc", "http://10.0.0.2:9650/ext/bc/x/rpc",
    "http://127.0.0.1.example.com:9650/ext/bc/x/rpc", "http://127.0.0.1:9650/../x", "http://127.0.0.1:9650?x=1",
  ])("refuses the RPC %s (not a plain 127.0.0.1 URL)", (url) => {
    expect(() => avaPrepGuard(url, 7311020)).toThrow(/127\.0\.0\.1/);
  });
  it("refuses a funder key that isn't the expected genesis address", () => {
    expect(() => funderGuard("0x8db97C7cEcE249c2b98bDC0226Cc4C2A57BF52FC", "0x8db97c7cece249c2b98bdc0226cc4c2a57bf52fc")).not.toThrow();
    expect(() => funderGuard("0x70997970C51812dc3A010C7d01b50e0d17dc79C8", "0x8db97C7cEcE249c2b98bDC0226Cc4C2A57BF52FC")).toThrow(/not 0x8db9/);
  });
  it("tops up below 1 test token to 10, never more", () => {
    expect(AVA_MIN_BALANCE < AVA_FUND_PER_KEY).toBe(true);
    expect(AVA_FUND_PER_KEY).toBe(10n * 10n ** 18n);
  });
});

describe("validator rows (platform.getCurrentValidators, §9.1)", () => {
  const five = Array.from({ length: 5 }, (_, i) => ({ nodeID: `NodeID-SIMULATED${i}`, weight: "100", balance: "999000000", validationID: `v${i}` }));
  it("maps an L1 result and passes 5 × 100 with balances", () => {
    const line = checkValidatorSet(validatorRows({ validators: five }));
    expect(line).toContain("NodeID-SIMULATED0 weight 100 balance 999000000");
  });
  it("refuses 4 validators, unequal weight and a balance of 0", () => {
    expect(() => checkValidatorSet(validatorRows({ validators: five.slice(1) }))).toThrow(/not 5/);
    expect(() => checkValidatorSet(validatorRows({ validators: [...five.slice(1), { ...five[0]!, weight: "200" }] }))).toThrow(/weights/);
    expect(() => checkValidatorSet(validatorRows({ validators: [...five.slice(1), { ...five[0]!, balance: "0" }] }))).toThrow(/balance 0/);
  });
  it("refuses a result without a validators array", () => {
    expect(() => validatorRows({})).toThrow(/no validators array/);
  });
  it("refuses a P-Chain URI that isn't a plain 127.0.0.1 URL, before any request", async () => {
    await expect(validatorCheck("http://10.0.0.2:9650", "2SIMULATEDsubnetIdAbcdefghijkmnopqrstuvwxyz12")).rejects.toThrow(/127\.0\.0\.1/);
    await expect(validatorCheck("http://127.0.0.1:9650", "not-a-cb58-id")).rejects.toThrow(/cb58/);
  });
});

describe("findEwoqKey (the ewoq key from the CLI, not from this repo)", () => {
  // Fresh random keys stand in for ewoq: the real key is never written into the repo, not even in a test.
  const THEOS = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const dir = mkdtempSync(join(THEOS, ".work-ewoq-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const key = generatePrivateKey();
  const other = generatePrivateKey();
  const addr = privateKeyToAccount(key).address;
  const noise = "\u0000\u0007validator stake must be less than or equal to initial supply";

  it("takes only the 64-hex run in the CLI binary whose address is the expected one", () => {
    const bin = join(dir, "avalanche");
    writeFileSync(bin, Buffer.from(`${noise}${other.slice(2)}${noise}${"f".repeat(64)}supply${key.slice(2)}Should${noise}`, "latin1"));
    expect(findEwoqKey({ keyFile: join(dir, "missing.pk"), cliBin: bin, expected: addr.toLowerCase() })).toBe(key);
  });
  it("refuses a CLI binary without the expected key", () => {
    const bin = join(dir, "avalanche-other");
    writeFileSync(bin, `${noise}${other.slice(2)}${noise}`);
    expect(() => findEwoqKey({ cliBin: bin, expected: addr })).toThrow(/no key of/);
    expect(() => findEwoqKey({ cliBin: join(dir, "nope"), expected: addr })).toThrow(/no ewoq key file/);
  });
  it("prefers the CLI's key file, and refuses one with another key", () => {
    const pk = join(dir, "ewoq.pk");
    writeFileSync(pk, `${key.slice(2)}\n`);
    expect(findEwoqKey({ keyFile: pk, expected: addr })).toBe(key);
    writeFileSync(pk, other.slice(2));
    expect(() => findEwoqKey({ keyFile: pk, cliBin: join(dir, "avalanche"), expected: addr })).toThrow(/not the key of/);
  });
});
