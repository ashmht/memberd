import { describe, expect, it } from "vitest";
import { createHmac, createSign, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { verifyStripeSignature } from "../src/edge/stripeSignature.js";
import { verifyAppleJws } from "../src/edge/appleJws.js";
import { handleAppleNotification, handleStripeWebhook } from "../src/edge/pipeline.js";
import { Store } from "../src/store/db.js";

const SECRET = "whsec_test_secret";
const NOW = 1_700_000_000_000;

function stripeHeader(body: string, secret = SECRET, tSec = NOW / 1000): string {
  const sig = createHmac("sha256", secret).update(`${tSec}.${body}`).digest("hex");
  return `t=${tSec},v1=${sig}`;
}

describe("stripe signature verification", () => {
  const body = JSON.stringify({ id: "evt_1", type: "invoice.paid" });

  it("accepts a valid signature", () => {
    const r = verifyStripeSignature(body, stripeHeader(body), SECRET, { now: () => NOW });
    expect(r.ok).toBe(true);
  });

  it("rejects a tampered body", () => {
    const r = verifyStripeSignature(body + " ", stripeHeader(body), SECRET, { now: () => NOW });
    expect(r).toEqual({ ok: false, reason: "no_matching_signature" });
  });

  it("rejects a signature made with the wrong secret", () => {
    const r = verifyStripeSignature(body, stripeHeader(body, "whsec_other"), SECRET, { now: () => NOW });
    expect(r).toEqual({ ok: false, reason: "no_matching_signature" });
  });

  it("rejects stale timestamps (replay window)", () => {
    const staleT = NOW / 1000 - 3600;
    const r = verifyStripeSignature(body, stripeHeader(body, SECRET, staleT), SECRET, { now: () => NOW });
    expect(r).toEqual({ ok: false, reason: "stale_timestamp" });
  });

  it("accepts when ANY of multiple v1 signatures matches (key rotation)", () => {
    const good = stripeHeader(body);
    const badSig = createHmac("sha256", "whsec_old").update(`${NOW / 1000}.${body}`).digest("hex");
    const header = `${good},v1=${badSig}`;
    const r = verifyStripeSignature(body, header, SECRET, { now: () => NOW });
    expect(r.ok).toBe(true);
  });

  it("rejects malformed headers", () => {
    expect(verifyStripeSignature(body, "garbage", SECRET, { now: () => NOW }).ok).toBe(false);
    expect(verifyStripeSignature(body, "t=abc,v1=zz", SECRET, { now: () => NOW }).ok).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Apple JWS — built against a locally generated cert chain (test/fixtures):
// leaf signed by a fake root; the fake root's fingerprint is our test pin.
// ---------------------------------------------------------------------------

const FIXTURES = join(__dirname, "fixtures");
const leafPem = readFileSync(join(FIXTURES, "leaf.pem"));
const rootPem = readFileSync(join(FIXTURES, "root.pem"));
const leafKey = readFileSync(join(FIXTURES, "leaf.key"));

const leafDer = new X509Certificate(leafPem).raw.toString("base64");
const rootDer = new X509Certificate(rootPem).raw.toString("base64");
const rootPin = new X509Certificate(rootPem).fingerprint256;

function signJws(payload: unknown, header?: object): string {
  const h = Buffer.from(
    JSON.stringify(header ?? { alg: "ES256", x5c: [leafDer, rootDer] }),
  ).toString("base64url");
  const p = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signer = createSign("SHA256");
  signer.update(`${h}.${p}`);
  const sig = signer
    .sign({ key: leafKey, dsaEncoding: "ieee-p1363" })
    .toString("base64url");
  return `${h}.${p}.${sig}`;
}

const applePayload = {
  notificationUUID: "uuid-jws-1",
  notificationType: "DID_RENEW",
  signedDate: NOW,
  data: {
    originalTransactionId: "otx_jws",
    appAccountToken: "member_7",
    productId: "com.raya.premium.monthly",
    expiresDate: NOW + 30 * 86_400_000,
  },
};

describe("apple JWS verification", () => {
  it("accepts a valid chain anchored at the pinned root", () => {
    const r = verifyAppleJws(signJws(applePayload), [rootPin]);
    expect(r.ok).toBe(true);
    if (r.ok) expect((r.payload as typeof applePayload).notificationType).toBe("DID_RENEW");
  });

  it("rejects a chain whose root is not pinned (internally-consistent attacker chain)", () => {
    const r = verifyAppleJws(signJws(applePayload), ["AA".repeat(32)]);
    expect(r).toEqual({ ok: false, reason: "untrusted_root" });
  });

  it("rejects alg downgrade (alg: none)", () => {
    const jws = signJws(applePayload, { alg: "none", x5c: [leafDer, rootDer] });
    const r = verifyAppleJws(jws, [rootPin]);
    expect(r).toEqual({ ok: false, reason: "unsupported_alg" });
  });

  it("rejects a tampered payload", () => {
    const jws = signJws(applePayload);
    const [h, , s] = jws.split(".") as [string, string, string];
    const evil = Buffer.from(
      JSON.stringify({ ...applePayload, data: { ...applePayload.data, expiresDate: NOW + 365 * 86_400_000 } }),
    ).toString("base64url");
    const r = verifyAppleJws(`${h}.${evil}.${s}`, [rootPin]);
    expect(r).toEqual({ ok: false, reason: "bad_signature" });
  });

  it("rejects structurally broken tokens", () => {
    expect(verifyAppleJws("a.b", [rootPin]).ok).toBe(false);
    expect(verifyAppleJws("not-even-jws", [rootPin]).ok).toBe(false);
  });
});

describe("edge pipeline end-to-end", () => {
  it("stripe: verified webhook flows into the store; unmapped types dead-letter", () => {
    const store = new Store();
    const body = JSON.stringify({
      id: "evt_e2e",
      type: "customer.subscription.created",
      created: NOW / 1000,
      data: {
        object: {
          id: "sub_E2E",
          customer: "cus_1",
          current_period_end: (NOW + 30 * 86_400_000) / 1000,
          metadata: { member_id: "member_e2e" },
          plan: { nickname: "premium" },
        },
      },
    });
    const r = handleStripeWebhook(store, body, stripeHeader(body), SECRET, { now: () => NOW });
    expect(r.outcome).toBe("applied");
    expect(store.projection("sub_E2E")?.status).toBe("active");

    // Same delivery again: duplicate, not double-applied.
    const r2 = handleStripeWebhook(store, body, stripeHeader(body), SECRET, { now: () => NOW });
    expect(r2.outcome).toBe("duplicate");

    // Unmapped type: dead-lettered, never dropped.
    const odd = JSON.stringify({
      id: "evt_odd", type: "payment_intent.succeeded", created: NOW / 1000,
      data: { object: { id: "pi_1", customer: "cus_1" } },
    });
    const r3 = handleStripeWebhook(store, odd, stripeHeader(odd), SECRET, { now: () => NOW });
    expect(r3.outcome).toBe("dead_lettered");
    expect(store.deadLetters()).toHaveLength(1);

    // Bad signature: rejected before anything touches the store.
    const r4 = handleStripeWebhook(store, body, "t=1,v1=" + "0".repeat(64), SECRET, { now: () => NOW });
    expect(r4.outcome).toBe("rejected");
    store.close();
  });

  it("apple: verified JWS flows into the store", () => {
    const store = new Store();
    const r = handleAppleNotification(store, signJws(applePayload), [rootPin]);
    expect(r.outcome).toBe("applied");
    expect(store.projection("otx_jws")?.status).toBe("active");
    expect(store.projection("otx_jws")?.tier).toBe("premium");
    store.close();
  });
});
