# Benchmark A, step A5: the three local results side by side (no winner)

_FM-50, 2026-12-23. Workstream A, step A5. Status: SIMULATED / PROTOTYPE, local devnets only, no value. This memo
puts the three local results of `docs/benchmark-a.md` next to each other: the OP Stack devnet (A1), Arbitrum Nitro
on a local testnode (A3, §8) and an Avalanche L1 on a local network (A4, §9). It **names no winner and gives no
ranking, score or ratio**: §7.2 allows one only after the raw results reproduce (two runs of the same profile and
commit, with the summary rerun from the raw CSV), and each chain has one run here. The method is `docs/benchmark-a.md`
§1-§7, unchanged. This memo does not change it._

## 1. The runs

All three ran in **one** GitHub Actions run, [46371016303][run], on commit `62515f6`, 2026-11-30. They used the same
seed (`0x5c4c2799…`), the same `devnet` profile (§1.6: warm-up 20, `steady-1` 1 op/s, `steady-5` 5 op/s, `steady-20`
20 op/s), 8 senders, the same runner code (`npm run bench-a`) and the same runner image class (GitHub-hosted Ubuntu).
Each job ran on its own runner. Only the chain and its clock module differ.

| Ref | Chain | Job | Run name | Artifact (expires) |
|---|---|---|---|---|
| **[A1-job]** / **[A1-art]** | OP Stack devnet, L2 2151908 (L1 3151908) | `op-devnet` [141687595551][a1-job] | `devnet-20261130T071603` | `bench-a-devnet` 15358107251 (2026-12-30) |
| **[A3-job]** / **[A3-art]** | Arbitrum Nitro testnode, L2 412346 (L1 1337) | `arbitrum-local` [141687596006][a3-job] | `arbitrum-local-20261130T071341` | `bench-a-arbitrum-local` 15355228464 (2026-12-30) |
| **[A4-job]** / **[A4-art]** | Avalanche L1 (Subnet-EVM), 7311020 | `avalanche-local` [141687596073][a4-job] | `avalanche-local-20261130T070747` | `bench-a-avalanche-local` 15354653766 (2026-12-30) |

The A3 and A4 values are copied from §8.7 and §9.7, which cite the same job and artifact. The A1 values come from
the job log. The cells marked **"artifact only"** are in `bench-a-devnet`'s `summary.md` and not in the log. The
cloud sandbox can't download artifacts, so the [A1-art] cells were filled by hand from that artifact on 2026-12-23,
as §6.5, §8.7 and §9.7 were. The artifact expires on 2026-12-30.

OP Sepolia (A2, §6.5) is a public testnet run with a different profile (`op-sepolia`, 1 op/s, 100 per class, no
faults). It is not a local result and is not set beside these three.

## 2. What each clock means here (never merged)

The four columns have the same names in every CSV. Each one means what that chain defines (§7.4). **A cell in one
column is not the same event across the three chains.** Read across a row only together with this table.

| Clock | OP Stack devnet (§2) | Arbitrum testnode (§8.2) | Avalanche L1 (§9.2) |
|---|---|---|---|
| C1 | Sequencer RPC returned the tx hash | Sequencer RPC returned the tx hash | RPC node's mempool (not Avalanche's "accepted") |
| C2 | In an unsafe L2 block | In an L2 block (soft confirmation), by polling, not the feed | In the RPC node's preferred block, not yet accepted |
| C3 | L2 block is safe (batch on L1, derived by our node) | Batch in an L1 block (`SequencerBatchDelivered`) | Accepted by Snowman: final for that node |
| C4 | L2 block at or below the finalized head (L1 finality) | L1 block holding the batch is finalized | **Same event as C3, by definition** |
| Not measured | Withdrawal window (named, §2) | Full settlement / assertion confirmation (named, §8.2) | Nothing later exists |

Fairness (§7.1): OP and Arbitrum ran as rollups with Ethereum DA on a local L1. Avalanche ran as an L1 with its own
5 validators and **no parent-chain DA**. It is shown in its own column and is never presented as equivalent to a
rollup.

## 3. Side by side

Latency is in ms from `t_submit`, nearest rank, with each clock's own n. p99 is close to the max at these n (§3.1).
Every cell cites its source.

### 3.1 Sample

| | OP Stack devnet | Arbitrum testnode | Avalanche L1 |
|---|---|---|---|
| Ops / valid measured | 2061 / 2024 [A1-job] | 1806 / 1772 [A3-job] | 1960 / 1925 [A4-job] |
| Ops per steady phase (incl. planned invalid ops) | 181 / 602 / 607 [A1-job] | 181 / 602 / 607 [A3-job] | 181 / 602 / 607 [A4-job] |
| Useful ops per class (commitment / transfer / call) | 681 / 651 / 692 [A1-art] | 597 / 576 / 599 [A3-art] | 651 / 620 / 654 [A4-art] |
| Faults injected | 3 of 3: F1, F2, F3 [A1-job] | 3 of 3: F1, F2, F3 (+ F1b timing) [A3-job] | 3 of 3: F2, F5, F5b [A4-job] |

