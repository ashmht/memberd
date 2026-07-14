/**
 * Entitlement resolution.
 *
 * Pure function of (projection, now). No I/O, no hidden clock — `now` is a
 * parameter so tests and support tooling can ask "what did this member have
 * access to at time T?"
 */

import type { Entitlement, SubscriptionProjection } from "./types.js";

export function resolveEntitlement(
  p: SubscriptionProjection | undefined,
  now: number,
): Entitlement {
  if (p === undefined || p.status === "none") {
    return {
      memberId: p?.memberId ?? "",
      tier: "free",
      hasAccess: false,
      reason: "no_subscription",
    };
  }

  const within = now < p.accessUntil;
  const base = { memberId: p.memberId, tier: p.tier } as const;

  switch (p.status) {
    case "trialing":
      return within
        ? { ...base, hasAccess: true, reason: "trial" }
        : { ...base, tier: "free", hasAccess: false, reason: "expired" };
    case "active":
      return within
        ? { ...base, hasAccess: true, reason: "paid" }
        : { ...base, tier: "free", hasAccess: false, reason: "expired" };
    case "past_due":
      // Access retained during dunning, but never past the paid-through date.
      return within
        ? { ...base, hasAccess: true, reason: "dunning_retained" }
        : { ...base, tier: "free", hasAccess: false, reason: "expired" };
    case "grace_period":
      return within
        ? { ...base, hasAccess: true, reason: "grace_retained" }
        : { ...base, tier: "free", hasAccess: false, reason: "expired" };
    case "canceled":
      return within
        ? { ...base, hasAccess: true, reason: "canceled_until_period_end" }
        : { ...base, tier: "free", hasAccess: false, reason: "expired" };
    case "expired":
      return { ...base, tier: "free", hasAccess: false, reason: "expired" };
    case "revoked":
      return { ...base, tier: "free", hasAccess: false, reason: "revoked" };
  }
}
