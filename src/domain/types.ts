/**
 * memberd — domain types
 *
 * Design principle (payments discipline): all provider webhooks are normalized
 * into a single NormalizedEvent shape and stored append-only / insert-once.
 * The current subscription state is a *projection*: a deterministic fold over
 * the ordered event log. It can always be rebuilt.
 */

export type Provider = "stripe" | "apple";

export type Tier = "free" | "standard" | "premium";

/** Normalized event kinds across Stripe + Apple App Store Server Notifications v2. */
export type EventKind =
  | "subscription_started" // first purchase (trial or paid)
  | "renewal_succeeded" // invoice.paid / DID_RENEW
  | "renewal_failed" // invoice.payment_failed / DID_FAIL_TO_RENEW
  | "grace_period_entered" // Apple billing grace / Stripe smart retries window
  | "cancel_scheduled" // auto-renew turned OFF (access continues to period end)
  | "cancel_unscheduled" // auto-renew turned back ON
  | "plan_changed" // upgrade / downgrade (may carry proration)
  | "expired" // period lapsed without renewal
  | "revoked" // refund / chargeback — immediate access loss
  | "reconciliation_correction"; // synthesized by the reconciler (audited)

export interface NormalizedEvent {
  /** Provider-scoped unique id — the idempotency key. */
  providerEventId: string;
  provider: Provider;
  kind: EventKind;
  /** Stable id linking events to one subscription (original_transaction_id / sub_xxx). */
  subscriptionId: string;
  memberId: string;
  /** Provider-reported occurrence time (ms epoch). Ordering key, NOT arrival time. */
  occurredAt: number;
  tier: Tier;
  /** End of the paid/entitled period this event establishes, if any (ms epoch). */
  periodEnd?: number;
  /** Provider-reported auto-renew flag, when the payload carries one. */
  autoRenew?: boolean;
  /** Free-form provider payload snapshot for audit. */
  raw?: unknown;
}

export type SubscriptionStatus =
  | "none" // no events yet
  | "trialing"
  | "active"
  | "past_due" // renewal failed, dunning in progress, access retained
  | "grace_period" // provider-granted grace window
  | "canceled" // auto-renew off; access until periodEnd
  | "expired" // period lapsed; no access
  | "revoked"; // refund/chargeback; no access

export interface SubscriptionProjection {
  subscriptionId: string;
  memberId: string;
  provider: Provider;
  status: SubscriptionStatus;
  tier: Tier;
  /** Access is granted while now < accessUntil (0 when no access). */
  accessUntil: number;
  cancelAtPeriodEnd: boolean;
  /** occurredAt of the last applied event — used for reconciliation drift checks. */
  lastEventAt: number;
  /** Number of events folded — cheap staleness/consistency signal. */
  eventCount: number;
}

export interface Entitlement {
  memberId: string;
  tier: Tier;
  hasAccess: boolean;
  /** Why the member has (or lost) access — surfaced to support tooling. */
  reason:
    | "no_subscription"
    | "trial"
    | "paid"
    | "dunning_retained"
    | "grace_retained"
    | "canceled_until_period_end"
    | "expired"
    | "revoked";
}