The totals differ because the fault phases run until recovery, up to 180 s (§6.2), so they hold a different number
of ops. The steady phases are the same size on all three.

### 3.2 Latency per steady phase, p50 / p95 / p99 (ms)

| Clock · phase | OP Stack devnet | Arbitrum testnode | Avalanche L1 |
|---|---|---|---|
| C1 · steady-1 | 2 / 4 / 10 [A1-art] | 108 / 241 / 255 [A3-art] | 3 / 4 / 8 [A4-art] |
| C1 · steady-5 | 2 / 3 / 7 [A1-art] | 125 / 287 / 298 [A3-art] | 2 / 5 / 9 [A4-art] |
| C1 · steady-20 | 2 / 117 / 234 [A1-art] | 225 / 507 / 657 [A3-art] | 4 / 295 / 444 [A4-art] |
| C2 · steady-1 | 3091 / 4067 / 4088 [A1-art] | 254 / 348 / 505 [A3-art] | 994 / 1887 / 1898 [A4-art] |
| C2 · steady-5 | 3102 / 4003 / 4110 [A1-art] | 252 / 433 / 496 [A3-art] | 1188 / 2086 / 2186 [A4-art] |
| C2 · steady-20 | 3118 / 4016 / 4200 [A1-art] | 391 / 859 / 1109 [A3-art] | 1380 / 2304 / 2496 [A4-art] |
| C3 · steady-1 | 35916 / 41866 / 41907 [A1-art] | 16869 / 30815 / 32813 [A3-art] | 1764 / 2751 / 2843 [A4-art] |
| C3 · steady-5 | 36049 / 41507 / 41982 [A1-art] | 19864 / 47674 / 52510 [A3-art] | 1798 / 2993 / 3100 [A4-art] |
| C3 · steady-20 | 36863 / 41642 / 42264 [A1-art] | 29655 / 42933 / 44274 [A3-art] | 1655 / 2669 / 2990 [A4-art] |
| C4 · steady-1 | 624126 / 909085 / 917085 [A1-art] | 25828 / 42803 / 45803 [A3-art] | = C3, same event, by definition |
| C4 · steady-5 | 808728 / 862927 / 867727 [A1-art] | 37852 / 77967 / 82852 [A3-art] | = C3, same event, by definition |
| C4 · steady-20 | 733316 / 746965 / 748074 [A1-art] | 52394 / 65760 / 67108 [A3-art] | = C3, same event, by definition |

Read with §2 of this memo. Avalanche's C3 is consensus acceptance on 5 validators sharing one CI runner, with no
network between them. The C3 of the two rollups is a batch on a local L1, so it depends on each batcher's posting
interval (a devnet setting: Arbitrum `max-delay` 30 s). C4 on the rollups depends on the local beacon chain's
finality. None of these is a production setting.

### 3.3 Throughput per steady phase (offered / sustained to C2, op/s; §3.3 label)

| Phase | OP Stack devnet | Arbitrum testnode | Avalanche L1 |
|---|---|---|---|
| steady-1 | 1 / 0.98, **saturated** (backlog mid / end 3 / 4) [A1-art] | 1 / 1, kept up [A3-art] | 1 / 1, kept up [A4-art] |
| steady-5 | 5 / 4.88, **saturated** (backlog mid / end 16 / 17) [A1-art] | 5 / 4.97, kept up [A3-art] | 5 / 4.97, kept up [A4-art] |
| steady-20 | 20 / 17.43, **saturated** (backlog mid / end 58 / 79) [A1-art] | 20 / 19.45, kept up (backlog at end 14) [A3-art] | 20 / 18.7, **saturated** (backlog mid / end 28 / 47) [A4-art] |
| L2 block time observed | 2 s configured (§7.6); observed 2.00 s [A1-art] | 0.48 s [A3-art] | 2.44 s [A4-art] |

