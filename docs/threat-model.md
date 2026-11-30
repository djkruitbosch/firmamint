# Threat model: one THEOS-IS instance and the chain

_FM-2, 2026-11-23. Status: SIMULATED / PROTOTYPE, testnets only. This is a first frame for phase 0, written from the
design in `docs/plan.md`; nothing here is measured yet. Claims about the OP Stack itself are in
`docs/authority-map-op-stack.md`, each linked to its spec page._

## Scope

One THEOS-IS instance (a "Settlemint": its own storage, keys, signed manifest, agents and people), its link to an
OP Stack L2 (local devnet or OP Sepolia), and its federation with a second instance. Out of scope for now: payments,
tokens with value, bridges, front-end and hosting security.

## Assets

| Asset | Where it lives | Why it matters |
|---|---|---|
| Personal and community data | Off-chain, instance storage only | Must never leave the instance without consent; never on-chain |
| Signed instance manifest (workflows, policy, config) | Off-chain; its **hash + version** on-chain | Defines what the instance and its agents may do |
| Trace history (INSERT-only) | Off-chain; **Merkle root per batch** on-chain | The evidence of what happened, by human or agent |
| Keys: owner/admin, anchor key, DID controller keys | Instance key store (testnet keys only) | Whoever holds them can speak for the instance or person |
| Human approvals and ratifications | Off-chain; **hash** on-chain | Proof that a person, not an agent, approved |
| Federation consents | **On-chain** grant/revoke events; shared data off-chain | Decide what another instance may read |

## The five on-chain record types

1. **Identity:** DID → controller key; rotation and revocation events.
2. **Manifest:** hash + version of each signed manifest; rollback points.
3. **Audit anchors:** one Merkle root per batch of traces (batch id, count).
4. **Approvals:** hash of each human approval or governance ratification (salted when about a person).
5. **Federation consents:** instance A grants or revokes B access to one data type.

Rule: hashes only. No content and no personal data on-chain, ever.

## Actors

- **Members** of the instance (people), and its **stewards** (admins who hold the owner key).
- **Agents** acting for the instance; they act only through the policy gate and, for anything that leaves the
  instance or is high-impact, after human approval.
- **A federated instance** (B), trusted only for what A consented to.
- **Firmamint Labs** as software supplier and possible operator.
- **The chain's operators** (sequencer, upgraders, guardian; see the authority map).
- **Outsiders:** anyone who can read the public chain or send it transactions.

## Trust boundaries

1. Person ↔ instance (sign-in, approvals).
2. Agent ↔ policy gate ↔ instance data (agents never write around the gate).
3. Instance ↔ chain adapter ↔ L2 (the only path to the chain; `ChainAdapter`, FM-3).
4. Instance A ↔ instance B (federation; only consented data types).
5. Instance ↔ Firmamint Labs (updates, hosting; must be replaceable).

## Threats and planned answers

| # | Threat | What could go wrong | Planned answer (to be tested) |
|---|---|---|---|
| T1 | **Key compromise** (owner, anchor or DID key) | Attacker changes the manifest, posts false anchors or speaks as a person | Separate keys per role; anchor key can **only** anchor; on-chain revocation (`revokeKey`) plus off-chain notice to partners; owner can pause our contracts (testnet). Gap: a revocation is unknown until written (authority map: halt/censor). |
| T2 | **Agent misuse** (prompt injection, bug, over-reach) | Agent acts beyond its manifest, approves its own action, leaks data | Policy gate before every action; human approval for anything leaving the instance; **no agent approves its own high-impact action**; every action traced and anchored; runtime halt flag per instance. |
| T3 | **Data leakage on-chain** | Content or personal data ends up public and permanent | Only hashes on-chain; salted hashes for anything about a person; reviewer checks every contract and adapter call; test data only, marked SIMULATED / PROTOTYPE. |
| T4 | **Data leakage through federation** | B reads more than consented, or keeps reading after revoke | Consent per data type, on-chain grant/revoke; B checks consent before each read; revoke is tested end to end (exit criterion E2). Copies B already holds: delete on revoke (FM-43, note below). |
| T5 | **Trace tampering** | History is edited or deleted after the fact | INSERT-only traces; Merkle root per batch on-chain; each trace keeps `firmamint_attestation_id` (batch + proof) and can be verified independently. |
| T6 | **Manifest swap or rollback** | Instance silently runs a different or older manifest | Manifest is signed; its hash + version on-chain; rollback points explicit; mismatch blocks agent actions. |
| T7 | **Chain halt or censorship** | Revocations, anchors and consent changes can't be written | Instance runs locally and queues chain writes (exit criterion E3); forced inclusion via L1 documented in the authority map. |
| T8 | **Chain operator changes the rules or resets the chain** | Anchors vanish (testnet reset) or their guarantees weaken (upgrade) | Chain is a witness, not the store: instance keeps receipts and proofs off-chain; anchors can be re-posted elsewhere (exit criteria E1, E5). |
| T9 | **Operator disappearance** (Firmamint Labs or a host) | Instance can't run, update or prove its history | Export manifest, data, keys and traces; restore under another operator; verify history against the chain (exit criterion E1). |
| T10 | **Linking people across instances** | Same hash or DID used in two instances reveals a person | Per-instance salts; DIDs are random UUIDs (`did:firma:{uuid}`); no shared identifiers unless consented. |

### T4 note: delete on revoke is auditable compliance, not enforcement (FM-43)

A revoke stops future reads. For the copies B already received, A's manifest (schema v1) can ask, per data type,
`on_revoke: "delete-received"` with `delete_within_anchors: N`. A grants such a type only to an instance whose
on-chain manifest declares that it honours the rule. After the revoke, B deletes the copies it received under that
consent and anchors a `federated-delete` trace. The trace subject is the hash of a deletion statement that holds only
ids and hashes: the consent id, the data type, the hashes of the deleted records, their count and the revoke block.
A checks that statement against B's anchored root and B's on-chain manifest key. It also checks that it covers every
record hash A served under the consent. If no valid deletion is anchored within N of B's anchors after the revoke,
A writes `federated-delete-overdue`.

This is **not enforcement**. Nothing can stop B from keeping a copy outside the instance (an export, a screenshot,
another system). The trace proves that B's instance deleted its stored copies; the overdue row makes a missing
deletion visible. That is the same limit as a revoked verifiable credential: revocation stops future verification,
not a copy already taken. Not carried over by an export / restore (FM-21), like the in-memory grants: the served
hashes, owed deletions and the receiver's held-copy index.

## Open questions

- Q1. Which key holds DID control for a person: the person's own device, or the instance on their behalf? (Affects T1
  and T10.)
- Q2. How fast must a revocation reach partners when the chain is halted? Is an off-chain signed revocation enough?
- Q3. Do approval hashes need a timestamp from the chain, or is the batch anchor enough?
- Q4. Who holds the owner key of our contracts on a real deployment, and is a pause allowed there at all?
- Q5. What is the minimum export that proves history without the original chain (headers, receipts, proofs)?
