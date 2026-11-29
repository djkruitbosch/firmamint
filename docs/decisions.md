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
