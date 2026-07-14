import { describe, expect, it } from "vitest";
import { Store } from "../src/store/db.js";
import { normalizeApple, normalizeStripe } from "../src/ingest/normalize.js";
import { reconcile } from "../src/reconcile/reconcile.js";
import { prorate } from "../src/domain/proration.js";
import { resolveEntitlement } from "../src/domain/entitlements.js";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

describe("stripe normalization + ingest", () => {
  it("full lifecycle through the real store, with out-of-order delivery", () => {
    const store = new Store();

    const started = normalizeStripe({
      id: "evt_1",
      type: "customer.subscription.created",
      created: T0 / 1000,
      data: {
        object: {
          id: "sub_A",
          customer: "cus_1",
          current_period_end: (T0 + 30 * DAY) / 1000,
          metadata: { member_id: "member_42" },
          plan: { nickname: "Raya Premium Monthly" },
        },
      },
    });
    const renewed = normalizeStripe({
      id: "evt_2",
      type: "invoice.paid",
      created: (T0 + 30 * DAY) / 1000,
      data: {
        object: {
          id: "in_1",
          subscription: "sub_A",
          customer: "cus_1",
          current_period_end: (T0 + 60 * DAY) / 1000,
          metadata: { member_id: "member_42" },
          plan: { nickname: "Raya Premium Monthly" },
        },
      },
    });

    // Deliver OUT OF ORDER: renewal before creation.
    expect(store.ingest(renewed!)).toBe("applied");
    expect(store.ingest(started!)).toBe("applied");

    const p = store.projection("sub_A")!;
    expect(p.status).toBe("active");
    expect(p.tier).toBe("premium");
    expect(p.accessUntil).toBe(T0 + 60 * DAY);
    expect(p.memberId).toBe("member_42");

    // Duplicate redelivery is a no-op.
    expect(store.ingest(renewed!)).toBe("duplicate");
    store.close();
  });

  it("unknown stripe event types are surfaced as undefined, not mis-mapped", () => {
    const out = normalizeStripe({
      id: "evt_x",
      type: "payment_intent.succeeded",
      created: T0 / 1000,
      data: { object: { id: "pi_1", customer: "cus_1" } },
    });
    expect(out).toBeUndefined();
  });
});

describe("apple normalization", () => {
  it("maps DID_FAIL_TO_RENEW + GRACE_PERIOD to grace_period_entered", () => {
    const e = normalizeApple({
      notificationUUID: "uuid-1",
      notificationType: "DID_FAIL_TO_RENEW",
      subtype: "GRACE_PERIOD",
      signedDate: T0,
      data: {
        originalTransactionId: "otx_1",
        appAccountToken: "member_42",
        productId: "com.raya.premium.monthly",
        expiresDate: T0 + 16 * DAY,
      },
    });
    expect(e?.kind).toBe("grace_period_entered");
    expect(e?.tier).toBe("premium");
    expect(e?.periodEnd).toBe(T0 + 16 * DAY);
  });

  it("maps AUTO_RENEW_DISABLED to cancel_scheduled and REFUND to revoked", () => {
    const cancel = normalizeApple({
      notificationUUID: "uuid-2",
      notificationType: "DID_CHANGE_RENEWAL_STATUS",
      subtype: "AUTO_RENEW_DISABLED",
      signedDate: T0,
      data: { originalTransactionId: "otx_1", productId: "com.raya.premium.monthly" },
    });
    expect(cancel?.kind).toBe("cancel_scheduled");

    const refund = normalizeApple({
      notificationUUID: "uuid-3",
      notificationType: "REFUND",
      signedDate: T0,
      data: { originalTransactionId: "otx_1", productId: "com.raya.premium.monthly" },
    });
    expect(refund?.kind).toBe("revoked");
  });
});

