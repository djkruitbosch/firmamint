// Anchor a batch of an instance's traces through any ChainAdapter (SIMULATED / PROTOTYPE).
// Takes every not-yet-attested row of the store, posts one Merkle root, and records each row's attestation.

import type { Caller, ChainAdapter } from "./adapter/types.js";
import { merkleProof, merkleRoot } from "./merkle.js";
import { attestationId, traceLeaf, type TraceStore } from "./trace.js";

export async function anchorPending(
  store: TraceStore, chain: ChainAdapter, anchorKey: Caller, batchId: string,
): Promise<{ root: `0x${string}`; count: number } | null> {
  const pending = store.rows().filter((r) => !store.attestation(r.trace_id));
  if (pending.length === 0) return null;
  const leaves = pending.map(traceLeaf);
  const root = merkleRoot(leaves);
  await chain.anchorBatch(anchorKey, { instanceId: store.instanceId, batchId, root, count: leaves.length });
  pending.forEach((r, i) => store.attest(r.trace_id, {
    attestation_id: attestationId(store.instanceId, batchId, i),
    batch_id: batchId,
    leaf_index: i,
    root,
    proof: merkleProof(leaves, i),
  }));
  return { root, count: leaves.length };
}
