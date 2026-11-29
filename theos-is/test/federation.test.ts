// FM-20 (docs/plan.md milestone step 4, exit criteria E2 and E8): A grants B read access to one data type on the
// chain, B reads (traced on both sides), A revokes, and B's next read is refused and traced. SIMULATED / PROTOTYPE:
// made-up instances, humans and records; LocalAdapter (no network); work directories under theos-is/.work-fed-*
// (git-ignored), never /tmp. The same grant / read / revoke on Anvil is in test/instance-suite.ts.

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  DATA_LABEL, Instance, LocalAdapter, consentSubject, federatedRead, newDid, validateTrace,
  type TraceEvent,
} from "../src/index.js";

const THEOS = join(import.meta.dirname, "..");
const SECRET_VALUE = "SIMULATED-flow-reading-4711";

const actions = (rows: readonly TraceEvent[]) => rows.map((r) => `${r.action} ${r.policy.gate}/${r.policy.rule}`);

describe("federation consent: A grants B read on one data type, then revokes (FM-20)", () => {
  let root: string;
  let chain: LocalAdapter;
  let A: Instance;
  let B: Instance;
  const operatorA = newDid(); // a SIMULATED human operator of A

  beforeAll(async () => {
    root = mkdtempSync(join(THEOS, ".work-fed-"));
    chain = new LocalAdapter();
    const connect = async () => chain;
    A = await Instance.create({ root, connect, name: "Instance A", agentRole: "steward-agent", dataTypes: ["water-readings", "work-orders"] });
    B = await Instance.create({ root, connect, name: "Instance B", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });
    A.putData("water-readings", { simulated: true, value: SECRET_VALUE });
    A.putData("work-orders", { simulated: true, order: "SIMULATED-order-1" });
  });

  afterAll(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it("before any consent B's read is refused (no-consent), traced on both sides", async () => {
    const r = await federatedRead(B, A, "water-readings");
    expect(r).toMatchObject({ status: "refused", reason: "no-consent" });
    expect(actions(A.traces.rows().slice(-1))).toEqual(["refuse.federated-read deny/no-consent"]);
    expect(actions(B.traces.rows().slice(-2))).toEqual([
      "request.federated-read allow/may-request", "refuse.federated-read deny/no-consent",
    ]);
  });

  it("only a human may grant; not for a type A doesn't hold, not to itself; B can't grant itself consent on A (E8)", async () => {
    expect(await A.grantConsent(A.agentDid, B.id, "water-readings"))
      .toMatchObject({ status: "refused", reason: "agent-may-not-consent" });
    expect(await A.grantConsent(operatorA, B.id, "harvest-logs"))
      .toMatchObject({ status: "refused", reason: "data-type-not-held" });
    expect(await A.grantConsent(operatorA, A.id, "water-readings"))
      .toMatchObject({ status: "refused", reason: "same-instance" });
    // E8: B's owner key can't write a consent from A (the chain reverts with NotOwner), nor B's anchor key.
    await expect(B.chain.grantConsent(B.owner, { from: A.id, to: B.id, dataType: "water-readings" }))
      .rejects.toMatchObject({ code: "NotOwner" });
    await expect(B.chain.grantConsent(B.anchorKey, { from: A.id, to: B.id, dataType: "water-readings" }))
      .rejects.toMatchObject({ code: "NotOwner" });
    expect(await chain.hasConsent(A.id, B.id, "water-readings")).toBe(false);
    expect((await chain.events()).some((e) => e.name === "ConsentGranted")).toBe(false);
  });

  it("A grants, B reads (traced on both sides), another type stays refused; A revokes and B's next read is refused (E2)", async () => {
    const a0 = A.traces.rows().length;
    const b0 = B.traces.rows().length;

    const g = await A.grantConsent(operatorA, B.id, "water-readings");
    expect(g.status).toBe("done");
    expect(await chain.hasConsent(A.id, B.id, "water-readings")).toBe(true);
    expect(await A.grantConsent(operatorA, B.id, "water-readings"))
      .toMatchObject({ status: "refused", reason: "chain-consent-exists" });

    const read = await federatedRead(B, A, "water-readings");
    expect(read.status).toBe("read");
    if (read.status !== "read") return;
    expect(read.records).toEqual([{ simulated: true, value: SECRET_VALUE, data_label: DATA_LABEL }]);

    // Another data type of A is refused throughout.
    expect(await federatedRead(B, A, "work-orders")).toMatchObject({ status: "refused", reason: "no-consent" });
    expect(await federatedRead(B, A, "harvest-logs")).toMatchObject({ status: "refused", reason: "data-type-not-held" });

    expect((await A.revokeConsent(operatorA, B.id, "water-readings")).status).toBe("done");
    expect(await chain.hasConsent(A.id, B.id, "water-readings")).toBe(false);
    expect(await federatedRead(B, A, "water-readings")).toMatchObject({ status: "refused", reason: "no-consent" });
    expect(await A.revokeConsent(operatorA, B.id, "water-readings"))
      .toMatchObject({ status: "refused", reason: "chain-no-consent" });

    // Traced on both sides: grant, read, revoke, refused read.
    expect(actions(A.traces.rows().slice(a0))).toEqual([
      "consent-grant allow/human-consent-decision",
      "refuse.consent-grant deny/chain-consent-exists",
      "serve.federated-read allow/consent-on-chain",
      "refuse.federated-read deny/no-consent",
      "refuse.federated-read deny/data-type-not-held",
      "consent-revoke allow/human-consent-decision",
      "refuse.federated-read deny/no-consent",
      "refuse.consent-revoke deny/chain-no-consent",
    ]);
    expect(actions(B.traces.rows().slice(b0))).toEqual([
      "request.federated-read allow/may-request", "federated-read allow/consent-on-chain",
      "request.federated-read allow/may-request", "refuse.federated-read deny/no-consent",
      "request.federated-read allow/may-request", "refuse.federated-read deny/data-type-not-held",
      "request.federated-read allow/may-request", "refuse.federated-read deny/no-consent",
    ]);
    const grantRow = A.traces.rows()[a0]!;
    expect(grantRow).toMatchObject({ actor_did: operatorA, actor_kind: "human",
      subject_hash: consentSubject(A.id, B.id, "water-readings") });
    // The served row carries the human who granted the consent as its approval.
    const serveRow = A.traces.rows()[a0 + 2]!;
    expect(serveRow).toMatchObject({ actor_did: A.agentDid, approval: { required: true, approver_did: operatorA } });
    for (const i of [A, B]) {
      for (const t of i.traces.rows()) expect(validateTrace(t)).toEqual([]);
      expect(i.traces.verifyChain()).toBe(true);
    }

    // On-chain only ids and the data type (hashes on a real chain); never the data. Traces hold only hashes too.
    const events = (await chain.events()).filter((e) => e.name.startsWith("Consent"));
    expect(events.map((e) => [e.name, e.args])).toEqual([
      ["ConsentGranted", { from: A.id, to: B.id, dataType: "water-readings" }],
      ["ConsentRevoked", { from: A.id, to: B.id, dataType: "water-readings" }],
    ]);
    expect(JSON.stringify(await chain.events())).not.toContain(SECRET_VALUE);
    expect(readFileSync(join(A.dir, "traces.jsonl"), "utf8")).not.toContain(SECRET_VALUE);
    expect(readFileSync(join(B.dir, "traces.jsonl"), "utf8")).not.toContain(SECRET_VALUE);

    // Both sides' traces anchor and verify.
    for (const i of [A, B]) {
      await i.anchor();
      for (const t of i.traces.rows()) expect(await i.verifyTraceOnChain(t)).toBe(true);
    }
  });

  it("the chain decides, not a local flag: a revoke straight on the chain stops the next read", async () => {
    expect((await A.grantConsent(operatorA, B.id, "work-orders")).status).toBe("done");
    expect((await federatedRead(B, A, "work-orders")).status).toBe("read");
    await A.chain.revokeConsent(A.owner, { from: A.id, to: B.id, dataType: "work-orders" });
    expect(await federatedRead(B, A, "work-orders")).toMatchObject({ status: "refused", reason: "no-consent" });
    // And a consent on the chain without A's human grant row serves nothing.
    await A.chain.grantConsent(A.owner, { from: A.id, to: B.id, dataType: "water-readings" });
    expect(await federatedRead(B, A, "water-readings")).toMatchObject({ status: "refused", reason: "no-grant-trace" });
    await A.chain.revokeConsent(A.owner, { from: A.id, to: B.id, dataType: "water-readings" });
  });

  it("refuses forged, tampered, misdirected and replayed requests, and a forged response", async () => {
    expect((await A.grantConsent(operatorA, B.id, "work-orders")).status).toBe("done");
    const C = await Instance.create({ root, connect: async () => chain, name: "Instance C", agentRole: "ledger-agent", dataTypes: ["harvest-logs"] });

    // C signs a request that claims to come from B: its manifest is not B's on-chain one.
    const forged = C.requestFederatedRead(C.agentDid, A.id, "work-orders");
    if (forged.status !== "requested") throw new Error("unexpected");
    forged.request.request.from_instance = B.id;
    expect(await A.serveFederatedRead(forged.request)).toMatchObject({ status: "refused", reason: "requester-not-verified" });
    // B's own request with B's manifest, but C's signature.
    const mixed = B.requestFederatedRead(B.agentDid, A.id, "work-orders");
    if (mixed.status !== "requested") throw new Error("unexpected");
    expect(await A.serveFederatedRead({ ...mixed.request, signature: forged.request.signature }))
      .toMatchObject({ status: "refused", reason: "requester-not-verified" });
    // Tampered after signing (another data type).
    const tampered = B.requestFederatedRead(B.agentDid, A.id, "work-orders");
    if (tampered.status !== "requested") throw new Error("unexpected");
    tampered.request.request.data_type = "water-readings";
    expect(await A.serveFederatedRead(tampered.request)).toMatchObject({ status: "refused", reason: "requester-not-verified" });
    // Sent to the wrong instance.
    const misdirected = B.requestFederatedRead(B.agentDid, C.id, "work-orders");
    if (misdirected.status !== "requested") throw new Error("unexpected");
    expect(await A.serveFederatedRead(misdirected.request)).toMatchObject({ status: "refused", reason: "wrong-instance" });
    // Not a request at all.
    expect(await A.serveFederatedRead({} as never)).toMatchObject({ status: "refused", reason: "request-invalid" });
    // Replayed.
    const once = B.requestFederatedRead(B.agentDid, A.id, "work-orders");
    if (once.status !== "requested") throw new Error("unexpected");
    const served = await A.serveFederatedRead(once.request);
    expect(served.status).toBe("served");
    expect(await A.serveFederatedRead(once.request)).toMatchObject({ status: "refused", reason: "request-replayed" });
    // A response changed on the way (or made up by C) doesn't verify at B.
    if (served.status !== "served") throw new Error("unexpected");
    const changed = structuredClone(served);
    changed.response.response.records = [{ simulated: true, injected: "SIMULATED" }];
    expect(await B.receiveFederatedRead(once.request, changed))
      .toMatchObject({ status: "refused", reason: "response-not-verified" });
    expect((await B.receiveFederatedRead(once.request, served)).status).toBe("read");
    expect((await A.revokeConsent(operatorA, B.id, "work-orders")).status).toBe("done");
  });

  it("a halt stops grants, requests and serving; a revoke still works while halted", async () => {
    expect((await A.grantConsent(operatorA, B.id, "work-orders")).status).toBe("done");
    A.halt(operatorA);
    expect(await A.grantConsent(operatorA, B.id, "water-readings")).toMatchObject({ status: "refused", reason: "runtime-halted" });
    expect(await federatedRead(B, A, "work-orders")).toMatchObject({ status: "refused", reason: "runtime-halted" });
    expect((await A.revokeConsent(operatorA, B.id, "work-orders")).status).toBe("done");
    A.resume(operatorA);
    B.halt(operatorA);
    expect(await federatedRead(B, A, "work-orders")).toMatchObject({ status: "halted" });
    expect(B.traces.rows().at(-1)).toMatchObject({ action: "halted.federated-read", policy: { rule: "runtime-halted" } });
    B.resume(operatorA);
  });
});