"Saturated" at 20 op/s on the Avalanche L1 is a result of that local setup (§3.3: "the rate where that first happens
is the result, not a failure"). It is not a property of Avalanche in production. It is one run on one CI runner with
node-default settings. The same holds for the OP Stack devnet, whose backlog grew at all three rates (the tool's
"saturated" verdict): one run, one sequencer and one batcher on a CI runner, with block times we chose.

### 3.4 Faults (§6.3 columns; recovery from the end of the 60 s outage)

| Fault | OP Stack devnet | Arbitrum testnode | Avalanche L1 |
|---|---|---|---|
| F1 sequencer down | Injected: `op-node` (node0) stopped 07:34:27–07:35:30 UTC [A1-job]. op-geth's RPC stayed up: C1 works, C2/C3/C4 queue; 0 lost, 0 duplicated, order ok. Recovery 3.8 s / 4.1 s / 40.2 s [A1-art] | Injected: `sequencer` container stopped; it also stops the RPC. 0 lost, 0 duplicated, order ok. Recovery 6.1 s / 11.4 s / 47.0 s [A3-art] | Does not apply (no single sequencer, §9.3) |
| F1b delayed inbox during F1 | Not in A1. Forced inclusion on OP is E11 (FM-35) | One L1 `Inbox` tx, seen on L2 409.1 s after the L1 send. Timing only, not a force-inclusion delay [A3-job] | Does not apply |
| F2 RPC down | Injected: runner RPC gate closed for 60 s [A1-job]: all four clocks stop (RPC unreachable); 0 lost, 0 duplicated, order ok; recovery – / 4.1 s / 40.4 s [A1-art] | 0 lost, 0 duplicated, order ok; recovery – / 0.8 s / 36.2 s [A3-art] | 0 lost, 0 duplicated, order ok; recovery – / 2.7 s / 3.0 s [A4-art] |
| F3 DA publication down | Injected: `op-batcher` stopped 08:01:42–08:02:46 UTC [A1-job]: safe head moved 0 blocks; C1 works, C2 works (partly queued), C3/C4 queue; 0 lost, 0 duplicated, order ok; recovery – / 3.3 s / 24.3 s [A1-art] | `poster` stopped: safe head moved 0 blocks; C1/C2 work, C3/C4 queue; 0 lost; recovery – / 0.3 s / 14.0 s [A3-art] | Does not apply (no parent-chain DA) |
| F5 one validator down (1 of 5) | Does not apply (§6.1) | Not as on Avalanche (§8.3) | Blocks continued; 0 lost; recovery – / 1.8 s / 2.1 s [A4-art] |
| F5b quorum lost (2 of 5) | Does not apply | Does not apply | Acceptance stalled during the outage, resumed after; 0 lost; recovery – / 4.7 s / 5.2 s [A4-art] |

The F1 rows are **not the same experiment**. On the OP devnet only `op-node` stopped, and the RPC stayed up. On the
Arbitrum testnode, stopping the sequencer also stops the runner's RPC (§8.6). F2 is the one fault run the same way
on all three chains. F4 and F6-F9 were not run on any chain.

### 3.5 Who holds which power (from §5, §8.7, §9.7)

On all three local setups **we hold every role**, so these runs prove code and mechanism, not decentralisation.
What differs is the *kind* of power. It is listed here as text, not scored:

| Power | OP Stack | Arbitrum | Avalanche L1 |
|---|---|---|---|
| Halt the chain | The one sequencer | The one sequencer (F1) | Any > 25 % of validator weight (here 2 of 5, F5b) |
| Forced inclusion | Deposit through `OptimismPortal` on L1, within the sequencing window (E11) | Delayed inbox, then `forceInclusion` after `delayBlocks` / `delaySeconds` | None outside the L1 itself |
| Data availability | Ethereum (the local L1) | Ethereum (the local L1) | The L1's own validators |
| Rows not read on-chain in these runs | See `docs/authority-map-op-stack.md` (specs) | Upgrade executor roles, chain owners, batch poster, validator allow-list, pause, `baseStake` (§8.7) | Validator manager and proxy admin `owner()` (§9.7) |

## 4. What this memo does not show

- **No reproduction.** One run per chain, so §7.2 rules out any ranking. A second run of the same profile and
  commit, with the summary rerun from each `raw.csv`, is what §7.2 asks for first.
- **No cost comparison.** Local devnet fees are paid in devnet tokens and depend on settings we chose. §4 needs
  `MEASURED` fees plus `ASSUMPTION` lines (hosting, RPC, on-call), and the §4.2 usage levels are still marked
  `ASSUMPTION`, to be confirmed by DJ. No cost per 1,000 operations is given here.
- **No production numbers.** Each setup is one CI runner with every role held by us. Block times, batch posting
  intervals, finality and consensus parameters are each devnet's own (§7.6, §8.6, §9.6).
- **No public testnet results** for Arbitrum or Avalanche. Those would be new runs (other tickets), not part of A5.

## 5. Limits printed with this memo

All of §7.6, §8.6 and §9.6 apply. In short: local devnets on CI runners. Every role is held by us. Block times and
batch posting intervals are each devnet's own. Clocks come from polling (C2 250 ms, C3 1 s, C4 2 s, plus an RPC
round trip). Avalanche C3 = C4 by definition, and it has no parent-chain DA. The F1 runs differ between OP and
Arbitrum. F4 and F6-F9 were not run. Testnet and devnet tokens only, no value.

[run]: https://github.com/djkruitbosch/firmamint/actions/runs/46371016303
[a1-job]: https://github.com/djkruitbosch/firmamint/actions/runs/46371016303/job/141687595551
[a3-job]: https://github.com/djkruitbosch/firmamint/actions/runs/46371016303/job/141687596006
[a4-job]: https://github.com/djkruitbosch/firmamint/actions/runs/46371016303/job/141687596073
