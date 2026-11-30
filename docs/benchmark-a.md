# Benchmark A: workload and method (OP Stack)

_FM-36, 2026-11-28. Workstream A, step A0 (DJ, 27 Nov: "first A, then B"). Status: SIMULATED / PROTOTYPE, testnets and local only, no value. This
page is written **before any number exists**. It contains no results, and it must not be changed after a run to fit
one: a change of method is a reviewed PR that says which runs it makes incomparable._

OP Stack specs are cited at [`ethereum-optimism/specs@81d5093`][specs] (the pin of `docs/authority-map-op-stack.md`).
If a later spec changes a definition, this page is updated in a PR, not assumed.

## 0. Scope

| | In A (now) | Not in A |
|---|---|---|
| Chains | **OP Stack**: the local OP devnet (`devnet/`, L1 3151908, L2 2151908) in A1, OP Sepolia (11155420, L1 Sepolia) in A2; **local devnets only** (DJ 2026-11-28, Q-A1 yes, Q-A2 (a), `pm/orders/2026-11-29-QA1-QA2.md` on `ops`; FM-40): Arbitrum Nitro on a local testnode (L1 1337, L2 412346) in A3 (§8), Avalanche on a local network in A4 (FM-42) | Public testnets of other chains (Arbitrum Sepolia, Fuji) and every mainnet; other chains as a build or deploy target |
| Software | The FM-4 contracts (`InstanceRegistry`, `AuditAnchor`), a `bench/` runner (FM-37), no THEOS-IS logic | THEOS-IS simulation (that is workstream B) |
| Data | Synthetic only, from a fixed seed, every payload labelled `SIMULATED / PROTOTYPE`; on-chain only hashes | Real data of any kind; value; tokens |
| Output | Raw CSV per run, a summary, the authority map, fault results, limits | A ranking or a "winner" |

## 1. The synthetic workload

### 1.1 Operation classes

One **operation** is one signed L2 transaction. There are three classes, mixed in one seeded order (§1.3).

| Class | `op_class` | What the tx does | Why it is in |
|---|---|---|---|
| Commitment | `commitment` | `AuditAnchor.anchorBatch(instanceId, batchId, root, count)` for one batch of **K = 32** synthetic signed observations (§1.2), sent by the instance's anchor key; `batchId = keccak256(seed ‖ "batch" ‖ i)`. Only the Merkle root goes on-chain. | The Firmamint pattern: many off-chain records, one on-chain commitment |
| Transfer | `transfer` | A plain transfer of **1 wei** of testnet ETH from a bench key to the next bench key (round robin). | The chain's cheapest baseline; no contract |
| Contract call | `call` | `InstanceRegistry.setManifest(instanceId, manifestHash, version)` by the instance's owner, with a synthetic hash and a version unique per op (`keccak256(seed ‖ "version" ‖ i)`; the contract refuses a used version). | A state-writing call other than an anchor |

Setup (not measured, not in the CSV): the contracts allow one owner and one different anchor key per instance, so
there are **8 bench instances in a ring**: sender `j` (§1.5) registers instance `j` with
`InstanceRegistry.registerInstance(salt_j, anchorKey = sender (j+1) mod 8)`. Sender `j` is then the owner of instance
`j` (its `call` ops go there) and the anchor key of instance `(j−1) mod 8` (its `commitment` ops go there). On OP
Sepolia the bench keys are funded first (§1.5).

### 1.2 Synthetic signed observations (inside a commitment)

- An observation is the canonical JSON (`theos-is/src/canonical.ts`) of
  `{label: "SIMULATED / PROTOTYPE", sensor: "sim-sensor-<s>", seq, t, value}`, where `s` ∈ 0..7, `seq` counts per
  sensor, `t` is the run's start time plus `seq` seconds, and `value` is an integer 0..9999 from the seeded generator.
- Each is signed (secp256k1) by a **simulated sensor key** derived from the seed (`keccak256(seed ‖ "sensor" ‖ s)`).
  These keys never hold funds and never sign a transaction.
- Leaf = `sha256(0x00 ‖ canonical(observation) ‖ signature)`, the repo's prefixed leaf rule (`theos-is/src/merkle.ts`,
  `AuditAnchor.sol`), so a leaf can never be read as an inner node; root and proofs from `theos-is/src/merkle.ts`, so
  `AuditAnchor.verifyTrace` can check any leaf. (FM-37 fixed this line from the FM-36 draft's unprefixed keccak256;
  no run had used it.) Each observation is signed over `keccak256(canonical(observation))`.
- **1 % of observations are deliberately invalid** (bad signature: one byte of the signature flipped, chosen by the
  seed). The runner checks every signature before building a batch and drops invalid ones, so a batch holds K minus the
  dropped ones (`count` = what is in the root). The CSV records `obs_total` and `obs_dropped` per commitment, and the
  run fails if `obs_dropped` differs from the planned number.

### 1.3 Seed and order

- Seed: `FM_BENCH_SEED`, default `keccak256("firmamint-bench-a/v0")`. The seed is written in every CSV row and the
  summary. The same seed and the same profile give the same operations in the same order (byte-identical payloads and
  calldata, except nonces and fees, which depend on the chain).
- Order: for operation `i`, the class is picked by `keccak256(seed ‖ "class" ‖ i)` mod 3, giving about one third of
  each class. All random choices use `keccak256(seed ‖ <purpose> ‖ <index>)`; nothing uses `Math.random`.

### 1.4 Deliberately invalid operations (1 %)

1 % of operations (picked by `keccak256(seed ‖ "invalid" ‖ i)`, at least 1 per steady phase) are sent invalid on
purpose, alternating between two kinds, in addition to the valid counts of §1.6. A rejected op uses no nonce (the
sender's next op reuses it); a reverted op uses one. They are **not useful operations** (they don't count in throughput or cost per
1,000 useful operations), but their handling is a result:

| `intended` | How it is built | Expected outcome | Counts as handled correctly when |
|---|---|---|---|
| `invalid-reject` | A transfer with gas limit 20,000 (below the 21,000 intrinsic gas) | The RPC refuses it at submit | `status = rejected`, never seen in a block |
| `invalid-revert` | A commitment from sender `j` to instance `j`, where `j` is the owner, **not** the anchor key | Included, then reverts (`AuditAnchor`: `NotAnchorKey`) | `status = reverted` (receipt status 0); the anchor is not stored |

All other operations have `intended = valid`. A valid operation that ends `rejected` or `reverted` is an error and is
reported as one.

### 1.5 Senders, nonces and funding

- **S = 8 sender keys** per run; operation `i` is sent by sender `i mod 8`. Each key sends its own nonce sequence; it sends its next tx after the previous one was
  **accepted** (§2, C1), not after inclusion. The runner never reuses or skips a nonce.
- Local OP devnet: 8 of the devnet's prefunded dev accounts (public test words, devnet ETH only, as in
  `devnet/README.md`) that no other devnet step uses. Never used on a public network.
- OP Sepolia: 8 fresh throwaway keys, funded by the testnet deployer within DJ's caps (**≤ 0.002 per key, ≤ 0.01 per
  run**, D-20261125-26), the same way as `deploy/milestone-op-sepolia.sh`. With 8 keys, 8 × 0.002 > 0.01, so the
  **run cap is the one that limits** (≤ 0.00125 per key on average). Before any send, the runner computes the
  worst case `Σ gasLimit × maxFeePerGas + Σ L1 fee estimate (GasPriceOracle.getL1Fee)` for the whole profile and
  **refuses to start** if it exceeds the cap; it does not shrink the sample silently.
- Keys come from env vars only and are never printed (CLAUDE.md, Secrets).

### 1.6 Load profiles

The offered rate is open loop: operation `i` is due at `t_start + i / rate`; if a sender is still waiting for its
previous accept, the op waits for it and its lateness is recorded (`t_submit − t_due`, column `submit_lag_ms`). A
**warm-up** of 20 operations starts each run and is written to the CSV with `phase = warmup`, but is excluded from every
summary.

| Profile | Network | Steady phases (`phase`, offered rate, valid ops per class) | Total valid ops |
|---|---|---|---|
| `devnet` (A1) | local OP devnet L2 2151908 | `steady-1` 1 op/s, 60 per class; `steady-5` 5 op/s, 200 per class; `steady-20` 20 op/s, 200 per class | 1,380 |
| `devnet` faults (A1) | same | `fault-F1`, `fault-F2`, `fault-F3` (§6), 2 op/s, 30 s before, 60 s outage, then until recovered or 180 s | 3 × ≤ 540 |
| `op-sepolia` (A2) | OP Sepolia 11155420 | `steady-1` only: 1 op/s, 100 per class. No higher rate, no faults: it is a shared public network. | 300 |

"Sustained throughput" is the rate the chain kept up with over a steady phase (§3.3), not a peak. FM-37 may lower a
sample size only with a note in the ticket and the reviewer's yes, and the summary then shows the real n.

## 2. The clocks

Every operation gets up to four timestamps, each measured from **`t_submit`** (runner monotonic clock, read just before
the `eth_sendRawTransaction` call). They are separate columns and are **never added up, averaged together or merged
into one "finality" number**.

| Clock | Column | Definition (OP Stack) | How the runner observes it | Spec |
|---|---|---|---|---|
| **C1 accepted** | `accepted_ms` | The RPC returned the tx hash for `eth_sendRawTransaction`: the tx entered the sequencer's transaction pool (through the RPC we use). It is a promise, not a block. | The response time of the send call. Includes the network round trip to the RPC provider (local on the devnet, the provider on OP Sepolia; `rpc_label` says which). | The sequencer "receives L2 transactions from L2 users" ([glossary: Sequencer][g-sequencer]); propagation uses the standard execution-layer tx pool ([overview: Transaction/Block Propagation][ov-propagation]) |
| **C2 included** | `included_ms` | The tx is in an **unsafe L2 block**: sequenced by the sequencer, not yet derivable from L1. Can still be reorged if the batch never reaches L1 in time. | Poll `eth_getBlockByNumber("latest", false)` every **250 ms**; the first poll whose block (or a block between the last seen and it) lists the tx hash sets the clock. Resolution: 250 ms plus one RPC round trip. | [glossary: Unsafe L2 Block][g-unsafe-block], [Unsafe L2 Head][g-unsafe-head] |
| **C3 safe (L1-published)** | `safe_ms` | The tx's L2 block is a **safe L2 block**: it can be derived entirely from L1, i.e. the batcher posted its batch to L1 and our node derived it. "Safe" is in our node's view of L1 (an L1 reorg can still undo it). | Poll `eth_getBlockByNumber("safe", false)` every **1 s**; first poll with `number ≥ l2_block`. | [glossary: Safe L2 Block][g-safe-block], [Safe L2 Head][g-safe-head]; batches reach L1 through the batcher ([derivation: Sequencing & Batch Submission Overview][d-batch-overview], [glossary: Batcher][g-batcher]) |
| **C4 finalized** | `finalized_ms` | The tx's L2 block is at or below the **finalized L2 head**: derivable from finalized L1 blocks (L1 blocks finalized by the beacon chain's Casper FFG checkpoints, normally about two epochs (64 slots) behind the L1 head). The strongest ordering guarantee the chain gives about this tx. | Poll `eth_getBlockByNumber("finalized", false)` every **2 s**; first poll with `number ≥ l2_block`. | [glossary: Finalized L2 Head][g-finalized-head] |

