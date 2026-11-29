# Export format `firmamint.export/v0`

The instance export bundle (exit criterion **E1**; DJ 2026-11-25, Q1 yes: "exports versioned and signed", FM-34).
Code: `theos-is/src/export.ts` (types, `verifyBundleOffline`), `Instance.exportBundle` / `Instance.restore`
(`theos-is/src/instance.ts`). Tests: `theos-is/test/export-format.test.ts`, `theos-is/test/export-restore.test.ts`.

**SIMULATED / PROTOTYPE.** A bundle holds SIMULATED test keys and made-up data, on testnets only. It lives only in a
git-ignored work directory (`*.firmamint-export.json`) and is never committed, printed, logged or put on-chain. Only
its hash (`bundleHash`) appears in a trace.

## 1. Shape

One JSON object with two fields:

```
{ "body": { ... }, "signature": { "alg": "ed25519", "public_key": "0x<32 bytes>", "signature": "0x<64 bytes>" } }
```

### `body`

| Field | Type | What |
|---|---|---|
| `schema` | `"firmamint.export/v0"` | The version (section 4). |
| `data_label` | `"SIMULATED / PROTOTYPE"` | Every bundle is marked; a reader refuses one that is not. |
| `instance_id` | string | The instance. |
| `chain_id` | number | The L2 the instance is anchored on (allowed testnets only: Anvil 31337, the local OP devnet, OP Sepolia 11155420). |
| `exported_at` | ISO 8601 string | When it was exported. |
| `info` | object | The public facts at export time: `data_label`, `instance_id`, `chain_id`, `owner`, `anchor_key`, `manifest_public_key`. |
| `manifests` | `SignedManifest[]` | Every signed manifest (`firmamint.manifest/v0`), oldest first; the last one is **current**. Each links to the one before by `previous_manifest_hash`. |
| `data` | `{ <data type>: object[] }` | The stored records per data type of the current manifest. |
| `traces` | `TraceEvent[]` | The trace rows as stored, seq 0, 1, 2, … (INSERT-only, hash-linked). |
| `attestations` | `(Attestation & { trace_id })[]` | One per trace: batch id, leaf index, root and the Merkle proof. |
| `anchor_queue` | `QueueLine[]` | The anchor queue (sealed and anchored lines), so batch numbering continues after a restore. |
| `l1_note` | string | One of two fixed texts: the L1 origin note (ordering only, FM-24) or the publication note (every anchor carries `l1_inclusion`, FM-31). |
| `anchors` | `AnchorReceipt[]` | One per anchored batch: `batch_id`, `root`, `count`, `tx`, `l2_block`, `l2_block_hash`, `l1` (the L2 block's L1 origin), `inclusion` (anchor tx receipt + receipts-trie proof + L2 header, FM-30), and optionally `l1_inclusion` (batch inclusion on L1, FM-31). |
| `keys` | object | `data_label`, `owner_private_key`, `anchor_private_key`, `manifest_private_key` (PKCS#8 DER hex): the SIMULATED test keys a second operator needs. |

The exact TypeScript types are `ExportBody` and `AnchorReceipt` in `theos-is/src/export.ts`.

## 2. Canonical JSON

Everything signed or hashed is taken over its **canonical JSON** (`theos-is/src/canonical.ts`, `canonicalJson`):

- object keys sorted by UTF-16 code unit; no whitespace;
- object fields whose value is `undefined` are left out;
- strings, numbers and booleans as `JSON.stringify` writes them;
- refused: non-finite numbers, bigint, functions, symbols, and `undefined` inside an array.

The bundle file is the canonical JSON of the whole bundle followed by one newline (`serializeBundle`). A reader parses
the file with any JSON parser; the signature is checked over the canonical JSON of the parsed `body`, so whitespace or
key order in the file does not matter, but every value inside `body` does.

## 3. What is signed, and by which key

- **Signed:** the canonical JSON of `body` (UTF-8 bytes), as a whole. Every field above is covered, including
  `exported_at`, the keys and the `l1_note`. `signature` itself is not part of what is signed.
- **Algorithm:** Ed25519 (`alg: "ed25519"`), raw 32-byte public key and 64-byte signature, both `0x` lowercase hex.
- **Key:** the instance's **current manifest key**: the public key that signed the last manifest in `manifests`.
  The reader requires all three to be that same key:
  - `signature.public_key` = the current manifest's `signature.public_key`;
  - `body.info.manifest_public_key` = that key;
  - the signature verifies with it.
  The manifest chain itself must verify with one key, link manifest to manifest, and name this instance. The chain
  holds the current manifest's hash; `Instance.restore` checks it on-chain before anything is written.
- **Refused:** a changed body, changed signature bytes, a malformed signature, another `alg`, and a signature by any
  key that is not the current manifest key (also when the bundle names that other key, or moves `info` to it).
  The problem is reported as "bundle signature does not verify with the instance's manifest key".

## 4. Version rule

- The version is the `schema` id. This document is `firmamint.export/v0`.
- **A new major = a new schema id** (`firmamint.export/v1`, …). Any change that an old reader would read wrongly or
  refuse (a field renamed, removed or with a new meaning; a new required check; another signing rule) is a new major.
- **Old readers refuse a new id.** A reader reads exactly the ids it knows (today: only `firmamint.export/v0`) and
  refuses every other value, including a missing or non-string `schema`, before looking at anything else and whatever
  the signature. The refusal names the version: `unsupported export version "<schema>": this reader reads
  firmamint.export/v0 only` (the value quoted, cut at 80 characters).
- **Within v0** only additions an old v0 reader already accepts are allowed: an optional field it ignores or checks
  when present (as FM-31 added `anchors[].l1_inclusion` and the second `l1_note` text). A v0 bundle written before
  such an addition still verifies unchanged.
- A restore runs the same offline check first (`Instance.restore` → `verifyBundleOffline`) and throws a
  `BundleError` with those problems; nothing is written and nothing changes on-chain.

## 5. Offline check (summary)

`verifyBundleOffline(bundle)` needs no chain and no network. In order: the version and `data_label`; the manifest
chain; `info`; the bundle signature (section 3); the `l1_note`; every anchor receipt (shape, and on an OP Stack chain
the L1 origin and the anchor tx inclusion proof; `l1_inclusion` when present); every trace (valid, of this instance,
in order, linked, its Merkle proof leading to its batch's anchored root); one attestation per trace; and the
SIMULATED keys block. Failing traces are named. Details in the header comment of `theos-is/src/export.ts` and in
`docs/exit-criteria.md` (E1, E5).
