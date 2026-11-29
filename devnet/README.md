# Local OP Stack devnet (FM-5)

SIMULATED / PROTOTYPE. Testnet only, no value. A local L1 (geth + lighthouse, chain id **3151908**) and an OP Stack
L2 (op-geth + op-node, chain id **2151908**) in one kurtosis enclave, from `ethpandaops/optimism-package` **1.4.0**
with kurtosis CLI **1.8.1** (pinned in `env.sh`). Both chain ids are on the allow-list in `scripts/check_networks.py`.

| Command | What |
|---|---|
| `bash devnet/up.sh` | Install kurtosis if missing, start the enclave, check and print both chain ids and RPC URLs. |
| `bash devnet/deploy.sh` | Deploy `InstanceRegistry` + `AuditAnchor` (`contracts/script/Deploy.s.sol`) to the L2, run the smoke test (one SIMULATED instance registered, one SIMULATED batch anchored), check both events, write `deploy/devnet.json`. |
| `bash devnet/l1-inclusion.sh` | FM-31 part 2 (reads only): find the L1 block whose batcher data (calldata or blob, via op-node, the L1 RPC and the beacon API) published the newest anchor's L2 block, and check it from the kept payloads. `devnet/milestone.sh` runs it at the end (informational until part 4). |
| `bash devnet/forced-inclusion.sh` | FM-35, E11 (censorship resistance): the sequencer (an RPC gate) ignores a fresh instance's anchor key; its normal L2 anchor tx must not land; the same `anchorBatch` call goes in as a deposit through the devnet L1 (`OptimismPortal.depositTransaction`) and must land on L2 within the sequencing window and verify. Devnet pair only (L1 3151908 / L2 2151908); public devnet test keys only. A step of the `devnet` CI job, after the milestone. |
| `bash devnet/down.sh` | Remove the enclave and stop the kurtosis engine. |

Dry run without Docker: `anvil &` then `FM_RPC=http://127.0.0.1:8545 FM_CHAIN_ID=31337 bash devnet/deploy.sh`.

## Where it runs

- **GitHub Actions** (`.github/workflows/devnet.yml`): on every PR into `dev` that touches `devnet/`, the contracts or
  `deploy/devnet.json`. This is the main route: the cloud runs can start `dockerd`, but the proxy blocks the OP Stack
  image registries (`us-docker.pkg.dev`, ghcr blobs), so the devnet cannot start there.
- **Mac fallback** (Noor's order only): check `memory_pressure | tail -1` first; Docker running; one heavy job at a
  time; `bash devnet/down.sh` when done.

## Keys

The deploy uses the devnet's prefunded dev accounts 1 (deployer and instance owner) and 2 (anchor key), derived from
Foundry's public test words, which op-deployer funds on the L2 (`fund_dev_accounts: true`). They hold devnet ETH only
and are never used on a public network. They stay in env vars (`FM_DEPLOYER_KEY`, `FM_ANCHOR_KEY`) and are never
printed. The OP Sepolia deploy (FM-5 part b) uses its own testnet-only key from Bitwarden, not these.

## Addresses

A fresh devnet gives the same addresses (dev account 1, nonces 0 and 1); `deploy/devnet.json` holds them and the
workflow fails if a run writes different ones.

## OP Sepolia (FM-5 part b)

`.github/workflows/deploy-testnet.yml` deploys the same two contracts to **OP Sepolia (11155420) only** after a merge
into `dev` that touches the contracts, `deploy/testnet.sh` or the workflow. It runs in the GitHub environment
`testnet` (deployment branch `dev` only) with the secret `FM_TESTNET_DEPLOYER_KEY` (copied from Bitwarden
`firmamint-testnet-deployer`; optional `FM_RPC_OP_SEPOLIA`, else the public RPC). The public deployer address is pinned
in the workflow; `Deploy.s.sol` refuses a key that doesn't match it, and `deploy/testnet.sh` refuses any other chain
id. The addresses go to the job summary and the artifact `op-sepolia` (`deploy/op-sepolia.json`); a dev PR records
them in git. No `workflow_dispatch`: agents never dispatch a deploy.

Dry run on Anvil: `anvil &` then `FM_RPC=http://127.0.0.1:8545 FM_CHAIN_ID=31337 FM_DEPLOYER=<Anvil account 1>
FM_DEPLOYER_KEY=<its public dev key> bash deploy/testnet.sh` (writes nothing).