Named, **not waited for**, and never reported as a latency: the **withdrawal window**. A message from L2 to L1 only
completes after a withdrawal is proven against a dispute game and the [Proof Maturity Delay][p-maturity] and the
[Dispute Game Finality Delay][asr-finality] have passed ([glossary: Finalization Period][g-finalization]). Firmamint
records don't need a withdrawal, so A does not run one. The summary prints the configured values as parameters, read
from L1 (`OptimismPortal.proofMaturityDelaySeconds()`, `AnchorStateRegistry.disputeGameFinalityDelaySeconds()`, or the
deployed version's equivalent getters, named in the summary) where
the runner knows the addresses (OP Sepolia: the superchain registry; devnet: op-deployer's output), otherwise `not read`.

Rules for the clocks:

1. **Timeouts** (per clock, from `t_submit`): C1 30 s, C2 120 s, C3 30 min, C4 60 min. An op that hits a timeout gets
   an empty value for that clock and the later ones, `status = timeout`, and `timeout_clock` names the clock. It is
   counted, never dropped.
2. A clock that doesn't apply stays empty (a `rejected` op has no C2-C4).
3. Block-side data are recorded raw beside the clocks (`l2_block`, `l2_block_time`, the L2 block timestamp in seconds),
   but no latency is computed from block timestamps: they have 1 s resolution and are set by the sequencer.
4. **Reorgs:** if a later poll shows the tx in a different block, or gone, the runner records `reorged = true` and the
   final block; the clock keeps the first observation. Any reorg is listed in the summary.
5. The runner's own load is checked: if `submit_lag_ms` p95 of a phase exceeds 1,000 ms, the phase is marked
   `runner-limited` in the summary (the runner, not the chain, set the pace).

## 3. Sample sizes, percentiles and the CSV

### 3.1 Percentiles

- Per cell = (profile, phase, `op_class`, clock): `n` (valid ops with a value for that clock), `n_timeout`, p50, p95,
  p99 and max, in **milliseconds**.
- Method: **nearest rank** on the sorted values (`p_k` = value at rank `ceil(k/100 × n)`). No interpolation, no
  outlier removal.
- **p95 only when n ≥ 20, p99 only when n ≥ 100**; otherwise the cell says `n too small`. With n = 100 the p99 is the
  second-largest value: the summary says so next to every p99 with n < 1,000.
- If `n_timeout > 0`, every percentile at or above the share of finished ops is printed as `> <timeout>` (for example,
  with 2 timeouts in 100, p99 is `> 120 s`), never computed from the finished ones only.
- Per phase also: `all` over the three classes (the workload mix), as its own row, never a weighted blend of clocks.

### 3.2 The raw CSV (`bench-a/raw.csv`, one row per operation)

| Column | Type / unit | Content |
|---|---|---|
| `run_id` | text | `<profile>-<UTC yyyymmddThhmmss>` |
| `commit` | hex | git commit of the runner |
| `profile` | text | `devnet` or `op-sepolia` |
| `chain_id` | int | 2151908 or 11155420 (checked against the RPC; anything else refuses to start) |
| `rpc_label` | text | `devnet-local` or `op-sepolia-provider` / `op-sepolia-public`. **Never the RPC URL** (a provider URL can hold a key). |
| `seed` | hex | the seed |
| `phase` | text | `warmup`, `steady-1`, `steady-5`, `steady-20`, `fault-F1`, `fault-F2`, `fault-F3` |
| `op_index` | int | 0-based, per run |
| `op_class` | text | `commitment`, `transfer`, `call` |
| `intended` | text | `valid`, `invalid-reject`, `invalid-revert` |
| `sender_index` | int | 0..7 |
| `sender` | address | the bench key's address (testnet only) |
| `nonce` | int | |
| `tx_hash` | hex | empty if the send failed before a hash existed |
| `tx_bytes` | int | length of the signed raw tx |
| `t_due_unix_ms` | int | when the op was due (§1.6) |
| `t_submit_unix_ms` | int | wall clock at `t_submit` (for lining up with fault marks; latencies use the monotonic clock) |
| `submit_lag_ms` | int | `t_submit − t_due` |
| `accepted_ms` | int | C1 |
| `included_ms` | int | C2 |
| `safe_ms` | int | C3 |
| `finalized_ms` | int | C4 |
| `l2_block` | int | block that holds the tx |
| `l2_block_time` | int | that block's timestamp (s) |
| `status` | text | `success`, `reverted`, `rejected`, `timeout`, `error` |
| `timeout_clock` | text | `C1`..`C4` or empty |
| `error_class` | text | short class (`rpc-refused`, `rpc-unreachable`, `nonce`, `revert`, ...), never a raw RPC body |
| `reorged` | bool | §2 rule 4 |
| `gas_used` | int | receipt |
| `effective_gas_price_wei` | int | receipt |
| `l2_fee_wei` | int | `gas_used × effective_gas_price` |
| `l1_fee_wei` | int | receipt `l1Fee` (the L1 data cost the chain charges the sender) |
| `operator_fee_wei` | int | Isthmus operator fee, computed with the spec's formula from `gas_used` and the receipt's operator fee scalar and constant; `0` if the receipt has no such fields |
| `total_fee_wei` | int | `l2_fee_wei + l1_fee_wei + operator_fee_wei` |
| `obs_total` | int | commitments only: K |
| `obs_dropped` | int | commitments only: invalid observations dropped (§1.2) |
| `rpc_calls` | int | JSON-RPC requests the runner made for this op (send, receipt, its share of block polls) |
| `seen_unix_ms` | int | FM-37 addition: wall clock when the runner first saw the tx in an L2 block, **also after a clock timeout** (an op that timed out at C1 during F2 can still land later). Used only by the fault tables (§6.3 `lost`, `t_recover_included`); never a latency. |

Fee fields follow the OP fee model ([exec-engine: Fees][ee-fees], [L1-Cost fees][ee-l1cost],
[Isthmus: Operator Fee][isthmus-opfee]). Fees are in wei of **testnet ETH**: no value.

### 3.3 The summary (`bench-a/summary.md` and `bench-a/summary.json`)

1. Header: profile, chain id, `rpc_label`, commit, seed, start/end (UTC), runner hardware (vCPU, RAM from `/proc`),
   software versions (Node, viem; on the devnet the image tags from `devnet/network_params.yaml`), the label
   `SIMULATED / PROTOTYPE`, and the parameters read (§2: withdrawal-window values; L2 block time; sequencing window if read).
2. Per phase and class: the §3.1 table for C1, C2, C3, C4 side by side, each with its own n.
3. Per steady phase: offered rate; **sustained rate** = valid ops that reached C2 in the phase ÷ (time of the last C2 −
   time of the first submit); **backlog** = submitted but not yet C2 at the phase end. A phase is `kept up` when the
   sustained rate ≥ 95 % of the offered rate and the backlog does not grow over the phase's second half; otherwise
   `saturated` (the rate where that first happens is the result, not a failure).
4. Invalid operations: planned vs observed per kind (§1.4); every mismatch listed.
5. Fees: per class, p50 and mean `total_fee_wei`, and its split (L2 execution / L1 data / operator); cost per 1,000
   useful operations in testnet wei (§4).
6. Faults (§6): one table per fault.
7. Limits (§7) that apply to this run, printed every time.

## 4. Cost model

All amounts are kept in their own unit (wei of the chain's gas token, or a currency where an assumption sets one); A
makes **no price feed calls** and uses **no market data**. Every input is marked `MEASURED` (from the CSV of a named run)
or `ASSUMPTION` (written here or in the A5 memo, with who set it).

### 4.1 Lines

| Line | Who pays on a rented chain (OP Sepolia-like, someone else operates it) | Who pays on an own chain (our devnet-like rollup) | Input |
|---|---|---|---|
| L2 execution fee | The sender (us) | The sender; it goes to our fee vaults | `MEASURED`: `l2_fee_wei` |
| L1 data fee | The sender, inside the tx fee | The sender pays `l1_fee_wei`; **the operator (us)** pays the batcher's real L1 gas and blob fees | `MEASURED`: `l1_fee_wei`; own chain also the batcher's L1 txs in the run window (gas × price + blob gas × blob price), devnet prices marked "structure only, not a price" |
| Operator fee | The sender (if the chain sets one) | Us, set by us | `MEASURED`: `operator_fee_wei` |
| Sequencer, op-node, batcher, proposer, challenger hosting | Not us | Us | `ASSUMPTION` per month; the devnet's container CPU/RAM snapshot is a `MEASURED` lower bound, not a production size |
| L1 RPC and beacon access (for derivation and proofs) | Not us | Us | `ASSUMPTION` (provider plan) |
| L2 RPC | Us (provider plan) | Us (own nodes) | `ASSUMPTION`; `MEASURED`: `rpc_calls` per operation |
| Monitoring and on-call | Small | Us | `ASSUMPTION` (hours per month) |
| One-off engineering | Kept apart, never spread into cost per operation | Kept apart | `ASSUMPTION` |

### 4.2 Usage levels (`ASSUMPTION`, to be confirmed or changed by DJ in A5)

| Level | Useful operations per month | Picture |
|---|---|---|
| light | 10,000 | One Settlemint, a few sensors, daily commitments |
| medium | 1,000,000 | About 100 instances |
| high | 100,000,000 | About 10,000 instances, or sensor-level commitments |

Monthly cost = Σ fixed lines + useful operations × variable cost per operation (per class and for the workload mix).
**Cost per 1,000 useful operations** = monthly cost ÷ (useful operations ÷ 1,000), per level, with every input's mark
shown. A single `MEASURED` fee number never stands alone without the assumptions it is combined with.

## 5. Authority map template

One table per setup. The OP Stack rows are pre-filled from the specs in `docs/authority-map-op-stack.md` (FM-2); A2
replaces "from the specs" with **read on-chain** for OP Sepolia (the address, whether it is an EOA, a multisig or a
contract, and any delay), with the block it was read at. On the devnet we hold every role (so it proves our code, not
decentralisation).

| Power | Held by (role) | Address and kind (EOA / multisig n-of-m / contract) | Delay or limit | Can Firmamint records be affected? | Evidence (spec link + on-chain read: block, tx) |
|---|---|---|---|---|---|
| Halt the chain (stop sequencing) | | | | | |
| Censor a sender | | | | | |
| Forced inclusion path (and its maximum delay) | | | | | |
| Upgrade the L1 contracts (rules of the chain) | | | | | |
| Upgrade the L2 predeploys | | | | | |
| Change fees and gas limit | | | | | |
| Change the batcher / sequencer key | | | | | |
| Pause withdrawals | | | | | |
| Invalidate state (blacklist / retire games, change respected game type) | | | | | |
| Reorder or delay txs (MEV, ordering policy) | | | | | |
| Exit: what a Firmamint instance needs to leave this chain (export, E1 and E5) | | | | | |
| If Firmamint Labs disappears | | | | | |
| If the chain operator disappears | | | | | |

For OP Stack, forced inclusion is a deposit through `OptimismPortal` on L1, included within the
[sequencing window][g-seq-window] ([deposits: User-Deposited Transactions][dep-user]); measured on our devnet by FM-35 (E11).

## 6. Faults (W6) and what counts as recovery

### 6.1 The list, for the OP Stack

| Id | Fault (brief W6) | Applies to the OP Stack? | How it is injected (devnet) | In A1? |
|---|---|---|---|---|
| F1 | Sequencer down | Yes: the single sequencer stops | Stop the sequencer's **op-node** service (node0) in the kurtosis enclave for 60 s, then start it again | **Yes** |
| F2 | RPC down | Yes | The runner's RPC goes through the `theos-is` RPC gate (`src/adapter/rpc-gate.ts`), closed for 60 s, then opened | **Yes** |
| F3 | Parent / DA publication down (batcher stopped) | Yes: blocks continue, the safe head stalls | Stop the **op-batcher** service for 60 s, then start it again | **Yes** |
| F4 | Parent chain (L1) down | Yes, but it stops derivation for the whole enclave | Not in A1: stopping the devnet L1 also stops the beacon and derivation the other steps need; named as a gap | No |
| F5 | One validator down | **No**: the OP Stack has one sequencer, no validator set (no op-conductor in our devnet). Documented difference, no test. | none | No |
| F6 | Revoked credential | Yes, at our contract level | Already tested as E7 (revoked anchor key reverts; milestone, FM-4) | No (E7) |
| F7 | Replayed request | Yes | Not in A1; the nonce rule is the expected answer | No |
| F8 | Interrupted submission | Yes | Not in A1; E3 covers queue-and-replay at the instance level | No |
| F9 | Partial restore | Yes, at the instance level | Already tested as E1 (export and restore, FM-21) | No (E1) |

Service names are taken from `kurtosis enclave inspect` at run time, never guessed. Whether F4, F7 or F8 are added
later is the reviewer's or DJ's call; this page does not ask for it.

### 6.2 How a fault run works

1. The fault phase runs at 2 op/s (seeded mix, as §1). 30 s of normal load, then the fault for **60 s**, then normal
   again until recovered or 180 s after the fault's end.
2. Whoever injects the fault (the CI script for F1 and F3, the runner itself for F2) appends one line per fault to
   `bench-a/faults.jsonl`: `{"fault": "F1", "how": "<service or gate>", "start_unix_ms": ..., "end_unix_ms": ...}`.
   The runner lines its rows up with these marks by `t_submit_unix_ms`. A fault without both marks fails the step.
3. The outage stays far below the sequencing window, so no batch expires. What happens past the window (unsafe blocks
   replaced by deposit-only blocks) is named as a limit, not tested.

### 6.3 What is recorded

Per fault, a table "during the outage" with one row per clock: `works` (ops still reach it), `stops` (none reach it),
or `queues` (ops wait and reach it after the end), plus what the RPC answered (`accepted`, `refused`, `unreachable`).

Then **recovery**, measured from `end_unix_ms`:

| Measure | Definition |
|---|---|
| `t_first_block` | First new L2 block after the end (F1; for F2/F3: n/a, blocks didn't stop) |
| `t_recover_included` | All ops submitted during the outage (or queued by the runner during it) reached C2 |
| `t_recover_safe` | The safe head passed the highest block holding such an op (F3's main number) |
| `lost` | Ops submitted during the outage that never reached C2 within 180 s |
| `duplicated` | Ops included more than once (must be 0) |
| `order_ok` | Per sender, inclusion order = nonce order |

**Recovered** = `lost = 0`, `duplicated = 0`, `order_ok`, and `t_recover_included` (F1, F2) or `t_recover_safe` (F3)
within 180 s. Not recovered is a result, reported as such, not a failure of the CI step; the step fails only if the
fault was not actually injected (no marks, or the chain kept producing C2 (F1), the RPC kept answering (F2), or the
safe head kept moving (F3) during the outage).

### 6.4 The A1 CI step (FM-37)

As built (FM-37): `devnet/bench-a.sh` (keys: devnet dev accounts 5-12) runs `npm run bench-a` in `theos-is/`
(`src/bench-run.ts`; workload and statistics in `src/bench/`, the one OP clock module `src/adapter/op-clocks.ts`);
F1/F3 are injected by `devnet/bench-fault.sh` (`kurtosis service stop/start`), F2 by the runner's RPC gate. All runner
RPC traffic goes through that gate in every phase (so F2 can cut it); this local hop is inside C1-C4 and is printed as a
limit. Before the fault phases the runner waits until every earlier op reached C4 or a timeout, so no outage touches
the steady phases' C3/C4. A C1 resend of the same signed tx while the RPC is unreachable is idempotent; the clock
keeps the first `t_submit`. The `op-sepolia` profile was refused in A1; A2 (FM-38, §6.5) added its cap check with the L1 fee estimate.
The job's `timeout-minutes` grows from 50 to 120 (the step itself: 90, the runner 87 min), because C4 on the devnet
needs the L1 to finalize (about 13 min) before each fault phase and at the end.
**Settle caps and stop rules** (`theos-is/src/bench/settle.ts`): the wait before a fault phase is capped at 15 min and
the wait at the end at 20 min. At a cap the runner logs how many ops are still open, flags them and goes on; they stay
tracked (a late C3/C4 is still recorded) and the summary lists them ("ops left open by a settle cap"). An op still short
of C4 at the end keeps its empty clocks (never a made-up timeout): `pending` becomes `error`, and those ops get
`error_class = open-at-end`, counted in the summary and in the result line, not a step failure. A C1/C2 timeout stays
watched for its tx for 300 s (or until seen), re-checked on every poll, then it is done. Time budget, measured on the
first CI run (2026-11-28): set-up and steady phases about 6 min, each settle wait about 9-12 min, each fault phase about
5 min, so about 70 min in all; the worst case with every cap hit is about 85 min.
The A1 step and its artifact upload run **only when the bench changes** (CI minutes): a `Bench files changed?` step
diffs the PR's merge commit against its base (`HEAD^1`) and runs A1 only if one of `devnet/bench-*.sh`,
`theos-is/src/bench/**`, `theos-is/src/bench-run.ts`, `theos-is/src/adapter/op-clocks.ts`,
`theos-is/src/adapter/rpc-gate.ts` or `.github/workflows/devnet.yml` changed; other devnet runs skip it and stay at
their usual few minutes. A regular baseline run (for example a schedule) is DJ's call, not FM-37.

On the existing `devnet` job, after E11: one step that runs the `devnet` profile (§1.6), then F1, F2, F3, with only
`FM_RPC` (L2), `FM_L1_RPC` and the bench keys in env vars (no chain-specific code outside one OP clock module). It
uploads `bench-a/raw.csv`, `bench-a/faults.jsonl`, `bench-a/summary.md` and `summary.json` as the artifact
`bench-a-devnet`, and appends `summary.md` to the job summary. At most 2 workers. Time budget for the step about
30 min; if the job's `timeout-minutes` must grow, FM-37 says so in its PR.

### 6.5 A2 as run (FM-38): OP Sepolia baseline

**How it runs.** `deploy/bench-a-op-sepolia.sh` in the job `bench-a` of `.github/workflows/milestone-op-sepolia.yml`
(environment `testnet`), started only by a merge into `dev` that changes `deploy/bench-a-op-sepolia.run` (a job
`changes` gates it, so a bench request does not also run the milestone, and the other way round). Never dispatched
by hand. The same command as A1 (`npm run bench-a`), profile `op-sepolia` (§1.6): warm-up 20, then `steady-1` at
1 op/s with 100 valid ops per class; no higher rate and no faults on a shared public network.

- **Chain ids first:** the script checks L2 11155420 and L1 11155111 with `cast chain-id`, and the runner checks both
  again before any key is used or funded (`bench-run.ts`; L1 `eth_chainId` with a 15 s timeout).
- **Keys and funding (§1.5):** 8 fresh keys made in memory by the runner (`FM_BENCH_KEYS` is not used). Before any
  funding the runner computes, per key, `Σ gasLimit × fee ceiling + Σ 3 × GasPriceOracle.getL1Fee(sample signed tx of
  that class)` plus the ring registration, and refuses if it is above the 0.001 OP Sepolia ETH a key gets. The fee
  ceiling is 2 × the `maxFeePerGas` at the start; no bench tx is ever signed above it (a tx priced out waits and is
  counted as a C2 timeout, never repriced). Funding goes through the capped funder (`src/adapter/op-sepolia.ts`:
  ≤ 0.002 per key, ≤ 0.01 per run, checked before signing): 8 × 0.001 = 0.008. The log, the job summary and
  `fundings.json` print the totals and the funding tx links.
- **Waits are capped:** C1 30 s, C2 120 s, C3 30 min, C4 60 min per op (§2), and the final settle wait at 45 min for
  this profile (C4 on OP Sepolia needs Sepolia finality, about 13 min, plus the batcher's posting interval). A capped op
  is `timeout` (or `open-at-end`, §6.4), never left open. Step cap 70 min, job 80 min.
- **Parameters:** the withdrawal-window values are read on Sepolia from the pinned SystemConfig
  (`0x034edD2A225f7f429A63E0f1D2084B9E0A93b538`, superchain registry) → `optimismPortal()` →
  `proofMaturityDelaySeconds()` and `disputeGameFinalityDelaySeconds()` (portal or its AnchorStateRegistry), with the
  L1 block; a getter that does not answer is printed as `not read`. The sequencing window (3600 L1 blocks) is a rollup
  config value, printed as "pinned registry value, not read on-chain".
- **Output:** artifact `bench-a-op-sepolia` (`raw.csv`, `summary.md`, `summary.json`, `fundings.json`) and the summary
  in the job summary. `rpc_label` is `op-sepolia-provider` (DJ's endpoint, D-20261127-35) or `op-sepolia-public` (the
  fallback); no RPC URL, key or raw RPC error is written.

**What a public testnet can't show.** F1 (sequencer down) and F3 (batcher down): not reproducible, we don't operate
them. F2 (RPC down) is not in the FM-36 profile. No load test, so no sustained throughput above 1 op/s. Fees are OP
Sepolia's at the time of the run, not OP Mainnet's or ours. n ≤ 100 per class: p99 is close to the max (§3.1).

**Result** (filled in from the run after the merge; one run, so no comparison and no winner, §7):

| | |
|---|---|
| Run | [46218658281](https://github.com/djkruitbosch/firmamint-auto/actions/runs/46218658281), job `bench-a` 141208355947, `op-sepolia-20261129T030449`, commit `7e4257e`, 2026-11-29 03:04:49–03:26:46 UTC, rpc `op-sepolia-provider` |
| n (valid measured) | 300 (`steady-1`, 100 per class: commitment, transfer, call), all 300 reached C4; 1 planned invalid op reverted as intended; warm-up 20 (1 rejected, `intrinsic-gas`, not measured) |
| C1 accepted p50 / p95 / p99 | 195 / 217 / 366 ms |
| C2 included p50 / p95 / p99 | 1,508 / 1,581 / 1,591 ms |
| C3 safe p50 / p95 / p99 | 105,609 / 238,586 / 250,587 ms (≈ 1.8 / 4.0 / 4.2 min) |
| C4 finalized p50 / p95 / p99 | 1,052,496 / 1,188,496 / 1,200,497 ms (≈ 17.5 / 19.8 / 20.0 min) |
| Throughput | offered 1 op/s, sustained 1 op/s to C2, backlog 2 / 2: kept up |
| Fees (testnet wei, mean per useful op) | 1,458,400,382,674 total, of which L1 data 1,383,439,073,697 (≈ 95 %), L2 exec 74,961,308,976, operator 0; structure, not a price |
| Parameters read | `proofMaturityDelaySeconds` 604800 s, `disputeGameFinalityDelaySeconds` 302400 s (OptimismPortal `0x16Fc…48BC`, Sepolia block 12234147, named, never waited for); sequencing window 3600 L1 blocks (pinned) |
| Funding | 8 × 0.001 = 0.008 OP Sepolia ETH (`fundings.json`, chain 11155420); worst case per key 0.000115 |

Per class and the raw rows: the artifact `bench-a-op-sepolia` (`summary.md`, `raw.csv`). Filled in by the Mac lead
from the artifact (the cloud sandbox can't download it). Notes from the run: (1) no C4 `timeout` and no
`open-at-end` rows: every op finalized within the 60 min cap; (2) the artifact's `summary.md` still has the A1
heading and the devnet "Limits" text (devnet block times, "the devnet is ours"), which don't describe this run. The
limits that apply are the ones in "What a public testnet can't show" above. Fixing the runner's text is a follow-up
for the dev, not a reason to change these numbers.

## 7. Fairness rules and stated limits

1. **Security-equivalent setups only** are put side by side: an OP rollup with Ethereum DA (our devnet, OP Sepolia).
   Other setups are run only in their security-equivalent form: Arbitrum as a **Rollup with Ethereum DA, not
   AnyTrust** (A3, §8); Avalanche as an L1 with its own validator set (A4, FM-42), which has no parent-chain DA at all
   and is never presented as equivalent to a rollup. No numbers are compared across chains before A5's memo.
2. **No numeric winner.** No ranking, score or "X times faster" in any summary or memo until the raw results reproduce
   (at least two runs of the same profile and commit, and the reviewer has rerun the summary from the raw CSV).
3. **Same method everywhere:** same seed, workload, sample sizes, clocks, percentile method and timeouts; a profile may
   only lower the rate (OP Sepolia: shared network), and that is printed.
4. **Clocks are reported per chain's own definition** (§2), never mapped onto one blended "finality".
5. **Full disclosure per run:** config, image tags, chain ids, commit, hardware, seed, raw CSV. Never an RPC URL with a key.
6. Limits printed with every result:
   - The devnet is ours: one sequencer, one batcher, block times we chose (L2 2 s, L1 6 s with the mainnet preset), a
     CI runner as hardware, all roles held by us. It proves code and mechanism, **not** decentralisation or
     production performance.
   - OP Sepolia is a shared public testnet: its load, fees and operator settings are not OP Mainnet's and not ours;
     the RPC provider's latency is inside C1-C4.
   - Fees are testnet fees in testnet ETH: they show the fee structure, not a price.
   - L1 "finalized" on a devnet is the devnet beacon chain's finality; on Sepolia, Sepolia's. Neither is a production
     guarantee, and the withdrawal window (§2) is named, never measured.
   - Polling sets the clock resolution (C2 250 ms, C3 1 s, C4 2 s, plus an RPC round trip).
   - n ≤ 300 per cell on OP Sepolia: p99 there is close to the max (§3.1).
   - Faults F4, F7, F8 are not run; F5 does not apply (§6.1).

## 8. Arbitrum Nitro on a local testnode (A3, FM-41)

_Spec first (FM-41), written before any Arbitrum number exists, under the same rules as the page header. Local devnet
only, benchmarking only (CLAUDE.md, the workstream A exception; DJ 2026-11-28 via Noor, `pm/orders/2026-11-29-QA1-QA2.md`
on `ops`). Never Arbitrum Sepolia, Arbitrum One or Nova, no public Arbitrum RPC, no funded key, faucet or account.
SIMULATED / PROTOTYPE._

Sources are pinned, like the OP specs above: the testnode [`OffchainLabs/nitro-testnode@3e2bbc2`][nt] (2026-11-18,
its defaults: node image `offchainlabs/nitro-node:v3.12.2-5f02f3f`, contracts `v3.2.0`), the contracts
[`OffchainLabs/nitro-contracts@v3.2.0`][nc] (`2695e7b`) and the docs [`OffchainLabs/arbitrum-docs@70c6d8a`][ad]
(2026-11-25). The CI script records the image tags it actually ran; a different tag is a reviewed PR.

### 8.1 The setup (fairness rule: Rollup with Ethereum DA)

| Item | A3 setting | Why |
|---|---|---|
| Testnode | `test-node.bash --init --pos --no-simple` at the pinned commit; **no** `--l2-anytrust`, no `--l2-referenceda`, no L3, no timeboost, no tokenbridge | Rollup mode: batch data on L1, like our OP devnet. `--no-simple` runs a separate sequencer, batch poster (`poster`) and validator (the service `staker-unsafe`: without `--validate`, which validates every block in WASM, the pinned script names its staker that way), so F3 can stop the batch poster alone. `--pos` runs a Prysm beacon chain beside geth, so the L1 has a real `finalized` head (C4). |
| Chain ids | L1 1337, L2 412346 (FM-40, `BENCHMARK_LOCAL_CHAIN_IDS`) | The runner reads `eth_chainId` on both RPCs before the first op and stops if either differs (1337 is a generic local id: FM-40 review note N2). |
| RPC | The sequencer's RPC on `127.0.0.1`, through the `theos-is` RPC gate as in A1 | No other host. |
| Keys | The testnode's own prefunded dev accounts only, read by the CI script into env vars, never printed | Same rule as A1 (§1.5): one sender per worker, at most 2 workers. |
| Contracts | The FM-4 contracts, deployed by the runner on the L2 as in A1 | Same workload (§1). |
| L1 block time | What the pinned testnode's Prysm config sets (read and printed; not tuned) | Our OP devnet's L1 has 6 s slots; if the two differ, the summary prints both as a limit. |

The setup is ours, like the OP devnet: one sequencer, one batch poster, one validator, every role held by us. It
proves code and mechanism, not decentralisation or production performance (§7.6).

### 8.2 The clocks (Arbitrum's own definitions)

Same rules as §2: measured from `t_submit`, separate columns, never added up or blended into one "finality". Same
timeouts (C1 30 s, C2 120 s, C3 30 min, C4 60 min) and the same CSV columns; `l2_block` is the Arbitrum L2 block.
Three columns are added for Arbitrum only: `batch` (the batch sequence number), `l1_batch_block` (the L1 block holding
the batch) and `l1_batch_tx` (its tx hash).

| Clock | Column | Definition (Arbitrum Nitro) | How the runner observes it | Source |
|---|---|---|---|---|
| **C1 accepted** | `accepted_ms` | The sequencer's RPC returned the tx hash for `eth_sendRawTransaction`. | Response time of the send call, as A1. | [sequencer: receipt and admission][ad-seq-receipt] |
| **C2 included (soft confirmation)** | `included_ms` | The tx is in an L2 block the sequencer produced: the "soft-confirmation receipt". Provisional: it relies on the sequencer and is only fixed once its batch reaches L1. | Poll `eth_getBlockByNumber("latest", false)` every 250 ms, as A1. The sequencer feed is **not** used (one observation path for every chain). | [finality: soft finality][ad-fin-soft], [authority and finality][ad-fin-auth]; [sequencer: block creation loop][ad-seq-block] |
| **C3 batch posted on L1** | `safe_ms` | The batch holding the tx's L2 block is in an L1 block: the batch poster's `SequencerInbox` call has a receipt and emitted `SequencerBatchDelivered` for that batch. In L1's view at that moment (an L1 reorg can still undo it). | Every 1 s: `NodeInterface.findBatchContainingBlock(l2_block)` (precompile `0x…00C8`) on the L2 RPC; once it answers, read the `SequencerBatchDelivered(batchSequenceNumber = batch)` log on L1 for the batch's L1 block and tx. The clock is the first poll that sees that L1 log. Cross-check (recorded, not used for the clock): `NodeInterface.getL1Confirmations(blockHash) > 0`. | [finality: hard finality][ad-fin-hard]; [`ISequencerInbox.SequencerBatchDelivered`][nc-seqinbox-event]; NodeInterface [precompile table][ad-nodeinterface] |
| **C4 L1 finalized for that batch** | `finalized_ms` | The L1 block holding the batch is at or below the L1 `finalized` head (Prysm's Casper FFG finality on our local L1). After this only an L1 finality failure can undo the tx. This is **not** full settlement (below). | Every 2 s: `eth_getBlockByNumber("finalized", false)` on the L1 RPC; first poll with `number ≥ l1_batch_block`. If the batch is replaced or the log disappears (L1 reorg), `reorged = true` and the clock keeps the first observation (§2.4). | [finality: finality at a glance][ad-fin-glance], [hard finality][ad-fin-hard] |

The column names `safe_ms` / `finalized_ms` are kept so one CSV schema serves every chain; the summary prints the
Arbitrum labels ("C3 batch posted on L1", "C4 L1 finalized for that batch"), never "safe" for Arbitrum.

Named, **not waited for**, and never reported as a latency: **full settlement**, the assertion that covers the batch
being confirmed by the Rollup protocol (BoLD) after its challenge period; only then can an L2→L1 message execute
([finality: hard finality][ad-fin-hard], [finality at a glance][ad-fin-glance]). Firmamint records need no withdrawal,
so A does not run one (as on OP, §2). The summary prints `confirmPeriodBlocks` read from the Rollup contract as a
parameter (the testnode's rollup creator sets 1 block: [`rollupCreation.ts`][nc-rollupcreation]; on Arbitrum One it is
days), with the block it was read at.

If the pinned testnode's L1 turns out to have no working `finalized` head (null, or it never moves in 10 min), C4 is
reported `n/a (local L1 has no finality)` with that observation, never made up, and the ticket says so; the step does
not fail on it.

### 8.3 Faults (§6 for Arbitrum)

Same fault run as §6.2 (2 op/s, 30 s normal, 60 s fault, recovery up to 180 s after the end), the same marks in
`bench-a/faults.jsonl`, the same table (§6.3) and the same "recovered" rule. Service names come from
`docker compose ps` in the testnode at run time, never guessed.

| Id | Fault | Applies to Arbitrum? | How it is injected (testnode) | In A3? |
|---|---|---|---|---|
| F1 | Sequencer down | Yes: the single sequencer stops; C1 and C2 stop | `docker compose stop sequencer` for 60 s, then `start` | **Yes** |
| F1b | Delayed inbox while the sequencer is down (force inclusion) | Yes: a user can send a tx through the delayed inbox on L1 and, after the sequencer-only window, anyone can call `SequencerInbox.forceInclusion` ([finality: censorship resistance and force inclusion][ad-fin-force], [forced transactions: the force-inclusion timeline][ad-forced-timeline]) | During F1: one signed L2 tx sent through the L1 `Inbox` (`sendL2Message`). Recorded: its L1 block, the configured window read from `SequencerInbox.maxTimeVariation()` and, if enabled, the delay buffer (`buffer`, [Censorship Timeout][ad-seq-censorship]), and `forceInclusionDeadline` for it. The testnode default window is 5,760 L1 blocks / 86,400 s ([`rollupCreation.ts`][nc-rollupcreation]), far longer than a CI job, so A3 reports the **timing** (the deadline in L1 blocks and seconds, and whether the delayed tx was included after the sequencer came back, and when), not a force-inclusion call. Lowering the window with the rollup owner's `setMaxTimeVariation` would measure a setting we chose, so A3 does not do it; whether to is the reviewer's or DJ's call (as F4 in §6.1). | **Yes (timing)** |
| F2 | RPC down | Yes | The runner's RPC gate, closed for 60 s, as A1 | **Yes** |
| F3 | Parent / DA publication down (batch poster stopped) | Yes: L2 blocks continue, C3/C4 stall | `docker compose stop poster` for 60 s, then `start` (the testnode's `max-delay` is 30 s, so the outage is longer than one posting interval) | **Yes** |
| F4 | Parent chain (L1) down | Yes, but it also stops the beacon chain and the delayed inbox | Not in A3, as A1 (§6.1) | No |
| F5 | One validator down | **Not as on Avalanche**: validators do not produce blocks; they post and challenge assertions. Stopping ours delays only full settlement, which A does not measure. Documented difference, no test. | none | No |
| F6-F9 | Revoked credential, replay, interrupted submission, partial restore | At our contract / instance level, as §6.1 | Not in A3, as A1 | No |

The step fails only if a fault was not actually injected (`injected yes` comes from observation: F1 no new L2 block,
F2 the RPC unreachable, F3 no new `SequencerBatchDelivered` log during the outage), as A1.

### 8.4 Authority map (Arbitrum), filled in by A3

The §5 table, one copy for the testnode, every row read from the deployed contracts at a recorded L1 block (address
and kind). On the testnode we hold every role, as on the OP devnet. Sources: [ownership and access][ad-own] (the
per-function tables for `SequencerInbox`, `RollupAdminLogic`, `Bridge` and the delayed `Inbox`) and the
[`nitro-contracts@v3.2.0`][nc] source.

| Power | Held by (role) on an Arbitrum chain | Read on the testnode from |
|---|---|---|
| Halt the chain (stop sequencing) | The sequencer operator | The sequencer node (no on-chain role) |
| Censor a sender | The sequencer, bounded by the delayed inbox and `forceInclusion` (F1b) | `SequencerInbox.maxTimeVariation()`, delay buffer |
| Forced inclusion path and its maximum delay | Anyone, after `delayBlocks` / `delaySeconds` (or the lower delay buffer) | `SequencerInbox.maxTimeVariation()`, `forceInclusionDeadline` |
| Upgrade the L1 contracts | Chain owner through the parent-chain **UpgradeExecutor** (owner of the proxy admin and the Rollup admin) | `UpgradeExecutor` roles (`EXECUTOR_ROLE`), proxy admin owner |
| Upgrade ArbOS / L2 system parameters (fees, gas limit) | Chain owner through the L2 UpgradeExecutor (`ArbOwner` precompile) | `ArbOwnerPublic.getAllChainOwners()` |
| Change the sequencer / batch poster | Rollup owner (`setIsBatchPoster`, `setIsSequencer`) or the batch poster manager | `SequencerInbox.isBatchPoster(addr)`, `batchPosterManager()` |
| Validators allow-list | Rollup owner (`setValidator`, `setValidatorWhitelistDisabled`) | `Rollup.validatorWhitelistDisabled()`, the validator set |
| Pause | Rollup owner: `RollupAdminLogic.pause()`; delayed `Inbox.pause()` (rollup or owner) | `paused()` on both |
| Invalidate state / change the challenge rules | Rollup owner (confirm period, stake, upgrade of the challenge manager) | `confirmPeriodBlocks()`, `baseStake()` |
| Reorder or delay txs | The sequencer (ordering policy; no timeboost in A3) | Node config, printed |
| Exit, if Firmamint Labs or the chain operator disappears | As §5, for this chain | Text, no read |

### 8.5 The CI step (to be built in FM-41)

- `devnet/nitro-up.sh` / `nitro-down.sh`: clone the testnode at the pinned commit, run §8.1, print the two local RPCs
  (`127.0.0.1` only) and stop on any chain id but 1337 / 412346. `devnet/nitro-bench.sh`: the keys into env vars, then
  `npm run bench-a -- --profile arbitrum-local`; `devnet/nitro-fault.sh`: F1 / F3 / F1b with the marks of §6.2.
- `theos-is/src/adapter/arbitrum-clocks.ts`: the only Arbitrum-specific code (C3/C4 of §8.2 and the NodeInterface and
  `SequencerBatchDelivered` reads), beside `op-clocks.ts`; the runner picks the module from the profile.
- Profile `arbitrum-local`: the `devnet` profile's rates and sample sizes (§1.6), unchanged.
- A job in `devnet.yml` (or its own workflow) that runs only when these files change (`devnet/nitro-*.sh`,
  `arbitrum-clocks.ts`, the bench files of §6.4), at most 2 workers, and uploads `bench-a/raw.csv`, `faults.jsonl`,
  `summary.md`, `summary.json` as `bench-a-arbitrum-local` and appends `summary.md` to the job summary.
- No comparison with the OP numbers and no winner in A3 (§7.2); A5 does the memo.

As built so far (FM-41 part 2): `theos-is/src/adapter/arbitrum-clocks.ts` (C3/C4 of §8.2, the chain-id check L2 412346
/ L1 1337 with Arbitrum Sepolia, One and Nova refused by name, the parameters `confirmPeriodBlocks` and
`maxTimeVariation()` read on L1 and printed), the profile `arbitrum-local`, the three CSV columns and the A3 heading,
labels and §8.6 limits in the summary. The runner takes `FM_ARB_SEQUENCER_INBOX` (from the testnode's deployment output)
beside `FM_RPC` / `FM_L1_RPC`. C3 polls blocks in order and stops at the first block not yet posted (batches are posted
in L2 order). For F3 the runner's "safe" samples are the **posted head** (the highest L2 block known to be in a delivered
batch). Part 3: the `devnet/nitro-*.sh` scripts, F1b and the CI job.

As built in FM-41 part 3: `devnet/nitro-env.sh` (pinned testnode commit, 127.0.0.1 RPCs, chain-id check, the
testnode's own key scheme), `nitro-up.sh` (§8.1 flags only; checks `geth`, `sequencer`, `poster`, `staker-unsafe` are
running and refuses AnyTrust / DAS / ReferenceDA / timeboost / extra-sequencer / L3 services), `nitro-bench.sh`,
`nitro-fault.sh` (F1 `docker compose stop sequencer`, F3 `stop poster`, F1b riding on F1) and `nitro-down.sh`
(`down -v`). The testnode prefunds only its `funnel` (and `l2owner`) on the L2, so
`theos-is/src/adapter/nitro-prep.ts` tops up the 8 senders `user_fm-bench-<i>` (the testnode's own naming scheme) to
10 devnet ETH from the funnel and deploys the FM-4 contracts from it, on 412346 behind 127.0.0.1 only; the transfers
go to `fundings.json`. `theos-is/src/adapter/nitro-f1b.ts` signs one 0-value L2 tx from the funnel before F1, sends it
with `Inbox.sendL2Message` (kind `0x04`) during the outage, reads `maxTimeVariation()` and `isDelayBufferable()` and,
after the run, polls the L2 up to 10 min for its receipt (`f1b.json`, an F1b table in the job summary). The CI job
`arbitrum-local` in `devnet.yml` runs only when these files or the shared bench files change and uploads
`bench-a-arbitrum-local` (`raw.csv`, `faults.jsonl`, `summary.md`, `summary.json`, `fundings.json`, `f1b.json`).
After the first CI run (review of PR #58): the job frees runner disk before the testnode init and prints `df -h /`
before and after it; the A3 step's cap (105 min) covers bench-a's `timeout 5220` s, the F1b check (`timeout 660`) and
the prep (`timeout 300`), so the job summary is always written. A poll loop that throws ends the run as `failed`
(`bench: the <name> loop stopped: ...`, with raw.csv and the summary still written) instead of waiting out the settle
caps, and with no L1 finalized head in the run the summary prints `C4 n/a` (never a made-up C4).
After the second CI run (review of PR #58, 17:10 UTC): the validator service of the pinned testnode is `staker-unsafe`
(`test-node.bash` runs `validator` only with `--validate`, which §8.1 doesn't use), and `nitro-up.sh` checks that name;
`nitro-fault.sh` finds the service with `docker compose config --services`, so "up" also finds the stopped one; the A3
step runs only when the testnode step succeeded.

### 8.6 Limits printed with every A3 result

- Everything in §7.6 that applies to a devnet, for this testnode: one sequencer, one batch poster, one validator, a CI
  runner as hardware, all roles held by us, block times as the pinned testnode sets them.
- C2 is observed by polling the RPC, not from the sequencer feed: Arbitrum's feed would show the soft confirmation
  earlier; the polling resolution is printed.
- C3 is "batch in an L1 block in L1's view" through NodeInterface and the L1 log, polled at 1 s plus two RPC round trips.
- Full settlement (assertion confirmation) is named, never measured; the testnode's `confirmPeriodBlocks` is not
  Arbitrum One's.
- F1b reports the force-inclusion timing, not a force-inclusion call; F4 and F6-F9 are not run; F5 does not apply.
- The testnode's batch poster `max-delay` (30 s) and L1 settings are the testnode's, not a production chain's.
- F1 stops the `sequencer` container, and the runner's RPC is that sequencer's own (8547): during F1, C1 fails like
  F2, which is what a user of a single-sequencer chain sees. On the OP devnet F1 stopped only `op-node` and op-geth's
  RPC stayed up, so the two F1 rows are not the same experiment.
- Resends across an outage (all profiles, found in A3's F1, review 2026-11-29 18:10): the runner resends the same
  signed tx while the RPC is unreachable. If an earlier send landed and only its answer was lost, the resend is
  answered "nonce too low"; the runner then asks the node for that tx hash and, if it is known, counts the op as
  accepted (C1 = the time of that answer; printed per phase as "resends answered nonce but already on chain"). A
  "nonce" refusal for a tx the node doesn't know stays `rejected` and fails the run, and the sender's nonce is read
  again so one refusal doesn't refuse its later ops. A restarting sequencer's "sequencer temporarily not available"
  counts as unreachable (resend), not as a refusal. The check "valid ops ended rejected/reverted/error" is not
  loosened for any phase; when it fails it now names them by phase/status/error_class.
- "Insufficient funds" after the F1 restart (review 2026-11-29 20:10: 5 F1 ops, senders holding 10 devnet ETH each):
  every such answer is logged with the node's own words (no URL, no request body), the sender, the nonce, the node's
  head, the highest block the runner already saw, the sender's balance at the node and the tx's max cost. If the node's
  head is below a block already seen (a restarted sequencer still catching up, checking the balance against older
  state), or the node's own balance read says the sender can pay, the same signed tx is resent within the 300 s C1
  budget; printed per phase as "ops answered insufficient funds by a stale node (resent)". Such an op still has to be
  accepted and included, or it fails the run. A real shortfall (head current, balance below the cost) stays `rejected`
  for every phase.
- The senders hold devnet ETH moved from the testnode's funnel (`fundings.json`); on the OP devnet they were
  prefunded in genesis. Local only, no value either way.

### 8.7 Results (A3)

One run, so no comparison and no winner (§7.2); nothing here is set beside the OP numbers of §6.5 or the Avalanche
numbers of §9.7. Every value cites its job: **[A3-job]** = job `arbitrum-local` 141687596006 of run
[46371016303][a3-job], commit `62515f6`, run `arbitrum-local-20261130T071341`, 2026-11-30 from 07:13:41 UTC.
SIMULATED / PROTOTYPE, local testnode only.

"Artifact only" means the value is in the run's artifact `bench-a-arbitrum-local` (`summary.md`, `raw.csv`,
`faults.jsonl`) and not in the job log; the cloud sandbox can't download artifacts, so those cells are filled from the
artifact by hand, as for §6.5. The job summary carries the same `summary.md`. Those cells are now filled from it:
**[A3-art]** = artifact `bench-a-arbitrum-local` (id 15355228464) of the same run, `summary.md` and `fundings.json`
(Mac lead, 2026-11-30). Latency is in ms from `t_submit`, nearest rank, each clock its own n, never merged; p99 needs
n ≥ 100 and is close to the max at these n.

| | |
|---|---|
| Run | [A3-job]: `bench-a: passed (arbitrum-local)`, chain 412346 (L1 1337), 8 senders, seed `0x5c4c2799…` |
| n | 1806 ops, 1772 valid measured [A3-job]; warm-up 20; `steady-1` 181, `steady-5` 602, `steady-20` 607 ops (incl. the planned invalid ops) [A3-job]. Useful ops per class: commitment 597, transfer 576, call 599 [A3-art] |
| C1 accepted p50 / p95 / p99 | steady-1 108 / 241 / 255; steady-5 125 / 287 / 298; steady-20 225 / 507 / 657 [A3-art] |
| C2 included (soft confirmation) p50 / p95 / p99 | steady-1 254 / 348 / 505; steady-5 252 / 433 / 496; steady-20 391 / 859 / 1109 [A3-art] |
| C3 batch posted on L1 p50 / p95 / p99 | steady-1 16869 / 30815 / 32813; steady-5 19864 / 47674 / 52510; steady-20 29655 / 42933 / 44274 [A3-art] |
| C4 L1 finalized for that batch p50 / p95 / p99 | steady-1 25828 / 42803 / 45803; steady-5 37852 / 77967 / 82852; steady-20 52394 / 65760 / 67108; read from the local L1's finalized head (413 samples), so measured, not `n/a` [A3-art] |
| Throughput per profile | offered / sustained to C2 (op/s): 1 / 1, 5 / 4.97, 20 / 19.45; all three phases "kept up" (backlog at the end 1, 1, 14) [A3-art] |
| Faults injected | 3 of 3 (F1, F2, F3) [A3-job]; the step would have failed on a fault not observed (§8.3) |
| Parameters read | `confirmPeriodBlocks` = 1 L1 block (the testnode's, named, never waited for; not Arbitrum One's); `maxTimeVariation()` = delayBlocks 5760, futureBlocks 12, delaySeconds 86400, futureSeconds 3600, both read on L1 at block 243; L2 block time observed 0.48 s [A3-art] |
| Versions that ran | testnode `3e2bbc2` (pinned in `nitro-env.sh`, §8.1 flags), node image `offchainlabs/nitro-node:v3.12.2-5f02f3f` (pulled in the log), `@arbitrum/nitro-contracts@3.2.0` (rollup creator build), Foundry v1.7.1 on the runner, Node 22 [A3-job]. `nitro-up.sh` printed `images: unknown`: its own image read failed, so the tag here is from the pull line, not from the script (follow-up in FM-47) |
| Senders and funding | 8 senders topped up with devnet ETH from the testnode funnel (8 funding txs in `fundings.json` [A3-art]); FM-4 contracts on 412346: InstanceRegistry `0x75e0…3dc8`, AuditAnchor `0xf5ff…697e` [A3-job] |

**Faults** (§8.3; the same columns as §6.3):

| Id | Injected | What was observed | Recovery (`t_first_block` / `t_recover_included` / `t_recover_safe`) |
|---|---|---|---|
| F1 sequencer down | yes [A3-job] | `docker compose stop sequencer`: 0 new L2 blocks during the outage; C1/C2/C3/C4 all stop; RPC unreachable (on the testnode F1 also stops the RPC); 0 lost, 0 duplicated, order ok [A3-art] | 6.1 s / 11.4 s / 47.0 s [A3-art] |
| F1b delayed inbox during F1 | yes: one L2 tx sent through the L1 `Inbox` at L1 block 683 [A3-job] | Included on L2 by the sequencer from the delayed inbox after it came back: L2 block 1504, seen 409.1 s after the L1 send; no `forceInclusion` call [A3-job] | n/a (timing only, §8.3) |
| F2 RPC down | yes [A3-job] | RPC gate closed: 0 RPC answers; C1-C4 stop; 0 lost, 0 duplicated, order ok [A3-art] | - / 0.8 s / 36.2 s [A3-art] |
| F3 batch poster down | yes [A3-job] | `docker compose stop poster`: the safe head moved 0 blocks (30 samples); C1 and C2 work (C2 partly queued), C3 and C4 queue; RPC accepts; 0 lost, 0 duplicated, order ok [A3-art] | - / 0.3 s / 14.0 s [A3-art] |

F1b timing [A3-job]: window `delayBlocks` 5760 / `delaySeconds` 86400 (testnode default, never lowered), delay buffer
on (`isDelayBufferable` true); `forceInclusion` would have been possible from L1 block 6443 (named, not waited for).
The 409.1 s is the time until the runner's poll saw the receipt, after the 60 s outage and the sequencer's restart; it
is not a force-inclusion delay.

**Authority map (§8.4) as far as this run shows it.** The testnode deployed every contract with its own keys; we
hold every role. Addresses are from the rollup creator's output in [A3-job] (deploy at L1 block 141), not from a later
read:

| Power | This run |
|---|---|
| Halt the chain / reorder or delay txs | The one `sequencer` container (no on-chain role); F1 showed the halt [A3-job] |
| Censor a sender / forced inclusion | `SequencerInbox` proxy `0xE448…297f`: `delayBlocks` 5760, `delaySeconds` 86400, delay buffer on [A3-job] |
| Upgrade the L1 contracts | `AdminProxy` `0x306B…592B` (proxy admin from the deploy output); its owner and the `UpgradeExecutor` roles: not read in this run |
| Upgrade ArbOS / L2 parameters (`getAllChainOwners()`) | not read in this run |
| Change the sequencer / batch poster | not read in this run (`isBatchPoster`, `batchPosterManager()`) |
| Validators allow-list | not read in this run (`validatorWhitelistDisabled()`) |
| Pause | not read in this run (`paused()`) |
| Invalidate state / challenge rules | `RollupProxy` `0xeA0c…87C3`, `challengeManager` proxy `0xaDFC…A67C` [A3-job]; `confirmPeriodBlocks` = 1 L1 block (testnode) [A3-art]; `baseStake()`: not read |
| Exit, if Firmamint Labs or the operator disappears | As §5, text |

"Not read in this run" means no step of A3 reads it yet; the rows stay open for A5 rather than filled from the docs.

**Limits printed with this result:** all of §8.6. In short: a local testnode on one CI runner with every role held
by us; block times, the batch poster's 30 s `max-delay` and `confirmPeriodBlocks` are the testnode's; C2 by polling,
not from the feed; F1 also stops the RPC (not the same experiment as the OP devnet's F1); full settlement named, never
measured; F1b is timing, not a force-inclusion call; F4 and F6-F9 not run, F5 does not apply; testnet ETH, no value.

[nt]: https://github.com/OffchainLabs/nitro-testnode/tree/3e2bbc2fae7cb4772ed3ad0ca872a5310511f28e
[nc]: https://github.com/OffchainLabs/nitro-contracts/tree/2695e7b3e3f460531e2b77fed48a60561c54d90e
[ad]: https://github.com/OffchainLabs/arbitrum-docs/tree/70c6d8ad7971d916caa0b93ea39119c7429a4dca
[nc-seqinbox-event]: https://github.com/OffchainLabs/nitro-contracts/blob/2695e7b3e3f460531e2b77fed48a60561c54d90e/src/bridge/ISequencerInbox.sol#L28
[nc-rollupcreation]: https://github.com/OffchainLabs/nitro-contracts/blob/2695e7b3e3f460531e2b77fed48a60561c54d90e/scripts/rollupCreation.ts#L325-L353
[ad-fin-auth]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/finality.mdx#authority-and-finality
[ad-fin-glance]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/finality.mdx#finality-at-a-glance
[ad-fin-soft]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/finality.mdx#soft-finality
[ad-fin-force]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/finality.mdx#censorship-resistance-and-force-inclusion
[ad-fin-hard]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/finality.mdx#hard-finality
[ad-seq-receipt]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/sequencer.mdx#receipt-and-admission
[ad-seq-block]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/sequencer.mdx#block-creation-loop
[ad-seq-censorship]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/sequencer.mdx#censorship-timeout
[ad-forced-timeline]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/how-arbitrum-works/deep-dives/forced-transactions.mdx#the-force-inclusion-timeline
[ad-nodeinterface]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/partials/precompile-tables/_NodeInterface.mdx
[ad-own]: https://github.com/OffchainLabs/arbitrum-docs/blob/70c6d8ad7971d916caa0b93ea39119c7429a4dca/content/docs/launch-arbitrum-chain/operate/ownership-and-access.mdx

## 9. Avalanche L1 (Subnet-EVM) on a local network (A4, FM-42)

_Spec first (FM-42), written before any Avalanche number exists, under the same rules as the page header. Local
network only, benchmarking only (CLAUDE.md, the workstream A exception; DJ 2026-11-28 via Noor,
`pm/orders/2026-11-29-QA1-QA2.md` on `ops`). Never Fuji 43113 or the C-Chain mainnet 43114, no public Avalanche RPC
or API host, no funded key, faucet or account. SIMULATED / PROTOTYPE._

Sources are pinned, like the OP specs above, to one compatible set (all speak RPCChainVM protocol 44:
[`version/compatibility.json`][ag-compat], [`compatibility.json`][se-compat]): the CLI
[`ava-labs/avalanche-cli@v1.9.7`][cli] (`b42b3ea`, 2026-10-13), whose [`versions/latest.json`][cli-versions] picks for a
local network the node [`ava-labs/avalanchego@v1.14.0`][ag] (`dce38e9`) and the VM
[`ava-labs/subnet-evm@v0.8.0`][se] (`44b20d2`); the ACP [`ACP-77`][acp77] (L1s, `avalanche-foundation/ACPs@3e90558`);
the docs [`ava-labs/builders-hub@6f3fb01`][bh] (2026-11-26). The CI script passes these versions explicitly
(`--avalanchego-version` on start and deploy, `--vm-version` on create), never "latest", and records what it ran; a different version is a reviewed PR.

### 9.1 The setup (fairness rule: an L1 with its own validator set)

| Item | A4 setting | Why |
|---|---|---|
| Network | `avalanche network start` (local primary network: P-, X-, C-Chain on local nodes), then a **sovereign L1** (ACP-77) with Subnet-EVM: `avalanche blockchain create firmamintbench --evm --proof-of-authority --evm-chain-id 7311020 --test-defaults` and `avalanche blockchain deploy firmamintbench --local --num-bootstrap-validators 5 --weight 100`, at the pinned versions | 5 L1 validator nodes in a new local cluster, each a bootstrap validator of weight 100 ([`BootstrapValidatorWeight`][cli-weight]): equal weight, as FM-42 asks. (Corrected in FM-42 part 2b: the CLI allows letters only in a name, so `firmamintbench`; and [`--num-nodes`][cli-deploy-nodes] only sizes the primary network, the L1 cluster takes `--num-bootstrap-validators`, `StartLocalMachine` in `cmd/blockchaincmd/helpers.go` at the pinned commit.) PoA keeps the validator set fixed during the run (no staking contract, no rewards, no token). |
| Chain ids | L1 **7311020** (FM-40, `BENCHMARK_LOCAL_CHAIN_IDS`; not in `ethereum-lists/chains@9fbbd65`, checked 2026-11-29). The local C-Chain (43112) is **not used** and not added. | The runner reads `eth_chainId` before the first op and stops on anything but 7311020. The local network id (`network-id=local`) is not an EVM chain id. |
| RPC | One L1 validator node's `http://127.0.0.1:<port>/ext/bc/<blockchainID>/rpc`, through the `theos-is` RPC gate as in A1. That node (the **RPC node**) runs with the chain config `"allow-unfinalized-queries": true` (§9.2, C2) | No other host. The RPC node is never one of the validators the faults stop. |
| Validator check | Before the first op: `platform.getCurrentValidators` for the L1's subnet id on the local P-Chain: exactly 5 validators, equal weight, all active (balance > 0); printed, not tuned | The fault expectations (§9.3) depend on it. |
| Consensus parameters | The node defaults, printed from each node's flags / the L1 config (`snowParameters`): K = 20, α_preference = α_confidence = 15, β = 20 ([`parameters.go`][ag-params], [consensus parameters][bh-cons-params]) | A run with other values says so in the summary. |
| Keys | The local network's own prefunded dev key (the CLI's well-known local test key, `--test-defaults` / `--ewoq`), read by the CI script into env vars, never printed. One sender per worker, at most 2 workers, as A1 (§1.5); a second sender is funded from the first **inside the local L1 only** | No other key, faucet or account. |
| Contracts | The FM-4 contracts, deployed by the runner on the L1 as in A1 | Same workload (§1). |
| Block times | What the pinned Subnet-EVM and the CLI's test genesis set (fee config, minimum block delay: read and printed; not tuned) | If they differ from the OP devnet's 2 s, the summary prints both as a limit. |

The setup is ours, like the OP devnet: 5 validators on one CI runner, every role held by us. It proves code and
mechanism, not decentralisation or production performance (§7.6). An Avalanche L1 has **no parent-chain DA**: its
blocks are not published to another chain, so it is never presented as equivalent to a rollup (§7.1).

### 9.2 The clocks (Snowman's own definitions)

Same rules as §2: measured from `t_submit`, separate columns, never added up or blended. Same timeouts (C1 30 s, C2
120 s, C3 30 min, C4 60 min) and the same CSV columns; `l2_block` is the L1's block number (the column name is kept
for one schema). No column is added.

Snowman has **single-decision finality**: a block that a node **accepts** is final and irreversible for that node
([consensus: Finality][bh-finality]; with the default parameters a safety failure has probability < (1 − 15/20)^20
≈ 10^-12, [security properties][bh-cons-safety]). There is no later L1-publication or settlement event, so A4 does
**not** invent one: C3 and C4 are the **same event, by definition**.

| Clock | Column | Definition (Avalanche L1, Snowman + Subnet-EVM) | How the runner observes it | Source |
|---|---|---|---|---|
| **C1 RPC accepted** | `accepted_ms` | The RPC node returned the tx hash for `eth_sendRawTransaction`: the tx entered that node's mempool. **Not** Avalanche's "accepted" (which means consensus-final; that is C3). | Response time of the send call, as A1. | as §2 |
| **C2 included (preferred block)** | `included_ms` | The tx is in a block the RPC node has **verified and prefers**, not yet accepted by consensus. Provisional: a processing block can still be rejected. | Poll `eth_getBlockByNumber("latest", false)` every 250 ms, as A1. With `allow-unfinalized-queries: true`, Subnet-EVM answers `latest` with the node's current (preferred) head; every other tag, and `latest` without the flag, gives the last **accepted** block ([`api_backend.go` `BlockByNumber`][se-backend-bynumber], [`isLatestAndAllowed`][se-backend-allowed], [`BlockNumber.IsAccepted`][se-rpc-isaccepted]; [Subnet-EVM config: `allow-unfinalized-queries`][bh-se-config]). | as left |
| **C3 accepted (consensus-final)** | `safe_ms` | The tx's block is **accepted** by the RPC node's Snowman engine: β = 20 consecutive successful polls of K = 20 sampled validator weight units, α = 15 of them voting for it ([consensus: Snowman][bh-cons-snowman], [Finality][bh-finality]). | Poll `eth_getBlockByNumber("finalized", false)` every 1 s; first poll with `number ≥ l2_block` (`finalized` and `safe` both map to the last accepted block in Subnet-EVM, [`BlockNumber.IsAccepted`][se-rpc-isaccepted]). If the tx shows up in a different accepted block than at C2, `reorged = true` (the C2 block was rejected; §2.4). | as left |
| **C4** | `finalized_ms` | **Same event as C3, by definition** (single-decision finality). | Not polled separately: the runner writes C3's value into C4 so one CSV schema serves every chain. | as left |

The column names `safe_ms` / `finalized_ms` are kept for one schema; the summary prints the Avalanche labels ("C2
included (preferred block)", "C3 = C4 accepted (Snowman finality)") and marks C3/C4 as **"same event, by definition"**,
never as a measured gap. The gap C2 → C3 is the consensus time on our 5 local validators, plus the polling resolution.

If the pinned Subnet-EVM refuses the flag or `latest` never runs ahead of `finalized` (all blocks accepted before the
next 250 ms poll), C2 still works (it then equals acceptance as seen by polling) and the summary says
`C2 ≈ C3 at this resolution` with that observation; nothing is made up and the step does not fail on it.

### 9.3 Faults (§6 for Avalanche)

Same fault run as §6.2 (2 op/s, 30 s normal, 60 s fault, recovery up to 180 s after the end), the same marks in
`bench-a/faults.jsonl`, the same table (§6.3) and the same "recovered" rule. Nodes are named from
`avalanche network status` / the CLI's local cluster at run time (node id, port, pid), never guessed; a validator is
stopped by stopping its node process (`SIGTERM`), never the RPC node.

| Id | Fault | Applies to Avalanche? | How it is injected (local network) | In A4? |
|---|---|---|---|---|
| F1 | Sequencer down | **No sequencer**: any validator can propose in its slot (Snowman++: 5 s proposer slots, sampled by stake, [ProposerVM: proposer selection and slots][bh-pvm-slots], [`WindowDuration`][ag-windower]). The nearest case is F5. Documented difference, no test. | none | No |
| F2 | RPC down | Yes | The runner's RPC gate, closed for 60 s, as A1 | **Yes** |
| F3 | Parent / DA publication down | **No parent-chain DA** (§9.1). Documented difference, no test. | none | No |
| F4 | Parent chain down (here: the P-Chain, which holds the L1's validator set) | Yes, partly: the L1 keeps building on its last P-Chain view, but validator-set changes and Warp stop | Not in A4: stopping the primary network's nodes also stops the CLI's local cluster control; named as a gap, as A1 (§6.1) | No |
| F5 | One validator down (1 of 5) | Yes | Stop 1 non-RPC validator node for 60 s, then start it | **Yes** |
| F5b | Quorum lost (2 of 5 down, equal weight) | Yes | Stop 2 non-RPC validator nodes together for 60 s, then start both; recovery is measured from the restart (`end_unix_ms`) | **Yes** |
| F6-F9 | Revoked credential, replay, interrupted submission, partial restore | At our contract / instance level, as §6.1 | Not in A4, as A1 | No |

What the parameters predict, written down **before** the run so the result can confirm or refute it (it is not a
result): a poll samples K = 20 of the 500 weight units without replacement ([`set.go`][ag-sampler]) and succeeds with
≥ 15 answers for the block; a stopped node does not answer.

- **F5 (80 % of weight up):** above the 75 % liveness bound α/K ([consensus: liveness][bh-cons-liveness]), so blocks are
  expected to **continue**. A single poll then succeeds with p ≈ 0.81 (hypergeometric, 400 of 500 units up), and a
  failed poll resets the confidence count, so acceptance (C3) is expected to be **slower**, not stopped; and the
  stopped node's proposer slots (about 1 in 5) add up to one 5 s slot to C2 when they come up.
- **F5b (60 % up):** below the bound: p ≈ 0.12 per poll and β = 20 in a row ≈ 0, so acceptance (C3) is expected to
  **halt**; C2 may still see one verified-but-unaccepted block. After both nodes restart: blocks resume, and the
  recovery (`t_first_block`, `t_recover_included`, and for A4 `t_recover_accepted` = the accepted head passed the
  highest block holding an outage op) is the result. A halt that doesn't recover within 180 s is a result, reported
  as such ("Troubleshooting: my L1 stopped producing blocks", [ProposerVM][bh-pvm-stopped], names how a long halt can
  freeze the proposer view; 60 s with 3 of 5 still up is not expected to).

**Invalid ops sent during the F5b halt** (F5b only). The 1 % invalid ops (§1.4) keep being planned in every fault
phase. One sent while acceptance is halted can end with no outcome at all: a C1/C2/C3 timeout, or still open at the
end. For phase `fault-F5b` only, an invalid op sent between the "down" mark and 180 s after the "up" mark (the
recovery window, §6.2) that ends with no outcome (`timeout` or `error`) is an **F5b fault result**, not a mismatch:
the summary lists it in its own line under the invalid-ops table, and the runner logs it. A wrong outcome there (a
reject that was included, a revert that succeeded) stays a mismatch and fails the step, and the check stays strict
in every other phase. Each mismatch names its phase and error class. An op whose block is accepted before the runner
has its receipt (a tx in a verified but not yet accepted block has none) stays open and its receipt is fetched again
every 5 s, so no op ends the run as `pending`.

`injected yes` comes from observation, as A1: F2 the RPC unreachable; F5 / F5b the stopped nodes' ports closed and
the RPC node's `info.peers` (or `health.health`) no longer listing them, for the whole 60 s. The step fails only if a
fault was not actually injected.

### 9.4 Authority map (Avalanche L1), filled in by A4

The §5 table, one copy for the local L1, every row read from the L1 and the local P-Chain at a recorded block or
P-Chain height (address and kind). On the local network we hold every role, as on the OP devnet. Sources: ACP-77
([`ConvertSubnetToL1Tx`][acp77-convert], [L1 sovereignty][acp77-sovereignty], [continuous fee][acp77-fee]), the
[ProposerVM page][bh-pvm-slots], the Subnet-EVM precompile pages ([transaction allow list][bh-txallow]) and the
CLI's [`blockchain create` flags][cli-create-flags].

| Power | Held by (role) on an Avalanche L1 | Read on the local network from |
|---|---|---|
| Halt the chain | Any set of validators holding more than 1 − α/K = 25 % of the weight, by going offline or refusing to vote (F5b); and the validator manager owner, by removing validators | `platform.getCurrentValidators`, node health |
| Censor a sender | The proposer of a slot can leave a tx out; the next slot's proposer can include it (no forced-inclusion path through another chain). If the **tx allow list** precompile is on, its admin can censor by rule | The genesis / `upgrade.json` precompile config: `txAllowListConfig` admins (expected: off) |
| Forced inclusion path and its maximum delay | **None outside the L1**: there is no parent chain to force a tx through. Inclusion depends on reaching an honest proposer | Text, no read |
| Change the validator set (add, remove, weight) | The **ValidatorManager** contract on the L1 (set by `ConvertSubnetToL1Tx`), here PoA: its owner (`--validator-manager-owner`); the P-Chain applies the change from a Warp message signed by the L1's validators | `ValidatorManager.owner()`, the manager `(chainID, address)` on the P-Chain |
| Upgrade the validator manager | The `ProxyAdmin` owner of its TransparentProxy (`--proxy-contract-owner`) | `ProxyAdmin.owner()`, the proxy's admin slot |
| Change fees, gas limit, mint, allow lists (Subnet-EVM precompiles) | The admin addresses of each precompile (fee manager, native minter, deployer / tx allow list, reward manager), from genesis or a later `upgrade.json` | The precompile configs, `readAllowList(addr)` |
| Upgrade the chain's rules (VM version, network upgrades) | The validator operators, node by node (binary version, `upgrade.json`); no on-chain upgrade key | Each node's `info.getNodeVersion`, the VM version |
| Keep a validator active | Anyone can top up a validator's P-Chain balance (`IncreaseL1ValidatorBalanceTx`); at balance 0 it turns inactive and stops validating | `platform.getL1Validator` balance per validator |
| Reorder or delay txs | The slot's proposer (ordering policy of Subnet-EVM's builder) | Node config, printed |
| Exit, if Firmamint Labs or the chain operator disappears | As §5, for this chain | Text, no read |

### 9.5 The CI step (to be built in FM-42, part 2)

- `devnet/avalanche-up.sh` / `avalanche-down.sh`: install the CLI at the pinned version (release binary, checksum
  checked), run §9.1 with the pinned avalanchego and Subnet-EVM, set the RPC node's chain config, print the RPC
  (`127.0.0.1` only) and stop on any chain id but 7311020 or a validator set that isn't 5 × equal weight.
  `devnet/avalanche-bench.sh`: the key into env vars, then `npm run bench-a -- --profile avalanche-local`;
  `devnet/avalanche-fault.sh`: F5 / F5b with the marks of §6.2. No step talks to Fuji, Mainnet or any public host
  except the pinned GitHub release downloads.
- `theos-is/src/adapter/avalanche-clocks.ts`: the only Avalanche-specific code (C2/C3 of §9.2, C4 = C3), beside
  `op-clocks.ts`; the runner picks the module from the profile.
- Profile `avalanche-local`: the `devnet` profile's rates and sample sizes (§1.6), unchanged.
- A job in `devnet.yml` (or its own workflow) that runs only when these files change (`devnet/avalanche-*.sh`,
  `avalanche-clocks.ts`, the bench files of §6.4), **not** on `docs/benchmark-a.md` alone; at most 2 workers; it
  uploads `bench-a/raw.csv`, `faults.jsonl`, `summary.md`, `summary.json` as `bench-a-avalanche-local` and appends
  `summary.md` to the job summary.
- No comparison with the OP or Arbitrum numbers and no winner in A4 (§7.2); A5 does the memo.
- **As built so far (FM-42 part 2a):** `avalanche-clocks.ts` (chain id 7311020 only; 43113 / 43114 / 43112 refused by
  name; C3 from `finalized` every 1 s with a check that the accepted block at the op's height holds the tx, else
  `reorged` and the new block from the receipt; C4 written with C3's value), the profile `avalanche-local` (F2, F5,
  F5b), the A4 heading, clock labels and §9.6 limits in the summary, and F5 / F5b `injected` read only from the fault
  script's `observed_down` / `observed_detail` in `faults.jsonl`. The validator check of §9.1 is
  `checkValidatorSet()`, called by the CI script.
- **As built (FM-42 part 2b):**
  - `devnet/avalanche-env.sh` (pinned versions, the CLI checksum, chain id, the 127.0.0.1-only RPC helper),
    `avalanche-up.sh`, `avalanche-bench.sh`, `avalanche-fault.sh`, `avalanche-down.sh`, and
    `theos-is/src/adapter/avalanche-prep.ts` (the validator check through `checkValidatorSet()`, the funding of the 8
    senders and the FM-4 deploy, chain 7311020 behind 127.0.0.1 only), and the job `avalanche-local` in `devnet.yml`.
  - Keys: the CLI's public local test key ewoq (the `--test-defaults` genesis prefunds it; `avalanche-up.sh` checks
    its address is in the genesis allocation) funds the senders and deploys; the senders are dev accounts 5-12 of
    Foundry's public test words, as A1. Never printed. The ewoq key is not in the repo (review of PR #59):
    `avalanche-prep.ts` (`findEwoqKey()`) reads it at run time from the CLI's key file `~/.avalanche-cli/key/ewoq.pk`
    if the CLI wrote one, else from the pinned, checksum-checked CLI binary, which embeds it (v1.9.7 writes no
    `ewoq.pk` on `blockchain create` or `key list`, checked 2026-11-29), and takes only the key of the ewoq address.
  - Genesis check: `blockchain describe --genesis` prints the raw genesis; its alloc keys are lowercase hex, so the
    address is lowercased on both sides before the match (the first CI run's red `avalanche-up.sh`).
  - Checksums: only the CLI download is checked against a sha256 of ours. avalanchego v1.14.0 and subnet-evm
    v0.8.0 are fetched by the CLI from their GitHub releases at the pinned versions, without a checksum of ours.
    Acceptable for a local benchmark with test tokens only; a run that must trust those binaries would add their
    sha256 here first.
  - Nodes are observed, not guessed: every `avalanchego` process on the runner, its 127.0.0.1 HTTP port and
    `info.getNodeID`; the L1 nodes are the ones in `platform.getCurrentValidators` for the L1's subnet. The RPC node is
    the L1 node with the lowest port; F5 stops the non-RPC node with the lowest node id, F5b the two lowest.
  - The chain config `{"allow-unfinalized-queries": true}` goes to every L1 node (`blockchain configure
    --chain-config`), so the RPC node has it (§9.2).
  - F5 / F5b: SIGTERM to the node's process, restart with the same command line and directory; a watcher samples
    every 2 s (HTTP port closed; not in the RPC node's `info.peers` after a 5 s grace), and `observed_down` is true
    only if every sample saw both.
  - The validator set is checked at the start (refused unless 5 × 100, balance > 0) and again at the end (printed in
    the job summary and `validators-end.txt`; the step fails if it no longer holds), review notes b and c.
  - The CLI's metrics and update checks are off (`config metrics disable`, `config update disable`, and
    `--skip-update-check` on every call), note a. The versions that ran come from `avalanche --version` and the RPC
    node's `info.getNodeVersion` (note d).

### 9.6 Limits printed with every A4 result

- Everything in §7.6 that applies to a devnet, for this network: 5 validators and the primary network on one CI
  runner (no real network latency between validators, which is most of Snowman's time on a real network), all roles
  held by us, block times as the pinned versions set them.
- C1 is the RPC node's mempool, not Avalanche's "accepted"; C2 is one node's preferred block, by polling at 250 ms.
- C3 = C4 by definition (single-decision finality), not a measured gap; acceptance is as seen by the RPC node.
- The consensus parameters are the node defaults (K 20, α 15, β 20); an L1 can set others, which changes both
  latency and the fault bounds of §9.3.
- No parent-chain DA: the comparison with a rollup (§7.1) is about different security models, not one number.
- F1 and F3 don't apply; F4 and F6-F9 are not run.
- The P-Chain's continuous fee and validator balances are the local network's test values.

### 9.7 Results (A4)

One run, so no comparison and no winner (§7.2); this column stays separate from §6.5 and §8.7, and an Avalanche L1 is
never presented as equivalent to a rollup (§7.1). Every value cites its job: **[A4-job]** = job `avalanche-local`
141687596073 of run [46371016303][a4-job], commit `62515f6`, run `avalanche-local-20261130T070747`, 2026-11-30 from
07:07:47 UTC. SIMULATED / PROTOTYPE, local network only.

"Artifact only": as in §8.7, for the artifact `bench-a-avalanche-local` (`summary.md`, `raw.csv`, `faults.jsonl`,
`validators-end.txt`, `state.json`). Those cells are now filled from it: **[A4-art]** = artifact
`bench-a-avalanche-local` (id 15354653766) of the same run, `summary.md` and `fundings.json` (Mac lead,
2026-11-30). Same units and rules as §8.7.

| | |
|---|---|
| Run | [A4-job]: `bench-a: passed (avalanche-local)`, chain 7311020, 8 senders, seed `0x5c4c2799…` |
| n | 1960 ops, 1925 valid measured [A4-job]; warm-up 20; `steady-1` 181, `steady-5` 602, `steady-20` 607 ops (incl. the planned invalid ops) [A4-job]. Useful ops per class: commitment 651, transfer 620, call 654 [A4-art] |
| C1 RPC accepted p50 / p95 / p99 | steady-1 3 / 4 / 8; steady-5 2 / 5 / 9; steady-20 4 / 295 / 444 (the RPC node's mempool, not Avalanche's "accepted") [A4-art] |
| C2 included (preferred block) p50 / p95 / p99 | steady-1 994 / 1887 / 1898; steady-5 1188 / 2086 / 2186; steady-20 1380 / 2304 / 2496; the preferred head was ahead of the accepted head in 59 of 588 C3 polls, so C2 and C3 are distinct here [A4-art] |
| C3 = C4 accepted (Snowman finality) p50 / p95 / p99 | steady-1 1764 / 2751 / 2843; steady-5 1798 / 2993 / 3100; steady-20 1655 / 2669 / 2990 [A4-art]. **C3 = C4: same event, by definition** (single-decision finality, §9.2); one value, not a measured gap |
| Throughput per profile | offered / sustained to C2 (op/s): 1 / 1, 5 / 4.97, 20 / 18.7; steady-1 and steady-5 "kept up", **steady-20 "saturated"** (backlog mid / end 28 / 47); L2 block time observed 2.44 s [A4-art] |
| Faults injected | 3 of 3 (F2, F5, F5b) [A4-job] |
| Validator set | 5 L1 validators, weight 100 each, balance 100000000 nAVAX each (local test value), checked at the start and again at the end: still 5 × 100 [A4-job] |
| Consensus parameters | no `snow-*` flag on the 5 L1 nodes (command line and config file): node defaults K 20, α 15, β 20 [A4-job] |
| Versions that ran | avalanche-cli 1.9.7, avalanchego 1.14.0, Subnet-EVM v0.8.0 (the L1's VM), from `avalanche --version` and the RPC node's `info.getNodeVersion` [A4-job] |
| Senders and funding | 8 senders topped up with local test tokens from the ewoq account (8 funding txs in `fundings.json` [A4-art]); FM-4 contracts on 7311020: InstanceRegistry `0x7b49…13f9`, AuditAnchor `0x55a4…4a89` [A4-job] |

**Faults** (§9.3; the same columns as §6.3, plus `t_recover_accepted` for A4):

| Id | Injected | What was observed | Recovery (`t_first_block` / `t_recover_included` / `t_recover_accepted`) |
|---|---|---|---|
| F2 RPC down | yes [A4-job] | RPC gate closed: 0 RPC answers; C1-C4 stop; 0 lost, 0 duplicated, order ok [A4-art] | - / 2.7 s / 3.0 s [A4-art] |
| F5 one validator down (1 of 5) | yes [A4-job] | SIGTERM to one validator for 60 s (30 samples: port closed, not in `info.peers`); C1-C4 work (C2-C4 partly queued); RPC accepts; 0 lost, 0 duplicated, order ok. Prediction (§9.3) **confirmed**: blocks continued; C3 p50 1520 ms during F5 vs 1655-1798 ms steady [A4-art] | - / 1.8 s / 2.1 s [A4-art] |
| F5b quorum lost (2 of 5) | yes [A4-job] | SIGTERM to two validators for 60 s (60 samples); C1 and C2 work (C2 partly queued), C3/C4 queue; RPC accepts; 0 lost, 0 duplicated, order ok. Prediction (§9.3) **confirmed**: acceptance stalled while 2 of 5 were down and resumed after the restart (C3 p50 16447 ms, max 66945 ms during F5b) [A4-art] | - / 4.7 s / 5.2 s [A4-art]; the summary lists no F5b no-outcome line (the invalid ops all matched: 6 reject + 9 revert handled correctly) [A4-art] |

The predictions are the ones written in §9.3 before the run; whether the run confirms or refutes them is read from
the artifact, not assumed here.

**Authority map (§9.4) as far as this run shows it.** We hold every role. Values are from the CLI's deploy output
and the validator checks in [A4-job], not from a later read at a recorded height:

| Power | This run |
|---|---|
| Halt the chain | Any > 25 % of the weight: here any 2 of the 5 validators (F5b) [A4-job] |
| Censor a sender | The slot's proposer; the initial precompile configs list Warp only, so no tx allow list [A4-job] |
| Forced inclusion path | None outside the L1 (text, §9.4) |
| Change the validator set | PoA validator manager: proxy `0x0Fee…0000`, implementation `0x0C0D…0000` (v2.0.0 compatible PoA) [A4-job]; `owner()`: not read in this run |
| Upgrade the validator manager | `ProxyAdmin` `0xa0Af…EF34`, deployed by the CLI's ewoq test account [A4-job]; `owner()`: not read in this run |
| Fees, gas limit, mint, allow lists | No fee manager, native minter or allow-list precompile in the initial configs (Warp only) [A4-job] |
| Upgrade the chain's rules | Each node's binary: avalanchego 1.14.0, Subnet-EVM v0.8.0 on all nodes [A4-job] |
| Keep a validator active | 5 × balance 100000000 nAVAX at start and end (local test value) [A4-job] |
| Reorder or delay txs | The slot's proposer (Subnet-EVM builder defaults; node config not printed) |
| Exit, if Firmamint Labs or the operator disappears | As §5, text |

**Limits printed with this result:** all of §9.6. In short: 5 validators and the primary network on one CI runner,
so no real network latency between validators; all roles held by us; C1 is the RPC node's mempool, C2 one node's
preferred block by polling; C3 = C4 by definition; node-default consensus parameters; no parent-chain DA; F1 and F3
don't apply, F4 and F6-F9 not run; local test tokens, no value.

[a3-job]: https://github.com/djkruitbosch/firmamint/actions/runs/46371016303/job/141687596006
[a4-job]: https://github.com/djkruitbosch/firmamint/actions/runs/46371016303/job/141687596073

[cli]: https://github.com/ava-labs/avalanche-cli/tree/b42b3eae19060f280c26da21c484b3a99a65d85d
[cli-versions]: https://github.com/ava-labs/avalanche-cli/blob/b42b3eae19060f280c26da21c484b3a99a65d85d/versions/latest.json
[cli-deploy-nodes]: https://github.com/ava-labs/avalanche-cli/blob/b42b3eae19060f280c26da21c484b3a99a65d85d/cmd/blockchaincmd/deploy.go#L169
[cli-weight]: https://github.com/ava-labs/avalanche-cli/blob/b42b3eae19060f280c26da21c484b3a99a65d85d/pkg/constants/constants.go#L141
[cli-create-flags]: https://github.com/ava-labs/avalanche-cli/blob/b42b3eae19060f280c26da21c484b3a99a65d85d/cmd/commands.md?plain=1#L301-L321
[ag]: https://github.com/ava-labs/avalanchego/tree/dce38e90b1542fafa3c2b8efa8ef864d7a370eb6
[ag-compat]: https://github.com/ava-labs/avalanchego/blob/dce38e90b1542fafa3c2b8efa8ef864d7a370eb6/version/compatibility.json
[ag-params]: https://github.com/ava-labs/avalanchego/blob/dce38e90b1542fafa3c2b8efa8ef864d7a370eb6/snow/consensus/snowball/parameters.go#L38-L47
[ag-windower]: https://github.com/ava-labs/avalanchego/blob/dce38e90b1542fafa3c2b8efa8ef864d7a370eb6/vms/proposervm/proposer/windower.go#L24
[ag-sampler]: https://github.com/ava-labs/avalanchego/blob/dce38e90b1542fafa3c2b8efa8ef864d7a370eb6/snow/validators/set.go#L35
[se]: https://github.com/ava-labs/subnet-evm/tree/44b20d219471a0e08bd163b7466e3d8620ff45f2
[se-compat]: https://github.com/ava-labs/subnet-evm/blob/44b20d219471a0e08bd163b7466e3d8620ff45f2/compatibility.json
[se-backend-bynumber]: https://github.com/ava-labs/subnet-evm/blob/44b20d219471a0e08bd163b7466e3d8620ff45f2/eth/api_backend.go#L169-L182
[se-backend-allowed]: https://github.com/ava-labs/subnet-evm/blob/44b20d219471a0e08bd163b7466e3d8620ff45f2/eth/api_backend.go#L529-L531
[se-rpc-isaccepted]: https://github.com/ava-labs/subnet-evm/blob/44b20d219471a0e08bd163b7466e3d8620ff45f2/rpc/types.go#L158-L161
[acp77]: https://github.com/avalanche-foundation/ACPs/blob/3e905589b97a070435ec63f0365141f92cbcf93f/ACPs/77-reinventing-subnets/README.md
[acp77-convert]: https://github.com/avalanche-foundation/ACPs/blob/3e905589b97a070435ec63f0365141f92cbcf93f/ACPs/77-reinventing-subnets/README.md#convertsubnettol1tx
[acp77-sovereignty]: https://github.com/avalanche-foundation/ACPs/blob/3e905589b97a070435ec63f0365141f92cbcf93f/ACPs/77-reinventing-subnets/README.md#sidebar-l1-sovereignty
[acp77-fee]: https://github.com/avalanche-foundation/ACPs/blob/3e905589b97a070435ec63f0365141f92cbcf93f/ACPs/77-reinventing-subnets/README.md#continuous-fee-mechanism
[bh]: https://github.com/ava-labs/builders-hub/tree/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c
[bh-finality]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/primary-network/avalanche-consensus.mdx#finality
[bh-cons-snowman]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/architecture/consensus.mdx#snowman-linear-chain-consensus
[bh-cons-params]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/architecture/consensus.mdx#consensus-parameters
[bh-cons-safety]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/architecture/consensus.mdx#probabilistic-safety
[bh-cons-liveness]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/architecture/consensus.mdx#liveness
[bh-pvm-slots]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/architecture/proposervm.mdx#proposer-selection-and-slots
[bh-pvm-stopped]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/architecture/proposervm.mdx#troubleshooting-my-l1-stopped-producing-blocks
[bh-se-config]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/nodes/chain-configs/avalanche-l1s/subnet-evm.mdx?plain=1#L100
[bh-txallow]: https://github.com/ava-labs/builders-hub/blob/6f3fb012df070797ddf4bb6fcf8ed5dd562cd59c/content/docs/avalanche-l1s/precompiles/transaction-allowlist.mdx

[specs]: https://github.com/ethereum-optimism/specs/tree/81d5093b8636112365ebad826f746716008ce3f9/specs
[g-sequencer]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#sequencer
[g-unsafe-block]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#unsafe-l2-block
[g-unsafe-head]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#unsafe-l2-head
[g-safe-block]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#safe-l2-block
[g-safe-head]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#safe-l2-head
[g-finalized-head]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#finalized-l2-head
[g-batcher]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#batcher
[g-seq-window]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#sequencing-window
[g-finalization]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/glossary.md#finalization-period
[ov-propagation]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/overview.md#transactionblock-propagation
[d-batch-overview]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/derivation.md#sequencing--batch-submission-overview
[dep-user]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/deposits.md#user-deposited-transactions
[ee-fees]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/exec-engine.md#fees
[ee-l1cost]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/exec-engine.md#l1-cost-fees-l1-fee-vault
[isthmus-opfee]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/isthmus/exec-engine.md#operator-fee
[p-maturity]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/fault-proof/stage-one/optimism-portal.md#proof-maturity-delay
[asr-finality]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/fault-proof/stage-one/anchor-state-registry.md#dispute-game-finality-delay-review-period
