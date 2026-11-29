// FM-16 on LocalAdapter: the shared two-instance suite (test/instance-suite.ts), plus the chain-key helper.
// SIMULATED / PROTOTYPE.

import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { LocalAdapter, newChainKey } from "../src/index.js";
import { instanceSuite } from "./instance-suite.js";

describe("newChainKey", () => {
  it("gives fresh keys whose secret doesn't show in JSON or console output", () => {
    const a = newChainKey();
    const b = newChainKey();
    expect(a.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(a.address).not.toBe(b.address);
    expect(a.privateKey).toMatch(/^0x[0-9a-f]{64}$/);
    expect(JSON.stringify(a)).not.toContain(a.privateKey.slice(2));
    expect(inspect(a)).not.toContain(a.privateKey.slice(2));
    expect(Object.isFrozen(a)).toBe(true);
  });
});

// One shared in-memory chain per suite run: LocalAdapter needs no keys.
instanceSuite("LocalAdapter", async () => {
  const chain = new LocalAdapter();
  return { connect: async () => chain };
});
