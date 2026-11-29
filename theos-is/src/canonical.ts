// Canonical JSON and hashing (SIMULATED / PROTOTYPE). Everything that is signed or anchored is hashed over its
// canonical JSON form, so the same object gives the same bytes on every machine.

import { createHash } from "node:crypto";

/** A 32-byte hash as 0x-prefixed lowercase hex. */
export type Hex32 = `0x${string}`;

const HEX32 = /^0x[0-9a-f]{64}$/;

export function isHex32(value: unknown): value is Hex32 {
  return typeof value === "string" && HEX32.test(value);
}

/**
 * Canonical JSON: object keys sorted (by UTF-16 code unit), no whitespace, `undefined` object fields dropped.
 * Refuses values JSON can't round-trip (non-finite numbers, bigint, functions, symbols, undefined in arrays).
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  switch (typeof value) {
    case "string":
    case "boolean":
      return JSON.stringify(value);
    case "number":
      if (!Number.isFinite(value)) throw new TypeError("canonicalJson: non-finite number");
      return JSON.stringify(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((v) => {
          if (v === undefined) throw new TypeError("canonicalJson: undefined in array");
          return canonicalJson(v);
        }).join(",")}]`;
      }
      const obj = value as Record<string, unknown>;
      const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof value}`);
  }
}

export function sha256(data: Uint8Array | string): Hex32 {
  return `0x${createHash("sha256").update(data).digest("hex")}`;
}

export function hexToBytes(hex: Hex32): Buffer {
  return Buffer.from(hex.slice(2), "hex");
}

/** sha256 over the canonical JSON of `value`. */
export function hashCanonical(value: unknown): Hex32 {
  return sha256(canonicalJson(value));
}
