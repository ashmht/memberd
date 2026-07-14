/**
 * The projection fold.
 *
 * INVARIANT: deriveProjection(events) is a pure, deterministic function of the
 * event *set*. Events are sorted by (occurredAt, providerEventId) before
 * folding, so ingestion order — including out-of-order webhook delivery — can
 * never change the result. Late events simply trigger a re-fold.
 *
 * This is the property the fuzzer verifies: for any permutation of any event
 * set, the projection is identical.
 */

import type {
  NormalizedEvent,
  SubscriptionProjection,
  SubscriptionStatus,
} from "./types.js";

/** Total, deterministic ordering for the event log. */
export function eventOrder(a: NormalizedEvent, b: NormalizedEvent): number {
  if (a.occurredAt !== b.occurredAt) return a.occurredAt - b.occurredAt;
  return a.providerEventId < b.providerEventId
    ? -1
    : a.providerEventId > b.providerEventId
      ? 1
      : 0;
}

function emptyProjection(subscriptionId: string): SubscriptionProjection {
  return {
    subscriptionId,
    memberId: "",
    provider: "stripe",
    status: "none",
    tier: "free",
    accessUntil: 0,
    cancelAtPeriodEnd: false,
    lastEventAt: 0,
    eventCount: 0,
  };
}

/**
 * Terminal-ish states that only specific events can leave.
 * `revoked` is fully terminal for a given subscriptionId: a refunded/charged-back
 * subscription never silently regains access; a genuine repurchase arrives from
 * the provider under a new subscriptionId (Stripe) or as a fresh
 * subscription_started (Apple resubscribe), which we allow explicitly.
 */
function applyEvent(
  p: SubscriptionProjection,
  e: NormalizedEvent,
): SubscriptionProjection {
  const next = { ...p, lastEventAt: e.occurredAt, eventCount: p.eventCount + 1 };
  next.memberId = e.memberId;
  next.provider = e.provider;

  const status = p.status;

  switch (e.kind) {
    case "subscription_started": {
      // Also covers Apple resubscribe-after-expiry.
      if (status === "revoked") {
        // Only a fresh start can leave revoked, and only if it occurs after
        // the revocation (guaranteed by sort order).
        return startFrom(next, e);
      }
      return startFrom(next, e);
    }

    case "renewal_succeeded": {
      if (status === "revoked") return next; // never resurrect via renewal
      next.status = "active";
      next.tier = e.tier;
      if (e.periodEnd !== undefined) next.accessUntil = e.periodEnd;
      // A successful renewal implies auto-renew is on.
      next.cancelAtPeriodEnd = false;
      return next;
    }

    case "renewal_failed": {
      if (!hasLiveAccess(status)) return next;
      next.status = "past_due";
      return next; // accessUntil unchanged: access retained during dunning
    }

    case "grace_period_entered": {
      if (!hasLiveAccess(status)) return next;
      next.status = "grace_period";
      if (e.periodEnd !== undefined) {
        next.accessUntil = Math.max(next.accessUntil, e.periodEnd);
      }
      return next;
    }

    case "cancel_scheduled": {
      if (!hasLiveAccess(status)) return next;
      next.status = "canceled";
      next.cancelAtPeriodEnd = true;
      return next; // access retained until accessUntil
    }

    case "cancel_unscheduled": {
      if (status !== "canceled") return next;
      next.status = "active";
      next.cancelAtPeriodEnd = false;
      return next;
    }

    case "plan_changed": {
      if (!hasLiveAccess(status)) return next;
      next.tier = e.tier;
      if (e.periodEnd !== undefined) next.accessUntil = e.periodEnd;
      // Stripe carries auto-renew flips on the same subscription.updated
      // payload as plan changes; honor them here so an un-cancel that rides
      // along with (or as) a plan change restores `active`.
      if (e.autoRenew === true && status === "canceled") {
        next.status = "active";
        next.cancelAtPeriodEnd = false;
      }
      return next;
    }

    case "expired": {
      if (status === "revoked") return next;
      next.status = "expired";
      next.accessUntil = Math.min(next.accessUntil, e.occurredAt);
      next.cancelAtPeriodEnd = false;
      return next;
    }

    case "revoked": {
      next.status = "revoked";
      next.accessUntil = 0; // immediate access loss
      next.cancelAtPeriodEnd = false;
      return next;
    }

    case "reconciliation_correction": {
      // Reconciler asserts provider truth as of e.occurredAt. Treated like any
      // other event: append-only, replayable, audited.
      next.tier = e.tier;
      if (e.periodEnd !== undefined) next.accessUntil = e.periodEnd;
      const asserted = (e.raw as { status?: SubscriptionStatus } | undefined)
        ?.status;
      if (asserted !== undefined) {
        next.status = asserted;
        // Keep the projection internally consistent with the asserted status.
        next.cancelAtPeriodEnd = asserted === "canceled";
      }
      return next;
    }
  }
}

function startFrom(
  next: SubscriptionProjection,
  e: NormalizedEvent,
): SubscriptionProjection {
  const isTrial =
    (e.raw as { trial?: boolean } | undefined)?.trial === true;
  next.status = isTrial ? "trialing" : "active";
  next.tier = e.tier;
  next.accessUntil = e.periodEnd ?? next.accessUntil;
  next.cancelAtPeriodEnd = false;
  return next;
}

function hasLiveAccess(s: SubscriptionStatus): boolean {
  return (
    s === "trialing" ||
    s === "active" ||
    s === "past_due" ||
    s === "grace_period" ||
    s === "canceled"
  );
}

/** Rebuild the projection for one subscription from its full event set. */
export function deriveProjection(
  subscriptionId: string,
  events: readonly NormalizedEvent[],
): SubscriptionProjection {
  const sorted = [...events].sort(eventOrder);
  let p = emptyProjection(subscriptionId);
  for (const e of sorted) {
    if (e.subscriptionId !== subscriptionId) {
      throw new Error(
        `event ${e.providerEventId} belongs to ${e.subscriptionId}, not ${subscriptionId}`,
      );
    }
    p = applyEvent(p, e);
  }
  return p;
}
