/**
 * Provider payload normalization.
 *
 * One narrow seam per provider that maps raw webhook payloads into
 * NormalizedEvent. Everything downstream (fold, entitlements, reconciler)
 * is provider-agnostic. Unknown event types return undefined — logged and
 * archived by the caller, never dropped silently.
 *
 * Payload shapes are the minimal subset of the real APIs needed here;
 * signature verification (Stripe-Signature / JWS x5c chain for Apple) is a
 * transport concern handled at the HTTP edge, before this layer.
 */

import type { EventKind, NormalizedEvent, Tier } from "../domain/types.js";

// ---------------------------------------------------------------------------
// Stripe
// ---------------------------------------------------------------------------

export interface StripeWebhook {
  id: string; // evt_...
  type: string; // e.g. "invoice.paid"
  created: number; // seconds epoch
  data: {
    object: {
      id: string; // sub_... or in_...
      subscription?: string; // present on invoices
      customer: string;
      current_period_end?: number; // seconds epoch
      cancel_at_period_end?: boolean;
      status?: string;
      /** On charge objects: true only when FULLY refunded. */
      refunded?: boolean;
      metadata?: Record<string, string>;
      plan?: { nickname?: string };
    };
  };
}

const STRIPE_KIND: Record<string, EventKind> = {
  "customer.subscription.created": "subscription_started",
  "invoice.paid": "renewal_succeeded",
  "invoice.payment_failed": "renewal_failed",
  "customer.subscription.updated": "plan_changed",
  "customer.subscription.deleted": "expired",
  "charge.refunded": "revoked",
  "charge.dispute.created": "revoked",
};

export function normalizeStripe(w: StripeWebhook): NormalizedEvent | undefined {
  let kind = STRIPE_KIND[w.type];
  if (kind === undefined) return undefined;

  const o = w.data.object;

  // Charge-scoped events (refund / dispute) revoke a SUBSCRIPTION. If the
  // charge doesn't reference one, there is nothing to revoke here — falling
  // back to the charge id would revoke a phantom subscription while the real
  // one keeps access. Return undefined so the edge dead-letters it for a
  // human (production would resolve charge -> invoice -> subscription).
  if (w.type.startsWith("charge.")) {
    if (o.subscription === undefined) return undefined;
    // Stripe fires charge.refunded on PARTIAL refunds too; `refunded` is true
    // only when the charge is fully refunded. Partial refunds must not
    // revoke access.
    if (w.type === "charge.refunded" && o.refunded !== true) return undefined;
  }

  const subscriptionId = o.subscription ?? o.id;

  // subscription.updated carries cancel_at_period_end flips as well as plan
  // changes — disambiguate here so the fold stays simple.
  if (w.type === "customer.subscription.updated") {
    if (o.cancel_at_period_end === true) kind = "cancel_scheduled";
  }

  const e: NormalizedEvent = {
    provider: "stripe",
    providerEventId: w.id,
    kind,
    subscriptionId,
    memberId: o.metadata?.["member_id"] ?? o.customer,
    occurredAt: w.created * 1000,
    tier: tierFromPlan(o.plan?.nickname),
    raw: { stripeType: w.type, status: o.status },
  };
  if (o.current_period_end !== undefined) {
    e.periodEnd = o.current_period_end * 1000;
  }
  if (o.cancel_at_period_end !== undefined) {
    e.autoRenew = !o.cancel_at_period_end;
  }
  return e;
}

// ---------------------------------------------------------------------------
// Apple — App Store Server Notifications v2 (decoded JWS payload)
// ---------------------------------------------------------------------------

export interface AppleNotificationV2 {
  notificationUUID: string;
  notificationType: string; // e.g. "DID_RENEW"
  subtype?: string; // e.g. "AUTO_RENEW_DISABLED"
  signedDate: number; // ms epoch
  data: {
    originalTransactionId: string;
    appAccountToken?: string; // maps to our member_id
    productId: string; // e.g. "com.raya.premium.monthly"
    expiresDate?: number; // ms epoch
    offerType?: number;
    isTrial?: boolean;
  };
}

export function normalizeApple(
  n: AppleNotificationV2,
): NormalizedEvent | undefined {
  const kind = appleKind(n.notificationType, n.subtype);
  if (kind === undefined) return undefined;

  const e: NormalizedEvent = {
    provider: "apple",
    providerEventId: n.notificationUUID,
    kind,
    subscriptionId: n.data.originalTransactionId,
    memberId: n.data.appAccountToken ?? n.data.originalTransactionId,
    occurredAt: n.signedDate,
    tier: tierFromProductId(n.data.productId),
    raw: {
      appleType: n.notificationType,
      subtype: n.subtype,
      trial: n.data.isTrial === true,
    },
  };
  if (n.data.expiresDate !== undefined) e.periodEnd = n.data.expiresDate;
  return e;
}

function appleKind(type: string, subtype?: string): EventKind | undefined {
  switch (type) {
    case "SUBSCRIBED":
      return "subscription_started";
    case "DID_RENEW":
      return "renewal_succeeded";
    case "DID_FAIL_TO_RENEW":
      return subtype === "GRACE_PERIOD" ? "grace_period_entered" : "renewal_failed";
    case "GRACE_PERIOD_EXPIRED":
      return "expired";
    case "DID_CHANGE_RENEWAL_STATUS":
      return subtype === "AUTO_RENEW_DISABLED"
        ? "cancel_scheduled"
        : "cancel_unscheduled";
    case "DID_CHANGE_RENEWAL_PREF":
      return "plan_changed";
    case "EXPIRED":
      return "expired";
    case "REFUND":
      return "revoked";
    case "REVOKE":
      return "revoked";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// Tier mapping
// ---------------------------------------------------------------------------

function tierFromPlan(nickname: string | undefined): Tier {
  if (nickname === undefined) return "standard";
  const n = nickname.toLowerCase();
  if (n.includes("premium")) return "premium";
  if (n.includes("standard")) return "standard";
  return "standard";
}

function tierFromProductId(productId: string): Tier {
  const p = productId.toLowerCase();
  if (p.includes("premium")) return "premium";
  return "standard";
}
