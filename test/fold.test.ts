import { describe, expect, it } from "vitest";
import { deriveProjection } from "../src/domain/fold.js";
import { resolveEntitlement } from "../src/domain/entitlements.js";
import type { NormalizedEvent } from "../src/domain/types.js";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

let seq = 0;
function ev(partial: Partial<NormalizedEvent> & { kind: NormalizedEvent["kind"] }): NormalizedEvent {
  seq += 1;
  return {
    provider: "stripe",
    providerEventId: `evt_${String(seq).padStart(4, "0")}`,
    subscriptionId: "sub_1",
    memberId: "member_1",
    occurredAt: T0 + seq * 1000,
    tier: "premium",
    ...partial,
  };
}

describe("subscription fold", () => {
  it("happy path: start -> renew -> renew keeps access moving forward", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "renewal_succeeded", occurredAt: T0 + 30 * DAY, periodEnd: T0 + 60 * DAY }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("active");
    expect(p.accessUntil).toBe(T0 + 60 * DAY);
  });

  it("cancel_scheduled retains access until period end, then expired removes it", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "cancel_scheduled", occurredAt: T0 + 5 * DAY }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("canceled");
    expect(p.cancelAtPeriodEnd).toBe(true);

    const mid = resolveEntitlement(p, T0 + 10 * DAY);
    expect(mid.hasAccess).toBe(true);
    expect(mid.reason).toBe("canceled_until_period_end");

    const after = resolveEntitlement(p, T0 + 31 * DAY);
    expect(after.hasAccess).toBe(false);
    expect(after.tier).toBe("free");
  });

  it("cancel then un-cancel restores active", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "cancel_scheduled", occurredAt: T0 + 5 * DAY }),
      ev({ kind: "cancel_unscheduled", occurredAt: T0 + 6 * DAY }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("active");
    expect(p.cancelAtPeriodEnd).toBe(false);
  });

  it("dunning: renewal_failed retains access within paid period only", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "renewal_failed", occurredAt: T0 + 30 * DAY - 1 }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("past_due");
    expect(resolveEntitlement(p, T0 + 29 * DAY).hasAccess).toBe(true);
    expect(resolveEntitlement(p, T0 + 31 * DAY).hasAccess).toBe(false);
  });

  it("grace period extends access", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "renewal_failed", occurredAt: T0 + 30 * DAY }),
      ev({ kind: "grace_period_entered", occurredAt: T0 + 30 * DAY + 1, periodEnd: T0 + 46 * DAY }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("grace_period");
    expect(resolveEntitlement(p, T0 + 40 * DAY).hasAccess).toBe(true);
    expect(resolveEntitlement(p, T0 + 40 * DAY).reason).toBe("grace_retained");
  });

  it("revoked is immediate and cannot be resurrected by a late renewal", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "revoked", occurredAt: T0 + 10 * DAY }),
      // Renewal event that occurred AFTER revocation (e.g. replayed webhook)
      ev({ kind: "renewal_succeeded", occurredAt: T0 + 11 * DAY, periodEnd: T0 + 60 * DAY }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("revoked");
    expect(resolveEntitlement(p, T0 + 12 * DAY).hasAccess).toBe(false);
    expect(resolveEntitlement(p, T0 + 12 * DAY).reason).toBe("revoked");
  });

  it("revoked CAN be followed by a genuine repurchase (subscription_started)", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "revoked", occurredAt: T0 + 10 * DAY }),
      ev({ kind: "subscription_started", occurredAt: T0 + 90 * DAY, periodEnd: T0 + 120 * DAY }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("active");
    expect(resolveEntitlement(p, T0 + 100 * DAY).hasAccess).toBe(true);
  });

  it("trial start resolves to trialing with trial reason", () => {
    const events = [
      ev({
        kind: "subscription_started",
        occurredAt: T0,
        periodEnd: T0 + 7 * DAY,
        raw: { trial: true },
      }),
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("trialing");
    expect(resolveEntitlement(p, T0 + 1 * DAY).reason).toBe("trial");
  });

  it("expired clamps accessUntil to the expiry moment", () => {
    const events = [
      ev({ kind: "subscription_started", occurredAt: T0, periodEnd: T0 + 30 * DAY }),
      ev({ kind: "expired", occurredAt: T0 + 20 * DAY }), // provider expired early
    ];
    const p = deriveProjection("sub_1", events);
    expect(p.status).toBe("expired");
    expect(p.accessUntil).toBeLessThanOrEqual(T0 + 20 * DAY);
  });

  it("rejects events for a different subscription", () => {
    const bad = [ev({ kind: "subscription_started", subscriptionId: "sub_OTHER" })];
    expect(() => deriveProjection("sub_1", bad)).toThrow();
  });
});
