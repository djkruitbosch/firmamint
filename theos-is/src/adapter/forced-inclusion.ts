// FM-35 (exit criterion E11, censorship resistance): send an L2 call as a **deposit tx through L1**
// (`OptimismPortal.depositTransaction`) and find where it landed on L2. SIMULATED / PROTOTYPE. **Local OP devnet
// only** (L1 3151908 / L2 2151908): every function checks the chain ids before it signs or sends anything, so this
// never touches OP Sepolia, Sepolia or a mainnet. Keys come in as arguments from env vars only; never printed.
//
// OP Stack facts used here (specs: protocol/deposits, protocol/derivation):
//   - The portal is the rollup config's `deposit_contract_address`; `depositTransaction(to, value, gasLimit,
//     isCreation, data)` emits `TransactionDeposited(from, to, version, opaqueData)`.
//   - An EOA caller is NOT aliased: on L2 the deposit's `from` (msg.sender) is the same address. A contract caller would
//     be aliased (+0x1111000000000000000000000000000000001111).
//   - The sequencer must include a deposit when its L2 chain adopts the deposit's L1 block as L1 origin, and it cannot
//     hold the L1 origin back more than `seq_window_size` L1 blocks: past that, derivation forces the deposit in anyway.
//     So the measured value is (L1 origin of the L2 block that carries it) - (L1 block of the deposit) ≤ window.

import { createPublicClient, createWalletClient, encodeFunctionData, getAddress, http, keccak256, parseEther, toBytes, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import type { JsonRpc } from "./l1-inclusion.js";

export const DEVNET_L1_CHAIN_ID = 3151908;
export const DEVNET_L2_CHAIN_ID_E11 = 2151908;

/** Devnet L1 ETH the deposit sender gets: enough for one deposit tx at devnet gas prices. */
export const DEVNET_L1_FUND_AMOUNT = parseEther("0.1");

const portalAbi = [{
  type: "function", name: "depositTransaction", stateMutability: "payable", outputs: [],
  inputs: [
    { name: "_to", type: "address" }, { name: "_value", type: "uint256" }, { name: "_gasLimit", type: "uint64" },
    { name: "_isCreation", type: "bool" }, { name: "_data", type: "bytes" },
  ],
}] as const;

/** keccak256("TransactionDeposited(address,address,uint256,bytes)"). */
export const TRANSACTION_DEPOSITED_TOPIC = keccak256(toBytes("TransactionDeposited(address,address,uint256,bytes)"));

/** The OP Stack deposit tx type on L2 (0x7e). */
export const DEPOSIT_TX_TYPE = "0x7e";

export interface DepositRollup {
  portal: string; // checksummed
  seqWindowSize: number;
  l1ChainId: number;
  l2ChainId: number;
}

const isAddr = (v: unknown): v is string => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v);
const toNum = (v: unknown, what: string): number => {
  const n = typeof v === "number" ? v : typeof v === "string" && /^0x[0-9a-fA-F]+$/.test(v) ? Number(BigInt(v)) : NaN;
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`forced-inclusion: ${what} is not a number`);
  return n;
};

/** The portal and the sequencing window from op-node's rollup config; refuses anything but the local devnet pair. */
export async function readDepositRollup(opNode: JsonRpc): Promise<DepositRollup> {
  const c = (await opNode("optimism_rollupConfig", [])) as Record<string, unknown> | null;
  if (!c || typeof c !== "object") throw new Error("forced-inclusion: no rollup config");
  const l1ChainId = toNum(c.l1_chain_id, "l1_chain_id");
  const l2ChainId = toNum(c.l2_chain_id, "l2_chain_id");
  requireDevnetPair(l1ChainId, l2ChainId);
  if (!isAddr(c.deposit_contract_address)) throw new Error("forced-inclusion: rollup config deposit_contract_address is not an address");
  return { portal: getAddress(c.deposit_contract_address), seqWindowSize: toNum(c.seq_window_size, "seq_window_size"), l1ChainId, l2ChainId };
}

/** Only the local OP devnet: E11 sends real txs on L1, so OP Sepolia (and everything else) is refused here. */
export function requireDevnetPair(l1ChainId: number, l2ChainId: number): void {
  if (l1ChainId !== DEVNET_L1_CHAIN_ID || l2ChainId !== DEVNET_L2_CHAIN_ID_E11) {
    throw new Error(`forced-inclusion: chain pair L1 ${l1ChainId} / L2 ${l2ChainId} is not the local OP devnet (L1 ${DEVNET_L1_CHAIN_ID} / L2 ${DEVNET_L2_CHAIN_ID_E11}); refused, nothing sent`);
  }
}

function checkKey(k: string, what: string): Hex {
  if (typeof k !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(k)) throw new Error(`forced-inclusion: ${what} is not 0x + 64 hex (value not shown)`);
  return k as Hex;
}

async function l1Clients(l1RpcUrl: string, key: Hex) {
  const pub = createPublicClient({ transport: http(l1RpcUrl, { retryCount: 2 }), pollingInterval: 500 });
  const id = await pub.getChainId();
  if (id !== DEVNET_L1_CHAIN_ID) {
    throw new Error(`forced-inclusion: L1 chain id ${id} is not the local OP devnet L1 (${DEVNET_L1_CHAIN_ID}); refused, nothing sent`);
  }
  const account = privateKeyToAccount(key);
  const chain = {
    id, name: "firmamint-op-devnet-l1", nativeCurrency: { name: "devnet ether", symbol: "dETH", decimals: 18 },
    rpcUrls: { default: { http: [l1RpcUrl] } },
  } as const;
  return { pub, account, wallet: createWalletClient({ account, chain, transport: http(l1RpcUrl) }) };
}

