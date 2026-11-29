// Merkle tree for audit anchors (SIMULATED / PROTOTYPE). One root per batch of trace events goes on-chain
// (ChainAdapter.anchorBatch); each trace keeps its proof off-chain.
//
// Rules (FM-4's Solidity verifier must match them):
//   leaf = sha256(0x00 || canonical JSON of the trace without firmamint_attestation_id)   (see trace.ts traceLeaf)
//   node = sha256(0x01 || min(a, b) || max(a, b))   (pairs sorted bytewise, so a proof needs no left/right flags)
//   an odd node at the end of a level moves up unchanged; a single leaf is its own root.
// The 0x00 / 0x01 prefixes keep a leaf from ever being read as an inner node.

import { createHash } from "node:crypto";
import { hexToBytes, isHex32, type Hex32 } from "./canonical.js";

const NODE = Buffer.from([0x01]);

export function hashPair(a: Hex32, b: Hex32): Hex32 {
  const [x, y] = Buffer.compare(hexToBytes(a), hexToBytes(b)) <= 0 ? [a, b] : [b, a];
  return `0x${createHash("sha256").update(NODE).update(hexToBytes(x)).update(hexToBytes(y)).digest("hex")}`;
}

/** All levels, leaves first, root last. */
function levels(leaves: readonly Hex32[]): Hex32[][] {
  if (leaves.length === 0) throw new Error("merkle: no leaves");
  for (const l of leaves) if (!isHex32(l)) throw new Error(`merkle: bad leaf ${String(l)}`);
  const out: Hex32[][] = [[...leaves]];
  while (out[out.length - 1]!.length > 1) {
    const cur = out[out.length - 1]!;
    const next: Hex32[] = [];
    for (let i = 0; i < cur.length; i += 2) next.push(i + 1 < cur.length ? hashPair(cur[i]!, cur[i + 1]!) : cur[i]!);
    out.push(next);
  }
  return out;
}

export function merkleRoot(leaves: readonly Hex32[]): Hex32 {
  const lv = levels(leaves);
  return lv[lv.length - 1]![0]!;
}

/** Sibling hashes from the leaf up to (not including) the root. */
export function merkleProof(leaves: readonly Hex32[], index: number): Hex32[] {
  if (!Number.isInteger(index) || index < 0 || index >= leaves.length) throw new Error(`merkle: index ${index} out of range`);
  const proof: Hex32[] = [];
  let i = index;
  for (const level of levels(leaves).slice(0, -1)) {
    const sib = i % 2 === 0 ? i + 1 : i - 1;
    if (sib < level.length) proof.push(level[sib]!);
    i = Math.floor(i / 2);
  }
  return proof;
}

export function verifyMerkleProof(leaf: Hex32, proof: readonly Hex32[], root: Hex32): boolean {
  if (!isHex32(leaf) || !isHex32(root) || !proof.every(isHex32)) return false;
  return proof.reduce<Hex32>((acc, sib) => hashPair(acc, sib), leaf) === root;
}
