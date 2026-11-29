import { describe, expect, it } from "vitest";
import { LocalAdapter, merkleProof, merkleRoot, sha256, verifyMerkleProof, type Hex32 } from "../src/index.js";
import { adapterSuite } from "./adapter-suite.js";

const leaf = (i: number): Hex32 => sha256(`SIMULATED leaf ${i}`);

describe("Merkle tree", () => {
  it("every leaf verifies with its proof, for 1 to 9 leaves", () => {
    for (let n = 1; n <= 9; n++) {
      const leaves = Array.from({ length: n }, (_, i) => leaf(i));
      const root = merkleRoot(leaves);
      leaves.forEach((l, i) => expect(verifyMerkleProof(l, merkleProof(leaves, i), root)).toBe(true));
    }
    expect(merkleRoot([leaf(0)])).toBe(leaf(0));
  });

  it("a wrong leaf, proof or root fails", () => {
    const leaves = [0, 1, 2, 3, 4].map(leaf);
    const root = merkleRoot(leaves);
    const p = merkleProof(leaves, 2);
    expect(verifyMerkleProof(leaf(9), p, root)).toBe(false);
    expect(verifyMerkleProof(leaves[2]!, merkleProof(leaves, 1), root)).toBe(false);
    expect(verifyMerkleProof(leaves[2]!, p, leaf(0))).toBe(false);
    expect(() => merkleProof(leaves, 5)).toThrow();
    expect(() => merkleRoot([])).toThrow();
  });
});

describe("LocalAdapter", () => {
  it("is an in-memory chain, not a network", () => {
    expect(new LocalAdapter().chainId).toBe(0);
  });
});

// The shared ChainAdapter suite (test/adapter-suite.ts); test/evm.test.ts runs the same one on Anvil.
adapterSuite("LocalAdapter", async () => ({ chain: new LocalAdapter(), who: (name) => `${name} (SIMULATED)` }));
