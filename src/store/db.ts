/**
 * Storage layer.
 *
 * Two tables, Phantom-style discipline:
 *   provider_events — append-only, insert-once. UNIQUE(provider, provider_event_id)
 *                     IS the idempotency mechanism. No UPDATE or DELETE ever.
 *   subscriptions   — the single mutable projection row per subscription,
 *                     rebuildable at any time from provider_events.
 *
 * SQLite here for a hermetic, testable core; the SQL is deliberately
 * Postgres-portable (swap AUTOINCREMENT for IDENTITY, TEXT for JSONB).
 */

import Database from "better-sqlite3";
import type { NormalizedEvent, SubscriptionProjection } from "../domain/types.js";
import { deriveProjection } from "../domain/fold.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS provider_events (
  id                 INTEGER PRIMARY KEY AUTOINCREMENT,
  provider           TEXT NOT NULL,
  provider_event_id  TEXT NOT NULL,
  kind               TEXT NOT NULL,
  subscription_id    TEXT NOT NULL,
  member_id          TEXT NOT NULL,
  occurred_at        INTEGER NOT NULL,
  tier               TEXT NOT NULL,
  period_end         INTEGER,
  auto_renew         INTEGER,
  raw                TEXT,
  ingested_at        INTEGER NOT NULL,
  UNIQUE (provider, provider_event_id)
);
CREATE INDEX IF NOT EXISTS idx_events_sub ON provider_events (subscription_id, occurred_at);

