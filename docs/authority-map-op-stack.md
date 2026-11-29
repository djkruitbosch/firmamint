# Authority map: OP Stack (local devnet and OP Sepolia)

_FM-2, 2026-11-23. Status: SIMULATED / PROTOTYPE work on testnets. Every OP Stack claim below is **from the OP Stack
specs, not measured**, pinned to [`ethereum-optimism/specs@81d5093`][specs] (2026-11-23). If a later spec changes a
role, this page must be updated, not assumed._

## Why this page

THEOS-IS will put five kinds of records on an OP Stack L2 (DIDs and keys, manifest hashes, audit anchors, approval
hashes, federation consents; see `docs/threat-model.md`). This page lists **who, other than us, can change what the
chain does**, and what that would mean for those records. It answers phase 0's question: what happens to an
instance if the chain's operators misbehave or disappear?

## The roles (standard OP Stack configuration)

| Role | What it can do (from the specs) | On our local devnet | On OP Sepolia |
|---|---|---|---|
| **Sequencer** (and its Unsafe Block Signer) | Orders L2 transactions and produces blocks; can delay or leave out transactions sent to it. ([overview][overview], [system config: unsafe block signer][unsafe-signer]) | Us (one devnet key) | Not us (the chain's operator) |
| **Batcher** (`batcherHash`) | Posts L2 transaction data to L1; the chain is only "safe" once that data is on L1. ([batcher][batcher], [derivation][derivation]) | Us | Not us |
| **SystemConfig owner** | Changes fee parameters (`baseFeeScalar`, `blobBaseFeeScalar`, operator fee), the L2 gas limit and the batcher address. ([system config][system-config], [configurability][configurability]) | Us | Not us |
| **Proxy Admin Owner** | Upgrades the chain's L1 contracts (portal, bridge, system config, dispute games), i.e. can change the rules. ([stage-1: Proxy Admin Owner][stage1]) | Us | Not us |
| **Guardian** (and optional Pause Deputy) | Pauses withdrawals (expires after 3 months, chainable to 6 in the standard config); sets the respected dispute game type; blacklists dispute games; retires all earlier games. ([stage-1: Guardian, Pause Mechanism][stage1], [superchain config][superchain-config], [anchor state registry][asr]) | Us | Not us |
| **Proposer / Challenger** | Propose and dispute L2 output roots; only gatekept when the respected game type is permissioned. ([configurability: service roles][configurability], [fault proofs][fault-proof]) | Us | Not us |
| **Node software / network upgrades** | Hardforks activate at a set timestamp; nodes that don't upgrade fall out of consensus. ([superchain upgrades][upgrades]) | Pinned by us | Chosen by the operator |

## What each power means for our five record types

| Power | Effect on THEOS-IS records | Severity for us |
|---|---|---|
| **Halt** (sequencer stops) | New anchors, key revocations and consent changes can't be written. Already-written records stay readable from any node. An instance must keep running locally and queue writes (exit criterion E3). | High for revocation (a stolen key stays valid until written), low for history |
| **Censor** (sequencer skips our txs) | Same as halt for us, but selective. The spec says an L1 deposit through the `OptimismPortal` must be included within the **sequencing window** (3,600 L1 blocks ≈ 12 h in the standard config). ([overview: sequencing window][seq-window], [configurability: sequencing window][seq-window-cfg], [deposits][deposits]) | Medium: a forced-inclusion path exists, but costs L1 gas and up to ~12 h. On a testnet we only document it; FM-5 may try it on the devnet. |
| **Change fees / gas limit** | Anchoring becomes expensive or doesn't fit. No value on testnets, so for us it means "writes fail", not "money lost". | Low on testnet; a cost question later |
| **Upgrade contracts / hardfork** | The L2's rules can change under us; our own contracts on L2 are not upgraded by them, but how L2 state is proven to L1 can be. | Medium: our records stay, but their L1-backed guarantee is only as strong as the current rules |
| **Invalidate state** (blacklist / retire games, change respected game type) | Changes which L2 output roots L1 treats as valid for **withdrawals**. It does not delete L2 transactions or our events. | Low for us (we don't withdraw value); worth knowing for "proof to L1" claims |
| **Pause** | Stops withdrawals to L1. Does not stop L2 blocks. | Low for us |
| **Operator disappears** (OP Sepolia shut down or reset) | Testnets can be reset or retired; our anchors would be gone from the live chain. | **High**: anchors must be re-verifiable from an export (block headers, receipts, proofs) and re-anchorable on another chain (exit criteria E1, E5) |

## What this means for the design

1. **The chain is a witness, not the store.** Every record we anchor must also be kept off-chain by the instance,
   with enough proof (tx hash, block number, receipt, Merkle proof) to show it existed even if the chain is gone.
2. **Nothing in an instance waits on the chain to act.** Writes are queued and retried; reading history never needs a
   live RPC (exit criterion E3).
3. **Key revocation is the time-critical write.** Until a revocation is on-chain, verifiers can't know of it. The
   instance must also publish revocations off-chain to its federation partners (threat model T1).
4. **Our own contracts carry our own authority.** `InstanceRegistry` and `AuditAnchor` (FM-4) have an owner and a
   pause; that authority must be listed the same way as the operator's (FM-4 adds it to this map).
5. **On our devnet we hold every role.** Devnet results prove our code, not the decentralisation of an OP chain.

## Open questions

- Q1. Which roles does OP Sepolia actually assign, and to whom? Read on-chain (SystemConfig, ProxyAdmin, Guardian
  addresses) in FM-5, rather than assume; this page then records what was **measured**.
- Q2. Does forced inclusion through the `OptimismPortal` work on our devnet end to end, and how long does it take?
  (Candidate test for FM-5.)
- Q3. Do we need anchors on L1 (Sepolia) as well as on the L2, so that a reset of the L2 doesn't lose them?
- Q4. Should our own contracts have a pause at all later on? (Open decision in `docs/plan.md`, guardrails.)
- Q5. How do the same roles look on other chains? Not planned: OP Stack only until DJ says otherwise
  (D-20261124-93).

[specs]: https://github.com/ethereum-optimism/specs/tree/81d5093b8636112365ebad826f746716008ce3f9/specs
[overview]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/overview.md
[seq-window]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/overview.md#epochs-and-the-sequencing-window
[seq-window-cfg]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/configurability.md#sequencing-window-size
[deposits]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/deposits.md
[derivation]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/derivation.md
[batcher]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/batcher.md
[system-config]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/system-config.md
[unsafe-signer]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/system-config.md#unsafe-block-signer
[configurability]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/configurability.md
[stage1]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/stage-1.md
[superchain-config]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/superchain-config.md
[asr]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/fault-proof/stage-one/anchor-state-registry.md
[fault-proof]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/fault-proof/index.md
[upgrades]: https://github.com/ethereum-optimism/specs/blob/81d5093b8636112365ebad826f746716008ce3f9/specs/protocol/superchain-upgrades.md
