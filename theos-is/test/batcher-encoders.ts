// Test-only encoders for OP Stack batcher data (FM-31), shared by batch-decoder.test.ts and l1-inclusion.test.ts.
// SIMULATED / PROTOTYPE: every tx is signed by a throwaway key on the local devnet L2 chain id (2151908) and never
// sent anywhere. They follow the OP Stack spec / op-node, as the batcher writes the data.

import { randomBytes } from "node:crypto";
import { parseTransaction, type Hex, type TransactionSerializable } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { BLOB_SIZE, MAX_BLOB_DATA, type SpanContext } from "../src/batch-decoder.js";
import { concatBytes, rlpEncode, type RlpItem } from "../src/rlp.js";
import { DATA_LABEL } from "../src/label.js";

export const CHAIN_ID = 2151908n; // local OP devnet L2 (scripts/check_networks.py)
export const ctx: SpanContext = { genesisTimestamp: 1_700_000_000n, blockTime: 2n, chainId: CHAIN_ID };
export const bytes = (h: string) => Uint8Array.from(Buffer.from(h.replace(/^0x/, ""), "hex"));
export const intB = (v: bigint | number) => { const b = BigInt(v); if (b === 0n) return new Uint8Array(0); let h = b.toString(16); if (h.length % 2) h = `0${h}`; return bytes(h); };
export const pad32 = (h: string) => bytes(h.replace(/^0x/, "").padStart(64, "0"));
export const label = new TextEncoder().encode(DATA_LABEL);

export function uvarint(v: bigint | number): Uint8Array {
  let x = BigInt(v);
  const out: number[] = [];
  do { let b = Number(x & 0x7fn); x >>= 7n; if (x > 0n) b |= 0x80; out.push(b); } while (x > 0n);
  return Uint8Array.from(out);
}
export function bits(list: boolean[]): Uint8Array {
  let v = 0n;
  list.forEach((b, i) => { if (b) v |= 1n << BigInt(i); });
  const n = Math.ceil(list.length / 8);
  if (n === 0) return new Uint8Array(0);
  return bytes(v.toString(16).padStart(n * 2, "0"));
}
export function frame(channelId: Uint8Array, n: number, data: Uint8Array, last: boolean): Uint8Array {
  const h = new Uint8Array(6);
  new DataView(h.buffer).setUint16(0, n);
  new DataView(h.buffer).setUint32(2, data.length);
  return concatBytes([channelId, h, data, Uint8Array.of(last ? 1 : 0)]);
}
export const batcherData = (...frames: Uint8Array[]) => concatBytes([Uint8Array.of(0), ...frames]);
export const batchItem = (type: number, body: Uint8Array) => rlpEncode(concatBytes([Uint8Array.of(type), body]));

export async function signedTxs(): Promise<Hex[]> {
  const acct = privateKeyToAccount(generatePrivateKey());
  const to = `0x${"ab".repeat(20)}` as Hex;
  const txs: TransactionSerializable[] = [
    { type: "eip1559", chainId: Number(CHAIN_ID), nonce: 0, to, value: 0n, gas: 90_000n, maxFeePerGas: 2_000_000_000n, maxPriorityFeePerGas: 1_000_000n, data: `0x${Buffer.from(label).toString("hex")}` },
    { type: "eip1559", chainId: Number(CHAIN_ID), nonce: 1, value: 0n, gas: 300_000n, maxFeePerGas: 7n, maxPriorityFeePerGas: 0n, data: "0x6000", accessList: [{ address: to, storageKeys: [`0x${"01".repeat(32)}`] }] }, // creation
    { type: "eip2930", chainId: Number(CHAIN_ID), nonce: 2, to, value: 5n, gas: 21_000n, gasPrice: 9n, accessList: [] },
    { type: "legacy", chainId: Number(CHAIN_ID), nonce: 3, to, value: 1n, gas: 21_000n, gasPrice: 3n }, // EIP-155
  ];
  return Promise.all(txs.map((t) => acct.signTransaction(t)));
}

/** FM-31 part 6: one signed EIP-7702 set-code tx (type 4, allowed in span batches since Isthmus), test only. */
export async function signedSetCodeTx(): Promise<Hex> {
  const acct = privateKeyToAccount(generatePrivateKey());
  const auth = await acct.signAuthorization({ chainId: Number(CHAIN_ID), address: `0x${"cd".repeat(20)}`, nonce: 1 });
  return acct.signTransaction({
    type: "eip7702", chainId: Number(CHAIN_ID), nonce: 0, to: acct.address, value: 0n, gas: 100_000n, maxFeePerGas: 3n, maxPriorityFeePerGas: 1n,
    data: "0x01", accessList: [{ address: `0x${"ab".repeat(20)}`, storageKeys: [] }], authorizationList: [auth],
  });
}

