// FM-31 part 2: on the local OP devnet, find where the newest anchor tx's L2 block was published on L1 (the batch
// inclusion block, E5 publication) and check it from the kept payloads alone. SIMULATED / PROTOTYPE, reads only: no
// key, no send. The chain pair must be the devnet's (L1 3151908 / L2 2151908) or OP Sepolia's; anything else is refused.
//
//   FM_L1_RPC=.. FM_RPC=.. FM_OP_NODE_RPC=.. [FM_BEACON=..] FM_ANCHOR=0x.. npm run --silent l1-inclusion
//
// Prints one result line "l1-inclusion: ..." and writes the inclusion (public values only: hashes, tx data, blobs) to
// .work-l1-inclusion/chain-<l2 id>.json (git-ignored). Part 4 puts it in the export bundle and the devnet job.

import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { beaconHttp, findL1Inclusion, jsonRpc, latestAnchorTx } from "./adapter/l1-inclusion.js";

function need(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`l1-inclusion: ${name} is not set`);
  return v;
}

async function main(): Promise<void> {
  const l2 = jsonRpc(need("FM_RPC"));
  const anchor = need("FM_ANCHOR");
  const beaconUrl = process.env.FM_BEACON;
  const ep = { l1: jsonRpc(need("FM_L1_RPC")), l2, opNode: jsonRpc(need("FM_OP_NODE_RPC")), beacon: beaconUrl ? beaconHttp(beaconUrl) : null };
  const a = await latestAnchorTx(l2, anchor);
  if (!a) throw new Error(`l1-inclusion: no BatchAnchored event at ${anchor}`);
  const inc = await findL1Inclusion(ep, { l2Block: a.block, txHash: a.tx, log: (l) => console.log(`  ${l}`) });
  const dir = resolve(".work-l1-inclusion");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `chain-${inc.l2_chain_id}.json`);
  writeFileSync(file, `${JSON.stringify(inc, null, 2)}\n`);
  const kinds = inc.payloads.map((p) => (p.kind === "blob" ? `blob ${p.blob_index}` : "calldata")).join(" + ");
  console.log(`l1-inclusion: passed: L2 block ${inc.l2.block} (anchor tx ${inc.l2.tx}, L1 origin ${inc.l2.l1_origin}) published in L1 block ${inc.l1.block} (batcher tx ${inc.l1.tx}; channel ${inc.channel_id}; ${kinds}); checked from the payloads`);
}

main().catch((e: unknown) => {
  console.log(`l1-inclusion: FAILED: ${(e as Error).message}`);
  process.exit(1);
});
