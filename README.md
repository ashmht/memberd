# memberd

Subscription lifecycle & entitlement engine for a B2C membership product.
Normalizes **Stripe** and **Apple App Store Server Notifications v2** webhooks
into a single append-only event log and derives member entitlements as a
deterministic projection.

```
Stripe webhooks ──→ HMAC verify (timing-safe, tolerance, multi-sig) ──┐
                                                                      ├─→ normalize ─→ provider_events (append-only)
Apple ASSN v2 ────→ JWS verify (x5c chain → pinned root, ES256) ─────┘        │
                                        unmapped/unresolvable → dead_letters  │
                                                                              ▼  deterministic fold
Provider snapshot APIs ─→ reconciler ─→ subscriptions (projection, rebuildable)
                                         │
                                         ▼
                              resolveEntitlement(projection, now)
```

## Design decisions

**1. State is a fold, not a mutation.**
The `subscriptions` row is a projection: `fold(sort(events))`. Webhook
handlers never write state directly — they append an event and re-derive.
Consequences:

- **Out-of-order delivery is safe by construction.** Stripe and Apple both
  deliver at-least-once with no ordering guarantee. Since the fold sorts by
  `(occurredAt, providerEventId)`, delivery order cannot change the result.
  Verified by property test P1: *any permutation of any event set yields an
  identical projection* (500 randomized runs).
- **Idempotency is one unique constraint.** `UNIQUE(provider,
  provider_event_id)` — a redelivered webhook is a no-op. Property test P2
  redelivers random subsets through the real store and asserts nothing moves.
- **Every state is explainable.** Support tooling can replay the exact event
  sequence that produced a member's current access.

**2. Reconciliation converges through the same door.**
Webhooks get lost. The reconciler diffs provider snapshots against
projections, and repairs drift by synthesizing a `reconciliation_correction`
*event* — never by mutating the row. Correction ids are deterministic
(`recon:<sub>:<asOf>`), so re-running the reconciler is idempotent, and stale
snapshots (older than the last applied event) are ignored so a racing read
can't roll state backwards. Every correction is a permanent audit record:
you can query *how often* you drift and *why*.

**3. Revocation is one-way.**
A refund/chargeback (`revoked`) drops access immediately and cannot be
resurrected by a replayed renewal webhook — only an explicit
`subscription_started` (a genuine repurchase) leaves that state. Property
test P3 asserts a revoked projection never grants access at any probe time.

**4. Money is integer cents, time is integer ms.**
Proration (`prorate`) floors both credit and charge — the platform never
over-credits or over-charges by a rounding artifact, and the invariant is
tested at ugly time boundaries.

**5. Access ≠ status.**
Entitlement is a pure function of `(projection, now)`. Dunning (`past_due`)
and billing grace retain access, but never past the paid-through date.
`now` is a parameter, so "what did this member have on March 3rd?" is a unit
test, not an archaeology project.

## Security edge

- **Stripe**: `Stripe-Signature` verified from the spec — HMAC-SHA256 over the
  RAW bytes, `crypto.timingSafeEqual` (no timing oracle), multiple `v1`
  signatures accepted (key rotation), timestamp tolerance bounds HTTP replay.
  Event-level idempotency is still owned by the store's unique constraint —
  defense in depth, not either/or.
- **Apple**: full JWS x5c verification — chain linkage and validity windows,
  trust anchored at a **pinned root fingerprint** (an internally-consistent
  attacker chain is still rejected), `alg` hard-locked to ES256 (no
  `alg: none` downgrade), payload parsed only after the signature is trusted.
  Tested against a locally generated cert chain, including downgrade and
  tampered-payload attacks.
- **Dead letters**: signed-but-unmappable payloads are archived, never
  silently dropped, and the provider gets a 200 so it stops retrying.

## Adversarial review pass — 4 bugs found & fixed

The initial build passed typecheck and 23 tests. A hostile re-read plus a
stateful model-based fuzzer found four real bugs before any interviewer could:

1. **Stripe un-cancel silently dropped.** `cancel_at_period_end → false`
   normalized to `plan_changed`, which never restored `canceled → active`.
   A member who canceled and changed their mind stayed canceled forever —
   silent revenue loss. Fix: payloads carry `autoRenew`; the fold honors it.
2. **Phantom revocation target.** `charge.refunded` without a `subscription`
   reference fell back to the charge id, "revoking" a subscription that
   doesn't exist while the real one kept access. Fix: unresolvable charge
   events dead-letter for human/backfill resolution.
3. **Partial refunds revoked full access.** Stripe fires `charge.refunded`
   for partial refunds too; only `refunded: true` (fully refunded) revokes.
4. **Field lost in the store round-trip.** The `autoRenew` fix (bug 1) passed
   in the pure fold but failed through the store: `eventsFor()` rebuilt
   events from SQLite and the column didn't exist, so reprojection silently
   dropped the field. Caught by the regression test; the class of bug is now
   guarded by the model-based fuzzer, which asserts
   `store.projection == deriveProjection(acceptedEvents)` after **every step**
   of random ingest/redeliver/reconcile interleavings.

## Layout

```
src/domain/types.ts        normalized event + projection types
src/domain/fold.ts         the deterministic fold (core invariant lives here)
src/domain/entitlements.ts pure (projection, now) → entitlement
src/domain/proration.ts    integer-cent mid-cycle plan-change math
src/ingest/normalize.ts    Stripe + Apple ASSN v2 → NormalizedEvent
src/store/db.ts            SQLite store: append-only events + projection upsert
src/reconcile/reconcile.ts drift detection → correction events
src/edge/stripeSignature.ts timing-safe Stripe HMAC verification
src/edge/appleJws.ts       Apple JWS x5c chain verification (pinned root)
src/edge/pipeline.ts       verify → normalize → ingest | dead-letter
test/                      unit + integration + property + model-based fuzz
test/fixtures/             locally generated EC cert chain for JWS tests
```

## Run

```bash
npm install
npm run typecheck   # tsc --strict, noUncheckedIndexedAccess, exactOptionalPropertyTypes
npm test            # 42 tests incl. ~1,250 property/fuzz executions
```

## Deliberate scope cuts (and what production adds)

- **HTTP framework**: the edge is framework-agnostic (`handleStripeWebhook` /
  `handleAppleNotification` take raw bytes + headers); binding to Express or
  Fastify is a ten-line adapter. The one transport rule: pass the RAW body —
  JSON-re-serializing middleware breaks Stripe signatures.
- **Apple payload nesting**: real ASSN v2 nests `signedTransactionInfo` as an
  inner JWS; verification is the same `verifyAppleJws` applied twice.
- **Postgres**: SQLite keeps tests hermetic; the SQL is written to port
  (swap AUTOINCREMENT → IDENTITY, TEXT raw → JSONB, and rely on
  `INSERT ... ON CONFLICT DO NOTHING` which is identical).
- **Queues**: because ingestion is order-independent and idempotent, the queue
  in front of this system needs *no* ordering or exactly-once guarantees —
  that requirement was designed away rather than bought with infrastructure.
- **Dunning schedule / retention offers**: the event model already carries
  what a churn-risk scorer needs (`renewal_failed` streaks, `cancel_scheduled`
  without `cancel_unscheduled`); scoring is a read-side concern.
