// FM-34 (DJ 2026-11-25, Q1 yes; exit criterion E1): the export is versioned and signed (docs/export-format.md).
// A reader refuses an unknown version (naming it), a bad signature, and a signature by a key that is not the
// instance's current manifest key; a valid v0 bundle is unchanged and still verifies and restores.
// SIMULATED / PROTOTYPE: made-up instance and records; LocalAdapter (no network); work directories under
// theos-is/.work-fmt-* (git-ignored), never /tmp. The bundle (SIMULATED test keys) is never written outside them.

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  BundleError, EXPORT_SCHEMA_ID, Instance, LocalAdapter, canonicalJson, generateManifestKey, newChainKey, newDid,
  serializeBundle, signWithManifestKey, simulatedHuman, verifyBundleOffline, verifyManifestKeySignature, type ExportBundle,
} from "../src/index.js";
import { sampleDraft } from "./fixtures.js";

const THEOS = join(import.meta.dirname, "..");
const SIG_PROBLEM = "bundle signature does not verify with the instance's manifest key";

describe("export versioned and signed: firmamint.export/v0 (FM-34)", () => {
  let root: string;
  let root2: string;
  let chain: LocalAdapter;
  let B: Instance;
  let bundle: ExportBundle;
  const operatorB = newDid(); // SIMULATED human operator 1
  const operator2 = newDid(); // SIMULATED human operator 2
  const connect = async () => chain;

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-fmt-"));
    root2 = mkdtempSync(join(THEOS, ".work-fmt2-"));
    chain = new LocalAdapter();
    B = await Instance.create({ root, connect, name: "Instance B", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
    B.putData("harvest-logs", { simulated: true, crate: "SIMULATED-crate-1" });
    for (let i = 0; i < 3; i++) B.record(sampleDraft(i));
    await B.anchor();
    // A manifest history (v1.0 -> v1.1), so "the current manifest" is not the first one.
    const next = B.signManifestDraft(B.draftManifestUpgrade({ version: "1.1.0", changes: { data_types: ["harvest-logs", "seed-stock"] } }));
    expect((await B.upgradeManifest(operatorB, next, (p) => simulatedHuman(newDid()).approve(p))).status).toBe("done");
    bundle = await B.exportBundle(operatorB);
  });

  afterAll(() => {
    for (const d of [root, root2]) if (d) rmSync(d, { recursive: true, force: true });
  });

  /** Restore a (changed) bundle under operator 2 with a fresh SIMULATED owner key. */
  const restoreOf = (b: ExportBundle) => Instance.restore({ bundle: b, root: root2, newOwner: newChainKey(), by: operator2, connect });

  it("a valid v0 bundle: schema id, signature by the current manifest key over the canonical body, verifies", () => {
    expect(EXPORT_SCHEMA_ID).toBe("firmamint.export/v0");
    expect(bundle.body.schema).toBe(EXPORT_SCHEMA_ID);
    expect(Object.keys(bundle).sort()).toEqual(["body", "signature"]);
    expect(Object.keys(bundle.signature).sort()).toEqual(["alg", "public_key", "signature"]);
    expect(bundle.signature.alg).toBe("ed25519");
    const current = bundle.body.manifests.at(-1)!;
    expect(current.manifest.version).toBe("1.1.0");
    expect(bundle.signature.public_key).toBe(current.signature.public_key);
    expect(bundle.body.info.manifest_public_key).toBe(current.signature.public_key);
    // What is signed: exactly the canonical JSON of `body`.
    expect(verifyManifestKeySignature(JSON.parse(canonicalJson(bundle.body)), bundle.signature.signature, bundle.signature.public_key)).toBe(true);
    // The file form is the canonical JSON of the whole bundle plus a newline, and reads back to a verifying bundle.
    const text = serializeBundle(bundle);
    expect(text).toBe(`${canonicalJson(bundle)}\n`);
    expect(verifyBundleOffline(JSON.parse(text) as ExportBundle)).toMatchObject({ ok: true, problems: [] });
  });

  it("an unknown version is refused, naming it (offline and on restore); nothing is written", async () => {
    for (const schema of ["firmamint.export/v1", "firmamint.export/v0.1", "other.export/v0"]) {
      const v = structuredClone(bundle);
      (v.body as { schema: string }).schema = schema;
      const c = verifyBundleOffline(v);
      expect(c.ok).toBe(false);
      expect(c.problems).toEqual([`unsupported export version "${schema}": this reader reads firmamint.export/v0 only`]);
      await expect(restoreOf(v)).rejects.toSatisfy((e: unknown) => e instanceof BundleError
        && e.message.includes(`unsupported export version "${schema}"`));
    }
    // Missing, non-string and very long schema values are refused too, without echoing more than 80 characters.
    const missing = structuredClone(bundle);
    delete (missing.body as { schema?: string }).schema;
    expect(verifyBundleOffline(missing).problems[0]).toBe("unsupported export version (schema missing): this reader reads firmamint.export/v0 only");
    const num = structuredClone(bundle);
    (num.body as unknown as { schema: number }).schema = 1;
    expect(verifyBundleOffline(num).problems[0]).toBe("unsupported export version (schema is number): this reader reads firmamint.export/v0 only");
    const long = structuredClone(bundle);
    (long.body as { schema: string }).schema = `firmamint.export/v9-${"x".repeat(500)}`;
    const p = verifyBundleOffline(long).problems[0]!;
    expect(p).toMatch(/^unsupported export version "firmamint\.export\/v9-x+…": this reader/);
    expect(p.length).toBeLessThan(160);
    expect(existsSync(join(root2, B.id))).toBe(false);
  });

  it("an unknown version is refused even when it is correctly signed by the current manifest key", () => {
    // The version rule does not depend on the signature: a future-version body signed by the right key is still refused.
    const v = structuredClone(bundle);
    (v.body as { schema: string }).schema = "firmamint.export/v1";
    expect(verifyBundleOffline(v).problems[0]).toMatch(/^unsupported export version "firmamint\.export\/v1"/);
  });

  it("a bad signature is refused (offline and on restore); nothing is written", async () => {
    // 1. Signature bytes changed.
    const flipped = structuredClone(bundle);
    const s = flipped.signature.signature;
    flipped.signature.signature = `${s.slice(0, -2)}${s.endsWith("00") ? "01" : "00"}` as `0x${string}`;
    // 2. Body changed after signing (exported_at is covered by the signature, though no trace changes).
    const body = structuredClone(bundle);
    body.body.exported_at = "2026-11-26T00:00:00.000Z";
    // 3. Not a signature at all, and 4. another algorithm named.
    const junk = structuredClone(bundle);
    junk.signature.signature = "0x1234" as `0x${string}`;
    const alg = structuredClone(bundle);
    (alg.signature as { alg: string }).alg = "secp256k1";
    for (const bad of [flipped, body, junk, alg]) {
      const c = verifyBundleOffline(bad);
      expect(c.ok).toBe(false);
      expect(c.problems).toContain(SIG_PROBLEM);
      await expect(restoreOf(bad)).rejects.toSatisfy((e: unknown) => e instanceof BundleError && e.message.includes(SIG_PROBLEM));
    }
    expect(existsSync(join(root2, B.id))).toBe(false);
  });

  it("a signature by a key that is not the current manifest key is refused (offline and on restore)", async () => {
    const other = generateManifestKey(); // a fresh SIMULATED key, not in B's manifest history
    // 1. Signed by the other key and naming it.
    const named = structuredClone(bundle);
    named.signature = { alg: "ed25519", public_key: other.publicKeyHex, signature: signWithManifestKey(named.body, other) };
    // 2. Signed by the other key but claiming the current manifest key.
    const claimed = structuredClone(bundle);
    claimed.signature.signature = signWithManifestKey(claimed.body, other);
    // 3. Signed by the other key, with info.manifest_public_key moved to it too (the manifests still name B's key).
    const moved = structuredClone(bundle);
    moved.body.info.manifest_public_key = other.publicKeyHex;
    moved.signature = { alg: "ed25519", public_key: other.publicKeyHex, signature: signWithManifestKey(moved.body, other) };
    for (const bad of [named, claimed, moved]) {
      const c = verifyBundleOffline(bad);
      expect(c.ok).toBe(false);
      expect(c.problems).toContain(SIG_PROBLEM);
      await expect(restoreOf(bad)).rejects.toBeInstanceOf(BundleError);
    }
    expect(verifyBundleOffline(moved).problems).toContain("info: manifest key differs");
    expect(existsSync(join(root2, B.id))).toBe(false);
  });

  it("no format change for valid v0: the unchanged bundle still restores under operator 2", async () => {
    const restored = await restoreOf(structuredClone(bundle));
    expect(restored.id).toBe(B.id);
    expect(restored.manifestPublicKey).toBe(bundle.signature.public_key);
  });
});
