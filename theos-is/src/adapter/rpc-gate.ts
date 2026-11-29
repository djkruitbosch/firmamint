// An RPC gate for E3 (FM-23): a local HTTP forwarder in front of a testnet RPC that can be closed and opened again,
// so the instance's chain connection is really cut (connections are reset) while it keeps working. SIMULATED /
// PROTOTYPE. It listens on 127.0.0.1 only, forwards JSON-RPC bodies unchanged and never logs them (a body may carry a
// signed tx, never a key: keys stay in the adapter). The target is taken as given; EvmAdapter.connect checks the
// chain id behind the gate like for any RPC.
// FM-35 (E11): it can also play a censoring sequencer for one sender (`ignoreSender`): that sender's raw txs are
// answered with their hash but never forwarded. It lives under src/adapter/ because it recovers the signer with viem.

import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { keccak256, recoverTransactionAddress, type Hex } from "viem";

export interface RpcGate {
  /** http://127.0.0.1:<port>: give this to EvmAdapter instead of the target. */
  readonly url: string;
  /** Is the gate closed (the RPC unreachable)? */
  readonly closed: boolean;
  /** Close the gate: every open connection is reset and new requests are reset at once. */
  down(): Promise<void>;
  /** Open the gate again. */
  up(): Promise<void>;
  /** Stop the forwarder. */
  close(): Promise<void>;
  /**
   * FM-35 (E11): act as a censoring sequencer for `address` (null: stop). Its `eth_sendRawTransaction` gets the tx
   * hash back as if accepted, but the tx is never forwarded, so it never lands. Everything else passes unchanged.
   */
  ignoreSender(address: string | null): void;
  /** Hashes of the txs the gate ignored so far (public values), oldest first. */
  readonly ignored: readonly string[];
}

/**
 * FM-35: if `body` is one `eth_sendRawTransaction` signed by `sender`, the JSON-RPC answer an accepting node gives
 * (the tx hash), and the hash; else null. A batch (array) that holds such a tx gives "drop" (the request is reset).
 */
export async function censoredAnswer(body: Buffer, sender: string): Promise<{ answer: string; hash: string } | "drop" | null> {
  let msg: unknown;
  try {
    msg = JSON.parse(body.toString("utf8"));
  } catch {
    return null;
  }
  const one = async (m: unknown): Promise<string | null> => {
    const r = m as { method?: unknown; params?: unknown };
    if (!r || r.method !== "eth_sendRawTransaction" || !Array.isArray(r.params)) return null;
    const raw = r.params[0];
    if (typeof raw !== "string" || !/^0x[0-9a-fA-F]+$/.test(raw)) return null;
    let from: string;
    try {
      from = await recoverTransactionAddress({ serializedTransaction: raw as never });
    } catch {
      return null;
    }
    return from.toLowerCase() === sender.toLowerCase() ? keccak256(raw as Hex) : null;
  };
  if (Array.isArray(msg)) {
    for (const m of msg) if (await one(m)) return "drop";
    return null;
  }
  const hash = await one(msg);
  if (!hash) return null;
  const id = (msg as { id?: unknown }).id ?? null;
  return { answer: JSON.stringify({ jsonrpc: "2.0", id, result: hash }), hash };
}

export async function rpcGate(target: string): Promise<RpcGate> {
  let closed = false;
  let ignoring: string | null = null;
  const ignored: string[] = [];
  const sockets = new Set<Socket>();
  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    if (closed) {
      req.socket.destroy();
      return;
    }
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    if (ignoring) {
      const c = await censoredAnswer(body, ignoring);
      if (c === "drop") {
        req.socket.destroy();
        return;
      }
      if (c) {
        ignored.push(c.hash);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(c.answer);
        return;
      }
    }
    try {
      const r = await fetch(target, {
        method: "POST", headers: { "content-type": "application/json" }, body,
      });
      if (closed) {
        req.socket.destroy();
        return;
      }
      res.writeHead(r.status, { "content-type": r.headers.get("content-type") ?? "application/json" });
      res.end(Buffer.from(await r.arrayBuffer()));
    } catch {
      req.socket.destroy();
    }
  };
  const server: Server = createServer((req, res) => void handle(req, res));
  server.on("connection", (s: Socket) => {
    if (closed) {
      s.destroy();
      return;
    }
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get closed() {
      return closed;
    },
    async down() {
      closed = true;
      for (const s of sockets) s.destroy();
    },
    async up() {
      closed = false;
    },
    ignoreSender(address: string | null) {
      if (address !== null && !/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("ignoreSender: not an address");
      ignoring = address;
    },
    get ignored() {
      return [...ignored];
    },
    close: () => new Promise<void>((ok) => {
      for (const s of sockets) s.destroy();
      server.close(() => ok());
    }),
  };
}