/** Send `address` devnet L1 ETH from a prefunded devnet L1 account (`funderKey`); L1 3151908 only. */
export async function fundOnDevnetL1(l1RpcUrl: string, funderKey: string, address: string, amount = DEVNET_L1_FUND_AMOUNT): Promise<string> {
  const { pub, wallet } = await l1Clients(l1RpcUrl, checkKey(funderKey, "L1 funder key"));
  const hash = await wallet.sendTransaction({ to: getAddress(address), value: amount });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success") throw new Error(`forced-inclusion: L1 funding tx ${hash} failed`);
  return hash;
}

export interface DepositReceipt {
  /** The L1 tx that called depositTransaction. */
  l1_tx: string;
  l1_block: number;
  l1_block_hash: string;
  /** `from` in TransactionDeposited: the sender on L2 (not aliased for an EOA). */
  l2_from: string;
  l2_to: string;
  gas_limit: number;
}

/**
 * Send `data` to `to` on L2 as a deposit through the devnet's OptimismPortal, from `senderKey`'s address (an EOA, so
 * msg.sender on L2 is that same address). Waits for the L1 receipt and checks the TransactionDeposited log.
 */
export async function sendDeposit(o: {
  l1RpcUrl: string; portal: string; senderKey: string; to: string; data: Hex; gasLimit: number;
}): Promise<DepositReceipt> {
  if (!isAddr(o.portal) || !isAddr(o.to)) throw new Error("forced-inclusion: portal / to: not an address");
  if (!Number.isSafeInteger(o.gasLimit) || o.gasLimit < 21_000 || o.gasLimit > 5_000_000) throw new Error("forced-inclusion: gasLimit out of range");
  const { pub, account, wallet } = await l1Clients(o.l1RpcUrl, checkKey(o.senderKey, "sender key"));
  const portal = getAddress(o.portal);
  const data = encodeFunctionData({ abi: portalAbi, functionName: "depositTransaction", args: [getAddress(o.to), 0n, BigInt(o.gasLimit), false, o.data] });
  const gas = await pub.estimateGas({ account, to: portal, data });
  const hash = await wallet.sendTransaction({ to: portal, data, gas: (gas * 3n) / 2n });
  const rc = await pub.waitForTransactionReceipt({ hash, timeout: 120_000 });
  if (rc.status !== "success") throw new Error(`forced-inclusion: deposit tx ${hash} reverted on L1`);
  const log = rc.logs.find((l) => l.address.toLowerCase() === portal.toLowerCase() && l.topics[0] === TRANSACTION_DEPOSITED_TOPIC);
  if (!log || log.topics.length < 3) throw new Error(`forced-inclusion: deposit tx ${hash} has no TransactionDeposited log`);
  const from = getAddress(`0x${log.topics[1]!.slice(26)}`);
  const to = getAddress(`0x${log.topics[2]!.slice(26)}`);
  return { l1_tx: hash, l1_block: Number(rc.blockNumber), l1_block_hash: rc.blockHash, l2_from: from, l2_to: to, gas_limit: o.gasLimit };
}

export interface L2Landing {
  l2_tx: string;
  l2_block: number;
  tx_type: string;
  from: string;
  to: string;
  status: "success" | "reverted";
}

/**
 * Read the L2 block at `block` (from the RPC, with full txs) and find the deposit tx (type 0x7e) from `from` to `to`
 * with calldata `data`; null if that block has none.
 */
export async function findDepositInBlock(l2: JsonRpc, block: number, m: { from: string; to: string; data: Hex }): Promise<L2Landing | null> {
  const b = (await l2("eth_getBlockByNumber", [`0x${block.toString(16)}`, true])) as { transactions?: Record<string, unknown>[] } | null;
  for (const t of b?.transactions ?? []) {
    if (t.type !== DEPOSIT_TX_TYPE) continue;
    if (String(t.from).toLowerCase() !== m.from.toLowerCase() || String(t.to).toLowerCase() !== m.to.toLowerCase()) continue;
    if (String(t.input).toLowerCase() !== m.data.toLowerCase()) continue;
    const rc = (await l2("eth_getTransactionReceipt", [t.hash])) as { status?: string } | null;
    return {
      l2_tx: String(t.hash), l2_block: block, tx_type: DEPOSIT_TX_TYPE, from: getAddress(String(t.from)), to: getAddress(String(t.to)),
      status: rc?.status === "0x1" ? "success" : "reverted",
    };
  }
  return null;
}

/** Has the L2 RPC seen this tx at all (mined or pending)? For the negative check: an ignored tx must not exist. */
export async function l2KnowsTx(l2: JsonRpc, hash: string): Promise<boolean> {
  const [tx, rc] = await Promise.all([l2("eth_getTransactionByHash", [hash]), l2("eth_getTransactionReceipt", [hash])]);
  return tx !== null || rc !== null;
}

/** The account's mined nonce on L2 ("latest"). */
export async function l2Nonce(l2: JsonRpc, address: string): Promise<number> {
  return toNum(await l2("eth_getTransactionCount", [getAddress(address), "latest"]), "nonce");
}
