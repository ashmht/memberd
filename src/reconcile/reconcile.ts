/**
 * Reconciliation.
 *
 * Providers are the source of truth for money; memberd is the source of truth
 * for access. Webhooks are at-least-once and can be lost entirely, so a
 * periodic reconciler pulls provider snapshots and compares them to our
 * projection.
 *
 * Key design decision: drift is NEVER fixed by mutating the projection row.
 * The reconciler synthesizes a `reconciliation_correction` NormalizedEvent
 * (append-only, audited, idempotent via a deterministic event id) and pushes
 * it through the exact same ingest path as a webhook. Convergence follows
 * from the fold's determinism, and there's a permanent audit trail of every
 * correction — an auditor can ask "how often do we drift, and why?"
 */

import type { Store } from "../store/db.js";
import type {
  NormalizedEvent,
  Provider,
  SubscriptionStatus,
  Tier,
} from "../domain/types.js";

/** What a provider snapshot API (Stripe GET /subscriptions, Apple Get Subscription Status) tells us. */
export interface ProviderSnapshot {
  provider: Provider;
  subscriptionId: string;
  memberId: string;
  status: SubscriptionStatus;
  tier: Tier;
  accessUntil: number;
  /** Provider's timestamp for this snapshot (ms epoch). */
  asOf: number;
}

export interface DriftReport {
  subscriptionId: string;
  field: "status" | "tier" | "accessUntil" | "missing_locally";
  local: string | number | undefined;
  provider: string | number;
}

export interface ReconcileResult {
  checked: number;
  drifted: DriftReport[];
  corrections: number;
}

export function reconcile(
  store: Store,
  snapshots: readonly ProviderSnapshot[],
): ReconcileResult {
  const drifted: DriftReport[] = [];
  let corrections = 0;

  for (const s of snapshots) {
    const local = store.projection(s.subscriptionId);

    const drifts: DriftReport[] = [];
    if (local === undefined) {
      drifts.push({
        subscriptionId: s.subscriptionId,
        field: "missing_locally",
        local: undefined,
        provider: s.status,
      });
    } else {
      // Ignore snapshots older than our latest applied event: the provider
      // read may have raced a webhook we already processed. Stale snapshots
      // must not roll state backwards.
      if (s.asOf <= local.lastEventAt) continue;

      if (local.status !== s.status) {
        drifts.push({
          subscriptionId: s.subscriptionId,
          field: "status",
          local: local.status,
          provider: s.status,
        });
      }
      if (local.tier !== s.tier) {
        drifts.push({
          subscriptionId: s.subscriptionId,
          field: "tier",
          local: local.tier,
          provider: s.tier,
        });
      }
      if (local.accessUntil !== s.accessUntil) {
        drifts.push({
          subscriptionId: s.subscriptionId,
          field: "accessUntil",
          local: local.accessUntil,
          provider: s.accessUntil,
        });
      }
    }

    if (drifts.length === 0) continue;
    drifted.push(...drifts);

    const correction: NormalizedEvent = {
      provider: s.provider,
      // Deterministic id: re-running the reconciler on the same snapshot is a
      // no-op (duplicate), so reconciliation itself is idempotent.
      providerEventId: `recon:${s.subscriptionId}:${s.asOf}`,
      kind: "reconciliation_correction",
      subscriptionId: s.subscriptionId,
      memberId: s.memberId,
      occurredAt: s.asOf,
      tier: s.tier,
      periodEnd: s.accessUntil,
      raw: { status: s.status, drifts },
    };
    if (store.ingest(correction) === "applied") corrections += 1;
  }

  return { checked: snapshots.length, drifted, corrections };
}