/** A span batch over `blocks` (tx lists as signed hex), as op-node's span batch encoder writes it. */
export function spanBatch(relTs: bigint, l1Origin: bigint, originBits: boolean[], blocks: Hex[][], unprotectedLegacy = false): Uint8Array {
  const all = blocks.flat().map((h) => ({ raw: h, tx: parseTransaction(h) }));
  const creation = all.map((t) => !t.tx.to);
  const yp = all.map((t) => t.tx.yParity === 1 || (t.tx.type === "legacy" && ((t.tx.v ?? 0n) % 2n === 0n)));
  const sigs = concatBytes(all.flatMap((t) => [pad32(t.tx.r!), pad32(t.tx.s!)]));
  const tos = concatBytes(all.filter((t) => t.tx.to).map((t) => bytes(t.tx.to!)));
  const acl = (a: readonly { address: Hex; storageKeys: readonly Hex[] }[] | undefined): RlpItem => (a ?? []).map((e) => [bytes(e.address), e.storageKeys.map(bytes)]);
  const datas = concatBytes(all.map(({ tx }) => {
    const d = bytes(tx.data ?? "0x");
    if (tx.type === "legacy") return rlpEncode([intB(tx.value ?? 0n), intB(tx.gasPrice ?? 0n), d]);
    if (tx.type === "eip2930") return concatBytes([Uint8Array.of(1), rlpEncode([intB(tx.value ?? 0n), intB(tx.gasPrice ?? 0n), d, acl(tx.accessList)])]);
    if (tx.type === "eip7702") {
      // op-node spanBatchSetCodeTxData (Isthmus): [value, tip, max_fee, data, access_list, authorization_list].
      const auth: RlpItem = (tx.authorizationList ?? []).map((a) => [
        intB(a.chainId), bytes(a.address), intB(a.nonce), intB(a.yParity ?? 0), intB(BigInt(a.r!)), intB(BigInt(a.s!)),
      ]);
      return concatBytes([Uint8Array.of(4), rlpEncode([intB(tx.value ?? 0n), intB(tx.maxPriorityFeePerGas ?? 0n), intB(tx.maxFeePerGas ?? 0n), d, acl(tx.accessList), auth])]);
    }
    return concatBytes([Uint8Array.of(2), rlpEncode([intB(tx.value ?? 0n), intB(tx.maxPriorityFeePerGas ?? 0n), intB(tx.maxFeePerGas ?? 0n), d, acl(tx.accessList)])]);
  }));
  const legacy = all.filter((t) => t.tx.type === "legacy").map(() => !unprotectedLegacy);
  return concatBytes([
    uvarint(relTs), uvarint(l1Origin), randomBytes(20), randomBytes(20),
    uvarint(blocks.length), bits(originBits), ...blocks.map((b) => uvarint(b.length)),
    bits(creation), bits(yp), sigs, tos, datas,
    ...all.map((t) => uvarint(t.tx.nonce ?? 0)), ...all.map((t) => uvarint(t.tx.gas ?? 0n)), bits(legacy),
  ]);
}

export function singularBatch(ts: bigint, epoch: bigint, txs: Hex[]): Uint8Array {
  return rlpEncode([randomBytes(32), intB(epoch), randomBytes(32), intB(ts), txs.map(bytes)]);
}

/** op-service eth.Blob.FromData (encoding version 0), test only. */
export function encodeBlob(data: Uint8Array): Uint8Array {
  if (data.length > MAX_BLOB_DATA) throw new Error("too big");
  const b = new Uint8Array(BLOB_SIZE);
  let r = 0;
  let w = 0;
  const buf = new Uint8Array(31);
  const read1 = () => (r < data.length ? data[r++]! : 0);
  const read31 = () => { buf.fill(0); const n = Math.max(0, Math.min(31, data.length - r)); buf.set(data.subarray(r, r + n)); r += n; };
  const write1 = (v: number) => { b[w++] = v; };
  const write31 = () => { b.set(buf, w); w += 31; };
  for (let round = 0; round < 1024 && r < data.length; round++) {
    if (round === 0) {
      buf.fill(0); buf[0] = 0; buf[1] = (data.length >> 16) & 0xff; buf[2] = (data.length >> 8) & 0xff; buf[3] = data.length & 0xff;
      const n = Math.min(27, data.length); buf.set(data.subarray(0, n), 4); r += n;
    } else read31();
    const x = read1(); write1(x & 0x3f); write31();
    read31(); const y = read1(); write1((y & 0x0f) | ((x & 0xc0) >> 2)); write31();
    read31(); const z = read1(); write1(z & 0x3f); write31();
    read31(); write1(((z & 0xc0) >> 2) | ((y & 0xf0) >> 4)); write31();
  }
  return b;
}
