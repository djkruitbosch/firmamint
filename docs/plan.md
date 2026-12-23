# What we build first: OP Stack proof with THEOS-IS seams

_DJ, 23 Nov 2026. Condensed from DJ's chain-proof plan (23 Nov) and THEOS chain plan (21 Nov). Status: proposed
engineering work on testnets; not a chain selection, not deployed software._

## Principle

"Firmamint exists to make sovereignty portable. It must never make sovereignty dependent on Firmamint." Evidence
over claims. OP Stack is built "all the way" first (DJ, 23 Nov 2026); everything sits behind a chain adapter.
**OP Stack, Arbitrum and Avalanche, testnets only** (DJ, 23 Dec 2026, D-20261223-10, FM-49; lifts the 24 Nov 2026
"OP Stack only" rule, D-20261124-93): the same contracts and milestone harness may run on OP Sepolia, Arbitrum
Sepolia (421614) and Avalanche Fuji (43113), behind the same chain adapter. The workstream A comparison names no
winner; a chain choice stays DJ's decision.

## On-chain vs off-chain

| On-chain (testnet only) | Off-chain (each instance's own storage) |
|---|---|
| Identity: DID → controller key per person/agent; rotation and revocation events | Profiles, names, any personal data |
| Instance manifest: hash + version of each instance's signed manifest; rollback points | The manifest, workflows, configuration |
| Audit anchors: one Merkle root per batch of trace events; each trace keeps `firmamint_attestation_id` (batch + proof) | The traces (INSERT-only) |
| Approvals: hash of each human approval and governance ratification | The content approved |
| Federation consents: instance A grants/revokes B access to one data type | The shared data itself |
| _Not now:_ payments, escrow, wallets with value, tithe routing, reputation, sequencer enforcement | Policy scoring, human-approval queue, drift detection |

Rule: no content and no personal data on-chain, ever; only hashes (salted when about a person).

## THEOS v1.7.2 seams to keep (from its §14)

- Chain access only through interfaces (`AgentRegistry`, `TraceSource`); never direct chain calls in app code.
- DID format `did:firma:{uuid}`, compatible with `did:firma:{chain_id}:{on_chain_id}`.
- Columns present from day one, null until used: `ext_did` (users), `firmamint_attestation_id` (traces),
  `settlemint_shard_id` (users).
- INSERT-only trace table; one write path for humans and agents.

## Guardrails

- Testnets only (Anvil, the local devnets, Sepolia, OP Sepolia, Arbitrum Sepolia, Avalanche Fuji); never a mainnet;
  no value beyond testnet faucets; no FIRMA/FIG.
- Synthetic data only, marked SIMULATED / PROTOTYPE.
- A policy gate before every agent action; human approval for anything that leaves an instance; no agent approves its
  own high-impact action.
- Kill switch, three levels: runtime halt flag per instance; contract pause by the owner (testnet; whether a pause may
  exist later is an open decision); key revocation on-chain.
- One anchor key per instance that can only write anchors; admin keys separate.

## Phases (the first two are what this repo builds now)

- **Phase 0, frame:** threat model, non-negotiable exit criteria, authority map for OP Stack (who can halt, censor,
  upgrade, change fees; what if Firmamint Labs disappears). Canonical mock contracts: manifest, trace/event, DID,
  chain adapter.
- **Phase 1, OP Stack all the way:** contracts on Anvil → a local OP Stack devnet → OP Sepolia; the THEOS-IS
  simulation "two instances, one exit": two isolated synthetic Settlemints, signed manifests, human approval,
  INSERT-only traces anchored on-chain, one federation consent granted and revoked, export and restore under a second
  operator, verified against the chain.
- **After the milestone: stop and align.** No next phase is planned. When "two instances, one exit" passes on OP
  Sepolia, the reviewer writes a review for DJ (what works, what is proven, open risks, proposed next steps), and DJ
  and Noor decide what comes next (D-20261124-93). Other chains are not planned.
  **Status (27 Nov 2026, D-20261127-33):** sign-offs done 27 Nov (all exit criteria E1-E11; E5 and E11 as proven on
  our own OP devnet, OP Sepolia still to come). The next milestone is to be chosen after DJ's Firma call. Nothing new
  starts until then.

## First milestone ("two instances, one exit")

1. Two instances, each with its own storage, keys, signed manifest (hash on-chain) and one simulated agent.
2. Each agent's actions pass the policy gate and the human-approval gate; every action is traced and anchored.
3. Instance B upgrades its manifest to v1.1 while A stays on v1.0; both versions are visible on-chain.
4. A grants B read access to one data type (consent on-chain), then revokes it.
5. Export B (manifest, data, keys) and restore it elsewhere; its trace history verifies against the on-chain anchors
   and it runs without A.