CREATE TABLE IF NOT EXISTS subscriptions (
  subscription_id       TEXT PRIMARY KEY,
  member_id             TEXT NOT NULL,
  provider              TEXT NOT NULL,
  status                TEXT NOT NULL,
  tier                  TEXT NOT NULL,
  access_until          INTEGER NOT NULL,
  cancel_at_period_end  INTEGER NOT NULL,
  last_event_at         INTEGER NOT NULL,
  event_count           INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_subs_member ON subscriptions (member_id);

-- Payloads we could not (or refused to) normalize. Never dropped silently:
-- a human or a backfill job works this queue down.
CREATE TABLE IF NOT EXISTS dead_letters (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  provider    TEXT NOT NULL,
  reason      TEXT NOT NULL,
  payload     TEXT NOT NULL,
  received_at INTEGER NOT NULL
);
`;

export type IngestResult = "applied" | "duplicate";

export class Store {
  private db: Database.Database;

  constructor(path = ":memory:") {
    this.db = new Database(path);
    this.db.pragma("journal_mode = WAL");
    this.db.exec(SCHEMA);
  }

  /**
   * Idempotent, transactional ingest:
   *   1. INSERT the event; a unique-constraint hit means we've seen it — stop.
   *   2. Re-derive the projection from the FULL ordered event log for this
   *      subscription (out-of-order arrival therefore cannot corrupt state).
   *   3. UPSERT the projection row.
   * All inside one transaction, so a concurrent duplicate can't double-apply.
   */
  ingest(e: NormalizedEvent): IngestResult {
    const tx = this.db.transaction((ev: NormalizedEvent): IngestResult => {
      const inserted = this.db
        .prepare(
          `INSERT INTO provider_events
             (provider, provider_event_id, kind, subscription_id, member_id,
              occurred_at, tier, period_end, auto_renew, raw, ingested_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (provider, provider_event_id) DO NOTHING`,
        )
        .run(
          ev.provider,
          ev.providerEventId,
          ev.kind,
          ev.subscriptionId,
          ev.memberId,
          ev.occurredAt,
          ev.tier,
          ev.periodEnd ?? null,
          ev.autoRenew === undefined ? null : ev.autoRenew ? 1 : 0,
          ev.raw === undefined ? null : JSON.stringify(ev.raw),
          Date.now(),
        );
      if (inserted.changes === 0) return "duplicate";
      this.reproject(ev.subscriptionId);
      return "applied";
    });
    return tx(e);
  }

  /** Rebuild and persist the projection from the event log. */
  reproject(subscriptionId: string): SubscriptionProjection {
    const events = this.eventsFor(subscriptionId);
    const p = deriveProjection(subscriptionId, events);
    this.db
      .prepare(
        `INSERT INTO subscriptions
           (subscription_id, member_id, provider, status, tier, access_until,
            cancel_at_period_end, last_event_at, event_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (subscription_id) DO UPDATE SET
           member_id = excluded.member_id,
           provider = excluded.provider,
           status = excluded.status,
           tier = excluded.tier,
           access_until = excluded.access_until,
           cancel_at_period_end = excluded.cancel_at_period_end,
           last_event_at = excluded.last_event_at,
           event_count = excluded.event_count,
           updated_at = excluded.updated_at`,
      )
      .run(
        p.subscriptionId,
        p.memberId,
        p.provider,
        p.status,
        p.tier,
        p.accessUntil,
        p.cancelAtPeriodEnd ? 1 : 0,
        p.lastEventAt,
        p.eventCount,
        Date.now(),
      );
    return p;
  }

  eventsFor(subscriptionId: string): NormalizedEvent[] {
    const rows = this.db
      .prepare(
        `SELECT provider, provider_event_id, kind, subscription_id, member_id,
                occurred_at, tier, period_end, auto_renew, raw
         FROM provider_events WHERE subscription_id = ?`,
      )
      .all(subscriptionId) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const e: NormalizedEvent = {
        provider: r["provider"] as NormalizedEvent["provider"],
        providerEventId: r["provider_event_id"] as string,
        kind: r["kind"] as NormalizedEvent["kind"],
        subscriptionId: r["subscription_id"] as string,
        memberId: r["member_id"] as string,
        occurredAt: r["occurred_at"] as number,
        tier: r["tier"] as NormalizedEvent["tier"],
      };
      if (r["period_end"] !== null) e.periodEnd = r["period_end"] as number;
      if (r["auto_renew"] !== null) e.autoRenew = (r["auto_renew"] as number) === 1;
      if (r["raw"] !== null) e.raw = JSON.parse(r["raw"] as string);
      return e;
    });
  }

  projection(subscriptionId: string): SubscriptionProjection | undefined {
    const r = this.db
      .prepare(`SELECT * FROM subscriptions WHERE subscription_id = ?`)
      .get(subscriptionId) as Record<string, unknown> | undefined;
    if (r === undefined) return undefined;
    return {
      subscriptionId: r["subscription_id"] as string,
      memberId: r["member_id"] as string,
      provider: r["provider"] as SubscriptionProjection["provider"],
      status: r["status"] as SubscriptionProjection["status"],
      tier: r["tier"] as SubscriptionProjection["tier"],
      accessUntil: r["access_until"] as number,
      cancelAtPeriodEnd: (r["cancel_at_period_end"] as number) === 1,
      lastEventAt: r["last_event_at"] as number,
      eventCount: r["event_count"] as number,
    };
  }

  /** All projections for a member (a member can hold Stripe + Apple subs). */
  projectionsForMember(memberId: string): SubscriptionProjection[] {
    const rows = this.db
      .prepare(`SELECT subscription_id FROM subscriptions WHERE member_id = ?`)
      .all(memberId) as Array<{ subscription_id: string }>;
    return rows
      .map((r) => this.projection(r.subscription_id))
      .filter((p): p is SubscriptionProjection => p !== undefined);
  }

  deadLetter(provider: string, reason: string, payload: unknown): void {
    this.db
      .prepare(
        `INSERT INTO dead_letters (provider, reason, payload, received_at)
         VALUES (?, ?, ?, ?)`,
      )
      .run(provider, reason, JSON.stringify(payload), Date.now());
  }

  deadLetters(): Array<{ provider: string; reason: string; payload: unknown }> {
    const rows = this.db
      .prepare(`SELECT provider, reason, payload FROM dead_letters ORDER BY id`)
      .all() as Array<{ provider: string; reason: string; payload: string }>;
    return rows.map((r) => ({
      provider: r.provider,
      reason: r.reason,
      payload: JSON.parse(r.payload),
    }));
  }

  /**
   * Churn-risk signals for Member Experience tooling, straight off the
   * projection table. Cheap enough to run on every dashboard refresh.
   */
  churnSignals(now: number): ChurnSignal[] {
    const rows = this.db
      .prepare(
        `SELECT subscription_id, member_id, status, tier, access_until
         FROM subscriptions
         WHERE status IN ('canceled', 'past_due', 'grace_period')
           AND access_until > ?`,
      )
      .all(now) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const status = r["status"] as string;
      const accessUntil = r["access_until"] as number;
      return {
        memberId: r["member_id"] as string,
        subscriptionId: r["subscription_id"] as string,
        tier: r["tier"] as ChurnSignal["tier"],
        signal:
          status === "canceled"
            ? "cancel_scheduled_no_reversal"
            : status === "past_due"
              ? "dunning_in_progress"
              : "billing_grace",
        daysUntilAccessLoss: Math.ceil((accessUntil - now) / 86_400_000),
      } satisfies ChurnSignal;
    });
  }

  close(): void {
    this.db.close();
  }
}

export interface ChurnSignal {
  memberId: string;
  subscriptionId: string;
  tier: "free" | "standard" | "premium";
  signal: "cancel_scheduled_no_reversal" | "dunning_in_progress" | "billing_grace";
  /** The retention-offer window: days until this member loses access. */
  daysUntilAccessLoss: number;
}
