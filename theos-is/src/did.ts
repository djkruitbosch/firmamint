// DID format (THEOS v1.7.2 §14 seam). SIMULATED / PROTOTYPE.
//   off-chain form: did:firma:{uuid}                     (what THEOS-IS stores from day one)
//   on-chain form:  did:firma:{chain_id}:{on_chain_id}   (compatible; chain_id must be an allowed testnet)

import { randomUUID } from "node:crypto";
import { isAllowedChainId } from "./networks.js";

export type FirmaDid = `did:firma:${string}`;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UUID_DID = /^did:firma:([0-9a-f-]{36})$/;
const CHAIN_DID = /^did:firma:([1-9][0-9]{0,18}):([0-9a-zA-Z]{1,78})$/;

export type ParsedDid =
  | { kind: "uuid"; did: FirmaDid; uuid: string }
  | { kind: "chain"; did: FirmaDid; chainId: number; onChainId: string };

export function newDid(): FirmaDid {
  return `did:firma:${randomUUID()}`;
}

export function didFromUuid(uuid: string): FirmaDid {
  const u = uuid.toLowerCase();
  if (!UUID.test(u)) throw new Error(`not a uuid: ${uuid}`);
  return `did:firma:${u}`;
}

/** The on-chain form. Refuses any chain id that is not an allowed testnet. */
export function chainDid(chainId: number, onChainId: string | bigint): FirmaDid {
  if (!isAllowedChainId(chainId)) throw new Error(`chain ${chainId} is not an allowed testnet`);
  const id = String(onChainId);
  if (!/^[0-9a-zA-Z]{1,78}$/.test(id)) throw new Error(`bad on-chain id: ${id}`);
  return `did:firma:${chainId}:${id}`;
}

/** Parse either form; returns null for anything else (including chain forms on a non-testnet chain). */
export function parseDid(did: string): ParsedDid | null {
  const u = UUID_DID.exec(did);
  if (u && UUID.test(u[1]!)) return { kind: "uuid", did: did as FirmaDid, uuid: u[1]! };
  const c = CHAIN_DID.exec(did);
  if (c) {
    const chainId = Number(c[1]);
    if (!isAllowedChainId(chainId)) return null;
    return { kind: "chain", did: did as FirmaDid, chainId, onChainId: c[2]! };
  }
  return null;
}

export function isFirmaDid(value: unknown): value is FirmaDid {
  return typeof value === "string" && parseDid(value) !== null;
}
