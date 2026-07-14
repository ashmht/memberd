/**
 * 1. Regression tests for the three bugs found in the adversarial review pass.
 * 2. A stateful model-based fuzzer (FlexCore-style): random interleavings of
 *    ingest / redeliver / reconcile against the REAL store, checked after
 *    every step against an independent oracle — `deriveProjection` over the
 *    events the model knows were accepted. Catches store/fold divergence,
 *    transaction bugs, and reprojection bugs that single-shot tests miss.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { Store } from "../src/store/db.js";
import { deriveProjection } from "../src/domain/fold.js";
import { resolveEntitlement } from "../src/domain/entitlements.js";
import { normalizeStripe } from "../src/ingest/normalize.js";
import { reconcile } from "../src/reconcile/reconcile.js";
import type { EventKind, NormalizedEvent, SubscriptionStatus, Tier } from "../src/domain/types.js";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

describe("regression: bugs found in adversarial review", () => {
  it("BUG 1: Stripe un-cancel (cancel_at_period_end -> false) restores active", () => {
    const store = new Store();
    const mk = (id: string, type: string, created: number, cancelAtPeriodEnd?: boolean) =>
      normalizeStripe({
        id, type, created: created / 1000,
        data: {
          object: {
            id: "sub_B1", customer: "cus_1",
            current_period_end: (T0 + 30 * DAY) / 1000,
            metadata: { member_id: "m_b1" },
            plan: { nickname: "premium" },
            status: "active",
            ...(cancelAtPeriodEnd === undefined ? {} : { cancel_at_period_end: cancelAtPeriodEnd }),
          },
        },
      })!;

    store.ingest(mk("evt_1", "customer.subscription.created", T0));
    store.ingest(mk("evt_2", "customer.subscription.updated", T0 + 1 * DAY, true)); // cancel
    expect(store.projection("sub_B1")!.status).toBe("canceled");

    store.ingest(mk("evt_3", "customer.subscription.updated", T0 + 2 * DAY, false)); // un-cancel
    const p = store.projection("sub_B1")!;
    expect(p.status).toBe("active"); // was stuck "canceled" before the fix
    expect(p.cancelAtPeriodEnd).toBe(false);
    store.close();
  });

  it("BUG 2: charge.refunded without a subscription reference is dead-letter material, not a phantom revoke", () => {
    const out = normalizeStripe({
      id: "evt_r1", type: "charge.refunded", created: T0 / 1000,
      data: { object: { id: "ch_123", customer: "cus_1", refunded: true } },
    });
    expect(out).toBeUndefined(); // previously revoked phantom subscription "ch_123"
  });

  it("BUG 3: partial refunds do not revoke access; full refunds do", () => {
    const partial = normalizeStripe({
      id: "evt_r2", type: "charge.refunded", created: T0 / 1000,
      data: { object: { id: "ch_1", subscription: "sub_R", customer: "cus_1", refunded: false } },
    });
    expect(partial).toBeUndefined();

    const full = normalizeStripe({
      id: "evt_r3", type: "charge.refunded", created: T0 / 1000,
      data: { object: { id: "ch_1", subscription: "sub_R", customer: "cus_1", refunded: true } },
    });
    expect(full?.kind).toBe("revoked");
    expect(full?.subscriptionId).toBe("sub_R");
  });

  it("BUG 4: reconciliation asserting 'canceled' keeps cancelAtPeriodEnd consistent", () => {
    const store = new Store();
    store.ingest({
      provider: "stripe", providerEventId: "evt_1", kind: "subscription_started",
      subscriptionId: "sub_B4", memberId: "m", occurredAt: T0, tier: "standard",
      periodEnd: T0 + 30 * DAY,
    });
    reconcile(store, [{
      provider: "stripe", subscriptionId: "sub_B4", memberId: "m",
      status: "canceled", tier: "standard", accessUntil: T0 + 30 * DAY, asOf: T0 + DAY,
    }]);
    const p = store.projection("sub_B4")!;
    expect(p.status).toBe("canceled");
    expect(p.cancelAtPeriodEnd).toBe(true); // was false before the fix
    store.close();
  });
});

// ---------------------------------------------------------------------------
// Stateful model-based fuzzer
// ---------------------------------------------------------------------------

const kinds: EventKind[] = [
  "subscription_started", "renewal_succeeded", "renewal_failed",
  "grace_period_entered", "cancel_scheduled", "cancel_unscheduled",
  "plan_changed", "expired", "revoked",
];
const tiers: Tier[] = ["standard", "premium"];
const statuses: SubscriptionStatus[] = [
  "trialing", "active", "past_due", "grace_period", "canceled", "expired", "revoked",
];

type Op =
  | { op: "ingest_new"; kind: EventKind; tier: Tier; day: number; periodDays: number | undefined; autoRenew: boolean | undefined }
  | { op: "redeliver"; index: number }
  | { op: "reconcile"; status: SubscriptionStatus; tier: Tier; asOfDay: number; accessDay: number };

const opArb: fc.Arbitrary<Op> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
      op: fc.constant("ingest_new" as const),
      kind: fc.constantFrom(...kinds),
      tier: fc.constantFrom(...tiers),
      day: fc.integer({ min: 0, max: 200 }),
      periodDays: fc.option(fc.integer({ min: 1, max: 60 }), { nil: undefined }),
      autoRenew: fc.option(fc.boolean(), { nil: undefined }),
    }) },
  { weight: 2, arbitrary: fc.record({
      op: fc.constant("redeliver" as const),
      index: fc.nat({ max: 50 }),
    }) },
  { weight: 2, arbitrary: fc.record({
      op: fc.constant("reconcile" as const),
      status: fc.constantFrom(...statuses),
      tier: fc.constantFrom(...tiers),
      asOfDay: fc.integer({ min: 0, max: 250 }),
      accessDay: fc.integer({ min: 0, max: 300 }),
    }) },
);

describe("stateful model-based fuzz: store vs oracle under random interleavings", () => {
  it("projection always equals the oracle fold of accepted events", () => {
    fc.assert(
      fc.property(fc.array(opArb, { minLength: 1, maxLength: 40 }), (ops) => {
        const store = new Store();
        try {
          const accepted: NormalizedEvent[] = []; // the model's view
          let seq = 0;

          for (const op of ops) {
            if (op.op === "ingest_new") {
              seq += 1;
              const e: NormalizedEvent = {
                provider: "stripe",
                providerEventId: `evt_${String(seq).padStart(3, "0")}`,
                kind: op.kind,
                subscriptionId: "sub_M",
                memberId: "m_M",
                occurredAt: T0 + op.day * DAY,
                tier: op.tier,
              };
              if (op.periodDays !== undefined) e.periodEnd = T0 + (op.day + op.periodDays) * DAY;
              if (op.autoRenew !== undefined) e.autoRenew = op.autoRenew;
              expect(store.ingest(e)).toBe("applied");
              accepted.push(e);
            } else if (op.op === "redeliver") {
              if (accepted.length === 0) continue;
              const e = accepted[op.index % accepted.length]!;
              expect(store.ingest(e)).toBe("duplicate");
            } else {
              const asOf = T0 + op.asOfDay * DAY;
              reconcile(store, [{
                provider: "stripe", subscriptionId: "sub_M", memberId: "m_M",
                status: op.status, tier: op.tier,
                accessUntil: T0 + op.accessDay * DAY, asOf,
              }]);
              // Mirror the reconciler's contract in the model: a correction
              // event exists iff it was applied (drift + fresh snapshot).
              const stored = store
                .eventsFor("sub_M")
                .find((e) => e.providerEventId === `recon:sub_M:${asOf}`);
              if (stored !== undefined &&
                  !accepted.some((e) => e.providerEventId === stored.providerEventId)) {
                accepted.push(stored);
              }
            }

            // INVARIANT after every step: the store's projection equals an
            // independent fold of exactly the events the model accepted.
            const oracle = accepted.length > 0
              ? deriveProjection("sub_M", accepted)
              : undefined;
            const actual = store.projection("sub_M");
            if (oracle === undefined) {
              expect(actual).toBeUndefined();
            } else {
              expect(actual).toEqual(oracle);
            }

            // Entitlement safety holds at every intermediate state too.
            if (actual !== undefined) {
              const ent = resolveEntitlement(actual, T0 + 100 * DAY);
              if (ent.hasAccess) expect(actual.status).not.toBe("revoked");
            }
          }
        } finally {
          store.close();
        }
      }),
      { numRuns: 150 },
    );
  });
});

describe("churn signals", () => {
  it("surfaces canceled / dunning / grace members with their retention window", () => {
    const store = new Store();
    const base = { provider: "stripe" as const, tier: "premium" as const };
    store.ingest({ ...base, providerEventId: "e1", kind: "subscription_started",
      subscriptionId: "s_ok", memberId: "m_ok", occurredAt: T0, periodEnd: T0 + 30 * DAY });
    store.ingest({ ...base, providerEventId: "e2", kind: "subscription_started",
      subscriptionId: "s_cancel", memberId: "m_cancel", occurredAt: T0, periodEnd: T0 + 30 * DAY });
    store.ingest({ ...base, providerEventId: "e3", kind: "cancel_scheduled",
      subscriptionId: "s_cancel", memberId: "m_cancel", occurredAt: T0 + DAY });
    store.ingest({ ...base, providerEventId: "e4", kind: "subscription_started",
      subscriptionId: "s_dun", memberId: "m_dun", occurredAt: T0, periodEnd: T0 + 30 * DAY });
    store.ingest({ ...base, providerEventId: "e5", kind: "renewal_failed",
      subscriptionId: "s_dun", memberId: "m_dun", occurredAt: T0 + 2 * DAY });

    const signals = store.churnSignals(T0 + 10 * DAY);
    const byMember = new Map(signals.map((s) => [s.memberId, s]));
    expect(byMember.has("m_ok")).toBe(false); // healthy member: no signal
    expect(byMember.get("m_cancel")?.signal).toBe("cancel_scheduled_no_reversal");
    expect(byMember.get("m_dun")?.signal).toBe("dunning_in_progress");
    expect(byMember.get("m_cancel")?.daysUntilAccessLoss).toBe(20);
    store.close();
  });
});
