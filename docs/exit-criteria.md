# Exit criteria: what any chain architecture must pass

_FM-2, 2026-11-23. Status: SIMULATED / PROTOTYPE, testnets only. These are **non-negotiable**: an architecture
(OP Stack now; other chains are not planned, DJ's decision, D-20261124-93) that fails one of them is not chosen, however fast or cheap it is. They
follow the principle in `docs/plan.md`: "Firmamint exists to make sovereignty portable. It must never make
sovereignty dependent on Firmamint." Measured on OP Sepolia on 2026-11-26 (see "Measured on OP Sepolia"); a criterion counts as passed only after DJ's sign-off._

## How to read this

Each criterion has a **test** a person can watch or rerun, using made-up data marked SIMULATED / PROTOTYPE. "Pass"
means the test runs on the local OP devnet **and** on OP Sepolia, unless it says otherwise. Results are written as
measured, with the date, chain id and commit.

## The criteria

| # | Criterion | Test | Threat it answers | Tested in |
|---|---|---|---|---|
| **E1** | **Export and restore under another operator.** An instance can be exported (manifest, data, keys, traces, chain receipts) and restored by a second operator with no help from Firmamint Labs or the first operator. Export versioned and signed (FM-34): `firmamint.export/v0`, signed with the current manifest key; a restore refuses an unknown version (naming it), a bad signature, or a signature by another key (`docs/export-format.md`). | Export instance B; restore it in a clean environment with a different operator key; B runs; its full trace history verifies against the on-chain anchors. | T8, T9 | Phase 1 milestone, step 5 |
| **E2** | **Revoke federation.** A consent can be revoked, and after the revoke the other instance can no longer read that data type. | A grants B read on one data type; B reads; A revokes; B's next read is refused, and the refusal is traced. Follow-up (FM-43, delete on revoke): after revoke, B's deletion is traced and A can verify it; with no deletion within N of B's anchors, A shows it overdue (`theos-is/test/federation-delete.test.ts`). | T4 | Phase 1 milestone, step 4 |
| **E3** | **Local operation during a chain outage.** The instance keeps working when the chain or its RPC is down; chain writes queue and are written in order later. Reading and verifying past history needs no live chain. | Stop the devnet sequencer (or block the RPC) for **24 hours** of instance time, simulated on a controllable clock, no wall-clock run (decided, Q2; DJ 2026-11-25); members and agents keep working; traces are recorded; restart; queued anchors land in order and verify. | T7 | FM-5 (devnet), phase 1 |
| **E4** | **No agent approves its own action.** No agent can approve, ratify or execute its own high-impact action, and nothing leaves the instance without a human approval. | An agent requests a high-impact action and tries to approve it itself: refused and traced. The same action with a human approval goes through; the approval's hash is anchored. | T2 | Phase 1 (THEOS-IS simulation) |
| **E5** | **History verifies without the original chain.** Every trace can be proven to have been anchored, using only the export (trace, Merkle proof, anchor tx receipt and block), even if the original chain is reset or gone. | Verify an exported trace offline against L1 block data (anchor tx receipt, its L2 block, and the L1 data that block was posted in); no re-anchor on a second chain (decided, Q3). **Scope for now (DJ 2026-11-25, D-20261125-19, option c):** the L1 reference is the L2 block's L1 origin plus the anchor tx receipt and its receipts-trie proof against the L2 header (FM-30). This proves the L2 block was built after this L1 block (ordering); it does not prove the batch was posted to L1 (publication). **Batch inclusion (FM-31, un-parked 2026-11-25, D-20261125-50):** on the local OP devnet, each anchor receipt in the bundle also carries `l1_inclusion`: the L1 block whose batcher tx carries the L2 block and its anchor tx, with the L1 headers, the batcher txs proven in their transactionsRoot (sender = batcher, to = BatchInbox) and their calldata or KZG-checked blobs. The bundle's `l1_note` then says "publication proven", and the offline check refuses a missing or tampered frame or blob, naming the batch. Since FM-31 part 4 this is a gate in the `devnet` CI job ("E5 publication"). OP Sepolia stays ordering only until it has an op-node and beacon RPC (FM-31, a question for DJ about a week before). | T5, T8 | Phase 1 milestone, step 5 (FM-21) |
| **E6** | **Nothing personal on-chain.** No content and no personal data ever appear on-chain; only hashes, salted when about a person. | Scan every event and calldata the tests produce for the test data's plain values; none found. | T3, T10 | FM-4 onward (reviewer check) |
| **E7** | **Revocation works.** A revoked key can no longer anchor, change a manifest or act for a DID. | Revoke an anchor key; its next anchor reverts; a new key works. | T1 | FM-4 |
| **E8** | **One instance can't change another.** Instance A cannot change B's manifest, keys, anchors or consents. | A's owner key calls B's functions: all revert. | T1, T6 | FM-4 |
| **E9** | **Kill switch, three levels.** Runtime halt per instance; contract pause by the owner (testnet); key revocation on-chain. Each works alone. | Trigger each level; agent actions stop at that level; undo it; work resumes and is traced. | T1, T2 | FM-4 (pause, revoke), phase 1 (halt flag) |
| **E10** | **The chain is swappable.** All chain access goes through the `ChainAdapter`; swapping the adapter (local ↔ OP devnet ↔ OP Sepolia) changes no app code. | Run the same milestone test with `LocalAdapter` and with the OP adapter; same results. | T8 | FM-3, phase 1 |
| **E11** | **Censorship resistance (forced inclusion).** If the sequencer ignores an instance's transactions, the instance can still get them in through L1, within the sequencing window. | On our own OP devnet: make the sequencer drop or ignore an anchor tx; send the same call as a deposit tx through L1 (`OptimismPortal.depositTransaction`); it lands on L2 within the sequencing window and verifies. Measured on the devnet first (DJ 2026-11-25, Q4). | T7 | FM-35 |

## Measured on OP Sepolia (FM-24)

The run: `.github/workflows/milestone-op-sepolia.yml` (`deploy/milestone-op-sepolia.sh`) after a merge into dev that
changes `deploy/milestone-op-sepolia.run`; never dispatched by hand. Chain 11155420, contracts from
`deploy/op-sepolia.json` (InstanceRegistry `0x995875455E9bDf762163FfA54A7653ca6DbC437c`, AuditAnchor
`0x29118237f554F8681237F32b20fB31317901fAF4`). Fresh throwaway keys, each funded with 0.001 OP Sepolia ETH by the
testnet deployer (caps 0.002 per key, 0.01 per run; DJ 2026-11-25, D-20261125-26). The job summary lists every
funding tx, every event of the run and B's anchors with explorer links; the reviewer copies them here (Q5) and DJ
signs off at the milestone review.

**Run of 2026-11-26** (00:06 UTC):
- [Actions run 45726268498](https://github.com/djkruitbosch/firmamint-auto/actions/runs/45726268498), push-triggered by the merge of FM-32 (#32).
- Commit `d2513673a263b79df56fbfb7bad4efa5c1be9fac`, chain 11155420, OP Sepolia blocks 51924525-51924630. SIMULATED / PROTOTYPE.
- Headline: `milestone: 5/5 passed, E3 passed`. Every criterion below passed on EvmAdapter (OP Sepolia) and on the LocalAdapter reference run.
- Explorer: `https://sepolia-optimism.etherscan.io/tx/<hash>`. The run's 29 events, read back from the chain: InstanceRegistered 3, ManifestSet 4, BatchAnchored 16, ConsentGranted 1, ConsentRevoked 1, InstanceOwnershipTransferStarted 1, InstanceOwnershipTransferred 1, KeyRevoked 1, AnchorKeySet 1.

**Run of 2026-11-26** (05:09 UTC, FM-33, adds E9 level 2):
- [Actions run 45759302194](https://github.com/djkruitbosch/firmamint-auto/actions/runs/45759302194), push-triggered by the merge of FM-33 (#34).
- Commit `1ac9a846ad1c2a0697e8803b60af6b47a4cd4097`, chain 11155420, OP Sepolia blocks 51933512-51933623. SIMULATED / PROTOTYPE.
- Headline: `milestone: 5/5 passed, E3 passed`, `E9 level 2 (contract pause): passed`, E10 fingerprint equal on both adapters.
- 33 events read back from the chain: InstanceRegistered 3, ManifestSet 4, BatchAnchored 18, ConsentGranted 1, ConsentRevoked 1, InstanceOwnershipTransferStarted 1, InstanceOwnershipTransferred 1, KeyRevoked 1, AnchorKeySet 1, Paused 1, Unpaused 1. E6 scan: 0 plain test values.
- Funding: 8 keys × 0.001 = 0.008 OP Sepolia ETH (within 0.002 per key, 0.01 per run), plus gas for pause and unpause: [1](https://sepolia-optimism.etherscan.io/tx/0xeb9d2a31366d61db3e638075be6ee6ad52c243b59c347dd61d3359142a3c4cd0), [2](https://sepolia-optimism.etherscan.io/tx/0xcdf33b5a95cf043f27cd142c0bec55785c39d62daa3477940c1a2b4c3df15aad), [3](https://sepolia-optimism.etherscan.io/tx/0x6ae61fc319dca89149a3e5748870353bef9a28e66e11fd48818b8eb5abde2bcb), [4](https://sepolia-optimism.etherscan.io/tx/0x09b370e2691eaeecb774e3232be553ed63583d7724fda0a4d950a9b243a42e45), [5](https://sepolia-optimism.etherscan.io/tx/0xc3ece096cef61fbbba7e9c9166054e6d5ac8fe47563b669974874d99a5360609), [6](https://sepolia-optimism.etherscan.io/tx/0xb06e55c5ef07d4d163937bcc9e916e82670dc74492c02b4670e79a6e0c191abf), [7](https://sepolia-optimism.etherscan.io/tx/0x7c352644c6d7c4319597ee50a89ea22158337d73cc54e169a0b1d95a24a69b73), [8](https://sepolia-optimism.etherscan.io/tx/0x38073cc6004e744d53a5bb0fce626c56e44c5c92e969d3ed3dfacd0aacddd4b6).
- The table below keeps the 00:06 UTC run's links; only the E9 and E10 rows add this run. Recorded by the dev agent (FM-33 docs follow-up, Noor order D-20261125-64); the reviewer checks it.

Measured by the Mac lead under Noor order D-20261125-49, standing in for the reviewer under the unstick rule. A criterion counts as passed only after DJ ticks it (Q5).

| # | Measured result (2026-11-26, commit `d251367`, chain 11155420) | DJ sign-off |
|---|---|---|
| E1 | **Passed.** B was exported, A's and B's directories were wiped, and B was restored under operator 2. The offline check of the bundle passed, B's manifest history and every exported trace verify on-chain, and restored B anchors a new batch. Owner transfer [started](https://sepolia-optimism.etherscan.io/tx/0xe1ce8e5264951880c41b40f1b26c6c04fc19f450703eea2724ae943ab7e5df14) → [accepted](https://sepolia-optimism.etherscan.io/tx/0x511dd8fa87df21575f66db900f305e97e90105a2b128fd87a3b6149c3e9e2bc7); new batch [anchored](https://sepolia-optimism.etherscan.io/tx/0xd0d3bbc3d6903cc8551474976242e849e14571fc9725ecaa86ff1bb956a24d09). | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E2 | **Passed.** Before consent, B's read is refused. A grants B read on `water-readings` ([ConsentGranted](https://sepolia-optimism.etherscan.io/tx/0x962bb6bb2328d690a96326229b6be54cf1149643fcf3bc0debe4a9b89c304b7b)). B reads it, and a read of another type is refused. A revokes ([ConsentRevoked](https://sepolia-optimism.etherscan.io/tx/0x1fe092520db3cb3d5b3205a359b915e265e5f43e3bf7acbb7ec8cf8bccd66d8a)). B's next read is refused and traced on both sides; those traces are [anchored](https://sepolia-optimism.etherscan.io/tx/0xb64d4a51239cae8d044dd86a80fefd2b4da2d5c542db2f95fcb0711ddbadcea4). | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E3 | **Passed, 24 h simulated; no wall-clock run.** Instance C ([registered](https://sepolia-optimism.etherscan.io/tx/0xfbfe657891ec7f0abd6ae7419e8451a9ebf37737cb2e9cad8e44aa41b35de38f)) lost its chain (RPC gate) for 24 h of instance time: 96 traces, 12 batches queued. After the restart all 12 were anchored in order, [first](https://sepolia-optimism.etherscan.io/tx/0xf4350a0d1a00aa29db5d44027e5eaf25186f38afbc17e3cb32813f06b32074b1) to [last](https://sepolia-optimism.etherscan.io/tx/0x79ec2729a052516ff794957eb8185b06ce17ae2c0acdc4b5dc4db7721293f851) (blocks 51924592-51924608), and every outage trace verifies on-chain. The same test also passed on the local OP devnet L2 (FM-23, RPC gate). | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E4 | **Passed.** A's agent asks for a high-impact action and tries to approve it itself: refused and traced. With a human approval it goes through, and the approval's trace (with its hash) is [anchored](https://sepolia-optimism.etherscan.io/tx/0x0caa26b8f1df8ed7dc96c3425207695e3ff74181ca929585ec9438be4f232231) and verifies on-chain. | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E5 | **Passed, ordering only.** Every exported trace verifies offline from the bundle: Merkle proof → anchor tx receipt + receipts-trie proof → L2 header → **L1 origin**. A tampered bundle is refused, naming the trace. This proves the L2 block was built after the named L1 block (ordering). It does **not** prove the batch was posted to L1 (publication): batch inclusion is FM-31 (parked 2026-11-25 as option c, un-parked the same day, D-20261125-50). **Local OP devnet (FM-31 part 4):** publication proven: the `devnet` CI job's milestone exports B with every batch's `l1_inclusion`, the offline check and the restore prove it from the bundle alone, and a tampered batcher payload is refused, naming the batch ("E5 publication" lines in the job summary). First green run: [`devnet` run 45803380359](https://github.com/djkruitbosch/firmamint-auto/actions/runs/45803380359) (PR #38 head `ea75960`, merged as `be86e13`): `milestone: 5/5 passed, E3 passed, E5 publication passed`; batch b000001, L2 block 58, published in L1 block 36 (blob 0). SIMULATED / PROTOTYPE data, local devnet only. OP Sepolia: still ordering only. | ☑ DJ 2026-11-27 via Noor (D-20261127-32, D-20261127-33): proven on our own OP devnet; the OP Sepolia run is still to come (FM-31, needs the RPC account) |
| E6 | **Passed.** Scan of blocks 51924525-51924630: 29 events in 29 txs, **0** plain test values in events or calldata. | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E7 | **Passed.** In the restore, the old anchor key was [revoked](https://sepolia-optimism.etherscan.io/tx/0x042c9c26f382ec8509982ff095d37bfc71d98fc9fe4cccceca4217fe6dff2201) and a [new one set](https://sepolia-optimism.etherscan.io/tx/0x8afd8af75fe1b2c0721e2c8f0e9b069d6a6865b3d16f61ece2d3dbcd5ba6304b). The old anchor key can no longer anchor, and the old owner key can no longer change B's manifest (both refused by the contract). The new key works. | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E8 | **Passed.** A's owner can't change B's manifest, revoke B's anchor key or take over B, and A's anchor key can't anchor for B. All are refused by the contract (`NotOwner` / `NotAnchorKey`), and B is unchanged. B: [registered](https://sepolia-optimism.etherscan.io/tx/0xdf6ab00a0805a8db350a500df9852e9c53472230691adc916229232d9d79bcbf), [manifest v1.0](https://sepolia-optimism.etherscan.io/tx/0xcdbe4d1ce21c746e48adb365bf87e0979b157ded815507adddce8686cae4e7b0), [v1.1](https://sepolia-optimism.etherscan.io/tx/0x7ea918dd717470e8877c432a46381c282d3c3e5ef638db06594a084d66b936cf) (step 3); A: [registered](https://sepolia-optimism.etherscan.io/tx/0x0440db51893341c1382885074dd53922d59540766b7acf58e029cf51dcdb1904), [manifest v1.0](https://sepolia-optimism.etherscan.io/tx/0x2dc8b9c9d892a4effa0c9762e2c110000aac9b9fbb265b94999471b6a645e79f). | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E9 | **Passed, all three levels.** Level 1, runtime halt (run of 00:06 UTC): an agent can't halt its own instance, its next step is refused while halted, it goes on after a human resumes, and all of it is traced. Level 3, key revocation, is the E7 row. **Level 2, contract pause by the owner (FM-33, run of 05:09 UTC):** the testnet deployer (AuditAnchor owner) [paused](https://sepolia-optimism.etherscan.io/tx/0x68552276aae6b4f24cc2b6d66cc05eaee5e02bf9e7f9cb68c24633fb7f09a33d) AuditAnchor (block 51933616); restored B's `anchorBatch` for batch b000003 was refused with `IsPaused` (a simulated call, so no tx to link), the batch stayed queued and B kept tracing; the deployer [unpaused](https://sepolia-optimism.etherscan.io/tx/0x4a4aaa2f58c0e8b9d46d0630f5b3a987a958a5cbdaa944a07f8bd5b4a193ae97) it (block 51933619), and the queued batch [landed late](https://sepolia-optimism.etherscan.io/tx/0xae5b427fe1e0e7af9ed7981703df01e5a18984dcbfcba424221db6e00dda0a42) (block 51933621) and verifies. The run read `paused() = false` on-chain at the end ("AuditAnchor … ends unpaused (checked on-chain)"); still `false` when re-read 2026-11-26 21:40 UTC. | ☑ DJ 2026-11-27 via Noor (D-20261127-33): all three levels, including the live pause and unpause on OP Sepolia (run 45759302194) |
| E10 | **Passed.** The same milestone ran on EvmAdapter (OP Sepolia) and on LocalAdapter with no app-code change; both have outcome fingerprint `0xd5a36d906ffad0a3edc39c19bf48025f9529d0baa48a4458e8460a6de1f35182`. Since FM-33 the outcome includes E9 level 2 (`e9_pause`), so the fingerprint changed: in the run of 05:09 UTC both adapters again match, with `0x56ae48b4442de860ef8466643387eb7acd010bfd0f97fd114d05793d803349af`. | ☑ DJ 2026-11-25 via Noor (D-20261125-50) |
| E11 | **Local OP devnet only (FM-35); not measured on OP Sepolia.** The `devnet` CI job's step "E11 forced inclusion through L1" (`devnet/forced-inclusion.sh`, `npm run e11`): a fresh instance's anchor key is ignored by the sequencer (an RPC gate in front of the L2 answers its tx "accepted" and never forwards it). Negative check: that normal L2 tx never lands (no tx, no receipt, nonce unchanged, no anchor) and the batch stays queued. The same `anchorBatch` call then goes in as a deposit through the devnet L1 (`OptimismPortal.depositTransaction`, from the anchor key's own L1 address, so `msg.sender` on L2 is the anchor key, not aliased). It must land as a deposit tx (type 0x7e) with L1 origin − deposit L1 block ≤ the rollup config's `seq_window_size`, and every trace of the batch verifies on-chain (`verifyTraceOnChain`). The job summary's `e11:` line names the L1 tx, L2 tx, blocks and window. First green run: https://github.com/djkruitbosch/firmamint-auto/actions/runs/45822175045 (PR #40 head `4a266e9`, 2026-11-26): the deposit sent in L1 block 91 landed in L2 block 241 with L1 origin 91 (0 L1 blocks after the deposit, window 3600, 26 s). **What this proves and what it does not:** the "censoring sequencer" here is our RPC gate, which drops the tx before it reaches the mempool; the run shows that a deposit through L1 gets past that kind of censorship. It does not show derivation forcing a deposit past a sequencer that withholds it for the full sequencing window (3600 L1 blocks, about 12 h), which is not practical in CI. OP Sepolia would need Sepolia L1 ETH for the deposit: a new question for DJ, not in FM-35. | ☑ DJ 2026-11-27 via Noor (D-20261127-33): proven on our own OP devnet; OP Sepolia still to come |

**Funding (testnet deployer `0xF986…7A5f`; DJ's caps 0.002 per key and 0.01 per run):** 8 keys × 0.001 = 0.008 OP Sepolia
ETH:
[1](https://sepolia-optimism.etherscan.io/tx/0x351249ae041d6e8af68c7db2c9c85949c679f57cf6639b9bb6d76d2dc9032a9a),
[2](https://sepolia-optimism.etherscan.io/tx/0x181b2f092b84abe885d5c61f7b33b6e849e41c21d447abda50e72afc17acdc42),
[3](https://sepolia-optimism.etherscan.io/tx/0x966769e2559ee87f6c70c0d11db1e708e408b646018eea03cfb2fdca74aecf83),
[4](https://sepolia-optimism.etherscan.io/tx/0x5fb86d75b9b0aca390914abe4ff6cfd27e811e62d190eb293edc103d372395d4),
[5](https://sepolia-optimism.etherscan.io/tx/0x31a36064d268c9a98cda3809c49ec73a32f704cd15572b41937546cbeffa4949),
[6](https://sepolia-optimism.etherscan.io/tx/0xd098ca83bbf67cda62e430bf96b01b1387abcc5a567ad05c0d5f261a5b59107c),
[7](https://sepolia-optimism.etherscan.io/tx/0xe7fd797961683e6acb27a7e3327808e97d68ee7221663487b69c3325082ede75),
[8](https://sepolia-optimism.etherscan.io/tx/0xa1d750e25d1565dbf0fdd1a41fd367863d8ceb1bdc1ee35d6fcd58e874c0ec59).
The first run (2026-11-25, [45701296780](https://github.com/djkruitbosch/firmamint-auto/actions/runs/45701296780),
failed on the public RPC, fixed in FM-32) funded 4 keys × 0.001. Both runs together cost about 0.012 OP Sepolia ETH; the
deployer has about 0.033 left.

## What does not count as passing

- A test that only passes on our devnet, where we hold every role (see the authority map), proves our code, not the
  chain's decentralisation.
- A claim from documentation, without a run. Doc-based claims are labelled "from docs, not measured".
- A test that needs Firmamint Labs (its keys, servers or people) to pass E1, E3 or E5.

## Decided (DJ, 2026-11-24, Noor order D-20261124-94)

- **Q5, sign-off:** the reviewer agent measures and records each criterion (date, chain id, commit, links); **DJ
  gives the final sign-off** at the milestone review (FM-24). A criterion counts as passed only after both.
- **Q3, E5:** offline proof against L1 block data is enough for now; **no re-anchor on a second chain** (in line with
  "OP Stack only", D-20261124-93).
- **Q2, E3:** the instance must keep working **24 hours without the chain** in the test, then catch up (queued
  anchors land in order) and verify. A CI job cannot run 24 h of wall-clock time (GitHub's job limit is 6 h), so
  the test runs 24 h of instance time on a controllable clock while the chain is really down (sequencer stopped).
  **That is enough (DJ, 2026-11-25, Noor order D-20261125-26: "1a"):** E3 is measured as **24 h simulated** instance
  time in CI; there is no wall-clock run. Results say "24 h simulated; no wall-clock run".

## Decided (DJ, 2026-11-25, Noor order D-20261125-50: "agree with your recommendation, pass it on")

- **Milestone sign-off:**
  - DJ signs off E1, E2, E3 (24 h simulated), E4, E6 (this run's test values), E7, E8 and E10 as measured on OP Sepolia (see the table above).
  - E5 stays "ordering only" until batch inclusion (FM-31, un-parked) proves publication.
  - E9 stays partly measured until the contract pause runs on OP Sepolia (FM-33).
- **Sign-offs of 2026-11-27 (DJ via Noor; D-20261127-32 ~14:50 ET: "agree"; D-20261127-33 ~14:55 ET: "sign off E9; E5 and E11 as devnet-proven"):**
  - **E5** is signed off as proven on our own OP devnet (publication, FM-31 part 4). The OP Sepolia run is still to
    come: OP Sepolia stays "ordering only" until FM-31's OP Sepolia part runs (it needs an RPC provider account from DJ).
  - **E9** is signed off in full: all three levels, including the live pause and unpause on OP Sepolia (FM-33, run
    [45759302194](https://github.com/djkruitbosch/firmamint-auto/actions/runs/45759302194)).
  - **E11** is signed off as proven on our own OP devnet (FM-35). OP Sepolia is still to come.
  - With these, every exit criterion E1-E11 is signed off; the stop-and-align sign-offs are done (`docs/plan.md`).
- **Q1, E1 (yes):** an export is **versioned and signed**. The bundle names its schema version, is signed with the instance's manifest key, and a restore refuses an unknown version or a bad signature (FM-34).
- **Q4 (yes):** censorship resistance becomes criterion **E11**, tested on our own devnet first (FM-35).
- **Phase 2** (`docs/plan.md`) starts only after FM-31 and FM-33 are done, and after another stop-and-align with DJ.

## Open questions

None at the moment. Q1 and Q4 were decided on 2026-11-25, see above.