describe("reconciler", () => {
  it("detects drift, converges via correction event, and is idempotent", () => {
    const store = new Store();
    store.ingest({
      provider: "stripe",
      providerEventId: "evt_1",
      kind: "subscription_started",
      subscriptionId: "sub_R",
      memberId: "member_9",
      occurredAt: T0,
      tier: "standard",
      periodEnd: T0 + 30 * DAY,
    });
    // Simulate a LOST cancel webhook: provider says canceled, we say active.
    const snapshot = {
      provider: "stripe" as const,
      subscriptionId: "sub_R",
      memberId: "member_9",
      status: "canceled" as const,
      tier: "standard" as const,
      accessUntil: T0 + 30 * DAY,
      asOf: T0 + 5 * DAY,
    };

    const r1 = reconcile(store, [snapshot]);
    expect(r1.drifted.length).toBeGreaterThan(0);
    expect(r1.corrections).toBe(1);
    expect(store.projection("sub_R")!.status).toBe("canceled");

    // Re-running with the same snapshot: no new corrections (deterministic id).
    const r2 = reconcile(store, [snapshot]);
    expect(r2.corrections).toBe(0);

    // A STALE snapshot (older than our last event) must not roll state back.
    const stale = { ...snapshot, status: "active" as const, asOf: T0 + 1 * DAY };
    const r3 = reconcile(store, [stale]);
    expect(r3.corrections).toBe(0);
    expect(store.projection("sub_R")!.status).toBe("canceled");
    store.close();
  });
});

describe("proration", () => {
  it("upgrade mid-period: floors both credit and charge, net due is exact", () => {
    // $10 standard -> $30 premium, exactly halfway through a 30-day period.
    const r = prorate({
      currentPlanCents: 1000,
      newPlanCents: 3000,
      periodStart: T0,
      periodEnd: T0 + 30 * DAY,
      changeAt: T0 + 15 * DAY,
    });
    expect(r.creditCents).toBe(500);
    expect(r.chargeCents).toBe(1500);
    expect(r.netDueCents).toBe(1000);
  });

  it("downgrade can yield negative net (account credit), never a rounding leak", () => {
    const r = prorate({
      currentPlanCents: 2999,
      newPlanCents: 999,
      periodStart: T0,
      periodEnd: T0 + 30 * DAY,
      changeAt: T0 + 10 * DAY + 12345, // ugly boundary on purpose
    });
    expect(r.netDueCents).toBeLessThan(0);
    // Floored credit can never exceed the exact rational value.
    expect(r.creditCents).toBeLessThanOrEqual((2999 * r.remainingMs) / r.periodMs);
    expect(r.chargeCents).toBeLessThanOrEqual((999 * r.remainingMs) / r.periodMs);
  });

  it("change at period boundaries is exact", () => {
    const atStart = prorate({
      currentPlanCents: 1000,
      newPlanCents: 3000,
      periodStart: T0,
      periodEnd: T0 + 30 * DAY,
      changeAt: T0,
    });
    expect(atStart.creditCents).toBe(1000);
    expect(atStart.chargeCents).toBe(3000);

    const atEnd = prorate({
      currentPlanCents: 1000,
      newPlanCents: 3000,
      periodStart: T0,
      periodEnd: T0 + 30 * DAY,
      changeAt: T0 + 30 * DAY,
    });
    expect(atEnd.creditCents).toBe(0);
    expect(atEnd.chargeCents).toBe(0);
  });

  it("rejects out-of-window and non-integer inputs", () => {
    expect(() =>
      prorate({ currentPlanCents: 10.5, newPlanCents: 30, periodStart: T0, periodEnd: T0 + DAY, changeAt: T0 }),
    ).toThrow();
    expect(() =>
      prorate({ currentPlanCents: 10, newPlanCents: 30, periodStart: T0, periodEnd: T0 + DAY, changeAt: T0 - 1 }),
    ).toThrow();
  });
});

describe("member-level entitlement across providers", () => {
  it("a member with a revoked Stripe sub and an active Apple sub keeps access via Apple", () => {
    const store = new Store();
    store.ingest({
      provider: "stripe", providerEventId: "evt_s1", kind: "subscription_started",
      subscriptionId: "sub_S", memberId: "m1", occurredAt: T0, tier: "premium", periodEnd: T0 + 30 * DAY,
    });
    store.ingest({
      provider: "stripe", providerEventId: "evt_s2", kind: "revoked",
      subscriptionId: "sub_S", memberId: "m1", occurredAt: T0 + 2 * DAY, tier: "premium",
    });
    store.ingest({
      provider: "apple", providerEventId: "uuid_a1", kind: "subscription_started",
      subscriptionId: "otx_A", memberId: "m1", occurredAt: T0 + 3 * DAY, tier: "standard", periodEnd: T0 + 33 * DAY,
    });

    const now = T0 + 10 * DAY;
    const ents = store
      .projectionsForMember("m1")
      .map((p) => resolveEntitlement(p, now));
    const best = ents.find((e) => e.hasAccess);
    expect(best).toBeDefined();
    expect(best!.tier).toBe("standard");
    store.close();
  });
});
