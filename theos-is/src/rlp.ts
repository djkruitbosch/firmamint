// RLP (Ethereum's Recursive Length Prefix), encode and strict decode, in plain TypeScript (FM-30). SIMULATED /
// PROTOTYPE. Used by the offline bundle check (export.ts) for block headers, receipts and trie nodes; no chain library
// (see keccak.ts for why).

export type RlpItem = Uint8Array | RlpItem[];

function lengthBytes(n: number): Uint8Array {
  const out: number[] = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) out.unshift(v % 256);
  return Uint8Array.from(out);
}

function withPrefix(short: number, long: number, body: Uint8Array): Uint8Array {
  if (body.length <= 55) return concatBytes([Uint8Array.of(short + body.length), body]);
  const lb = lengthBytes(body.length);
  return concatBytes([Uint8Array.of(long + lb.length), lb, body]);
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

export function rlpEncode(item: RlpItem): Uint8Array {
  if (item instanceof Uint8Array) {
    if (item.length === 1 && item[0]! < 0x80) return item;
    return withPrefix(0x80, 0xb7, item);
  }
  return withPrefix(0xc0, 0xf7, concatBytes(item.map(rlpEncode)));
}

/** Decode one RLP item that fills `data` exactly; throws on anything malformed or non-canonical. */
export function rlpDecode(data: Uint8Array): RlpItem {
  const [item, end] = decodeAt(data, 0);
  if (end !== data.length) throw new Error("rlp: trailing bytes");
  return item;
}

function readLength(data: Uint8Array, at: number, n: number): number {
  if (n === 0 || at + n > data.length) throw new Error("rlp: truncated length");
  if (data[at] === 0) throw new Error("rlp: length with leading zero");
  let len = 0;
  for (let i = 0; i < n; i++) len = len * 256 + data[at + i]!;
  if (len <= 55) throw new Error("rlp: long form for a short item");
  return len;
}

function decodeAt(data: Uint8Array, at: number): [RlpItem, number] {
  if (at >= data.length) throw new Error("rlp: truncated");
  const p = data[at]!;
  if (p < 0x80) return [data.subarray(at, at + 1), at + 1];
  let start: number;
  let len: number;
  let isList: boolean;
  if (p <= 0xb7) { isList = false; len = p - 0x80; start = at + 1; }
  else if (p <= 0xbf) { isList = false; len = readLength(data, at + 1, p - 0xb7); start = at + 1 + (p - 0xb7); }
  else if (p <= 0xf7) { isList = true; len = p - 0xc0; start = at + 1; }
  else { isList = true; len = readLength(data, at + 1, p - 0xf7); start = at + 1 + (p - 0xf7); }
  const end = start + len;
  if (end > data.length) throw new Error("rlp: truncated item");
  if (!isList) {
    if (len === 1 && data[start]! < 0x80) throw new Error("rlp: single byte not encoded as itself");
    return [data.subarray(start, end), end];
  }
  const items: RlpItem[] = [];
  let pos = start;
  while (pos < end) {
    const [it, next] = decodeAt(data, pos);
    if (next > end) throw new Error("rlp: list item overruns the list");
    items.push(it);
    pos = next;
  }
  return [items, end];
}
