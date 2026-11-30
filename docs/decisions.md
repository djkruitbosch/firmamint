# Decision notes

Short engineering decisions for the build ground. Testnets only; SIMULATED / PROTOTYPE. Not a chain selection.

## 2026-11-23 · FM-4: custom contracts, not the Ethereum Attestation Service (EAS), for now

**Decision.** The on-chain part is two small custom contracts in `contracts/src/`: `InstanceRegistry` (instances,
manifest hash + version, rollback points, DIDs with controller keys, key revocation, federation consents) and
`AuditAnchor` (one Merkle root per batch of traces, posted by the instance's anchor key; owner pause).

**Why not EAS yet.**
- *Authorization is the point.* The rules we must prove are about who may write what: only the instance owner sets
  its manifest and consents, only its (unrevoked) anchor key posts anchors, the owner key and the anchor key are
  separate, one instance can never change another's state. In EAS anyone can attest to any schema; enforcing these
  rules needs a resolver contract per schema, i.e. the same custom code plus the EAS dependency.
- *Same contract on every chain.* EAS is predeployed on OP Stack chains (OP Sepolia), but not on a fresh local OP
  devnet, nor necessarily at the same address on other chains (none planned: OP Stack only, D-20261124-93). Our own
  contracts deploy the same way everywhere (local devnet and OP Sepolia alike).
- *Small and auditable.* Two contracts, no proxy, no tokens, no value, no external imports; the threat model and the
  authority map (FM-2) can name every function and who may call it.
- *Exit.* An instance's history must verify without Firmamint (docs/plan.md principle). The Merkle rules are the
  same as `theos-is/src/merkle.ts` (sha256, 0x00 leaf / 0x01 node prefixes, sorted pairs), so a verifier needs only
  the trace, its proof and the root read from any node of the chain.

**Revisit when** we want third parties to read our attestations with standard tooling (EAS explorers, indexers), or
when DIDs need to interoperate with other registries. The ChainAdapter seam (FM-3) means the THEOS-IS side does not
change if the contracts are swapped for EAS schemas + resolvers later.

**On-chain data.** Hashes and ids only: the instance id, DID, manifest, version label and data type are bytes32
(the adapter hashes the off-chain string, e.g. `keccak256("did:firma:<uuid>")`); never content or personal data.

**Known limit.** `AuditAnchor.verifyTrace` takes a leaf hash. With sorted pairs, an inner node and a shorter proof
also reach the root, so a verifier must compute the leaf from the trace itself (as `theos-is` `traceLeaf` does);
a bare leaf hash from someone else proves nothing about a trace.

## 2026-11-30 · FM-43: no Verifiable Credentials for federated data, for now

**Question.** Could data shared between instances travel as a W3C Verifiable Credential with a revocation status
(for example a Bitstring Status List), and would that add anything over the on-chain consent?

**Answer.** Not now; it stays an option.
- *Inside the federation (A → B) it adds nothing for deletion.* A status list, like `ConsentRevoked`, stops future
  verification; it can't recall a copy B already holds. It would also be a second source of truth beside the
  on-chain consent. Deletion of held copies is covered by delete on revoke (FM-43, `docs/threat-model.md` T4 note):
  a traced, anchored and verifiable deletion, not an enforced one.
- *It helps only outside the federation:* when B (or a person) shows the data to a third party who must check, offline
  and without being an instance, that it is still valid.
- *If that is ever wanted,* the credential's `credentialStatus` should point at the on-chain consent (the instance
  ids and data type the registry already holds), not at a separate status list.

**Revisit when** shared data must be presented to parties outside the federation.
