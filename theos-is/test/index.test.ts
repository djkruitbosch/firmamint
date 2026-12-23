import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { ALLOWED_CHAIN_IDS, DATA_LABEL, isAllowedChainId } from "../src/index.js";

describe("labels and networks", () => {
  it("labels data as simulated", () => {
    expect(DATA_LABEL).toBe("SIMULATED / PROTOTYPE");
  });

  it("allows only testnet chain ids", () => {
    expect(ALLOWED_CHAIN_IDS).toEqual([31337, 11155111, 11155420, 3151908, 2151908, 421614, 43113]);
    expect(isAllowedChainId(11155420)).toBe(true);
    expect(isAllowedChainId(421614)).toBe(true); // Arbitrum Sepolia (FM-49)
    expect(isAllowedChainId(43113)).toBe(true); // Avalanche Fuji (FM-49)
    for (const id of [1, 10, 8453, 42161, 42170, 43114]) expect(isAllowedChainId(id)).toBe(false);
  });
});

describe("chain seam", () => {
  const CHAIN_LIBS = /from\s+["'](viem|ethers|web3|@wagmi\/[^"']*|wagmi|@ethereumjs\/[^"']*|@safe-global\/[^"']*|permissionless)(\/[^"']*)?["']|import\(\s*["'](viem|ethers|web3)/;
  const root = join(import.meta.dirname, "..", "src");

  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  }

  it("no chain library is imported outside src/adapter/", () => {
    const offenders = files(root)
      .filter((f) => !relative(root, f).startsWith("adapter"))
      .filter((f) => CHAIN_LIBS.test(readFileSync(f, "utf8")));
    expect(offenders).toEqual([]);
  });

  it("the pattern does catch a chain import", () => {
    expect(CHAIN_LIBS.test('import { createPublicClient } from "viem";')).toBe(true);
    expect(CHAIN_LIBS.test('import { sepolia } from "viem/chains";')).toBe(true);
    expect(CHAIN_LIBS.test('import { x } from "./merkle.js";')).toBe(false);
  });
});
