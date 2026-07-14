/**
 * Property tests for the core invariants:
 *
 *   P1 (order independence): for ANY set of events, ANY delivery order yields
 *       the identical projection. This is what makes at-least-once,
 *       out-of-order webhook delivery safe.
 *
 *   P2 (idempotency): re-delivering any subset of already-seen events through
 *       the real Store changes nothing.
 *
 *   P3 (entitlement safety): access is never granted after `accessUntil`, and
 *       a revoked subscription never grants access at any time.
 */

import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { deriveProjection } from "../src/domain/fold.js";
import { resolveEntitlement } from "../src/domain/entitlements.js";
import { Store } from "../src/store/db.js";
import type { EventKind, NormalizedEvent, Tier } from "../src/domain/types.js";

const T0 = 1_700_000_000_000;
const DAY = 86_400_000;

const kinds: EventKind[] = [
  "subscription_started",
  "renewal_succeeded",
  "renewal_failed",
  "grace_period_entered",
  "cancel_scheduled",
  "cancel_unscheduled",
  "plan_changed",
  "expired",
  "revoked",
];
const tiers: Tier[] = ["standard", "premium"];

/** Arbitrary event stream for one subscription with unique ids and distinct times. */
const eventStream = fc
  .array(
    fc.record({
      kind: fc.constantFrom(...kinds),
      tier: fc.constantFrom(...tiers),
      dayOffset: fc.integer({ min: 0, max: 365 }),
      periodDays: fc.option(fc.integer({ min: 1, max: 60 }), { nil: undefined }),
      trial: fc.boolean(),
    }),
    { minLength: 1, maxLength: 12 },
  )
  .map((specs) =>
    specs.map((s, i): NormalizedEvent => {
      const e: NormalizedEvent = {
        provider: "stripe",
        providerEventId: `evt_${String(i).padStart(3, "0")}`,
        kind: s.kind,
        subscriptionId: "sub_p",
        memberId: "m_p",
        // occurredAt collisions are allowed on purpose: the (occurredAt, id)
        // tiebreaker must keep the fold deterministic even then.
        occurredAt: T0 + s.dayOffset * DAY,
        tier: s.tier,
        raw: { trial: s.trial },
      };
      if (s.periodDays !== undefined) {
        e.periodEnd = T0 + (s.dayOffset + s.periodDays) * DAY;
      }
      return e;
    }),
  );

describe("P1: projection is independent of delivery order", () => {
  it("any permutation of any event set folds to the same projection", () => {
    fc.assert(
      fc.property(
        eventStream.chain((events) =>
          fc.tuple(fc.constant(events), fc.shuffledSubarray(events, { minLength: events.length })),
        ),
        ([original, shuffled]) => {
          const a = deriveProjection("sub_p", original);
          const b = deriveProjection("sub_p", shuffled);
          expect(b).toEqual(a);
        },
      ),
      { numRuns: 500 },
    );
  });
});

describe("P2: Store ingest is idempotent under redelivery", () => {
  it("redelivering any events (in any order) changes nothing", () => {
    fc.assert(
      fc.property(
        eventStream.chain((events) =>
          fc.tuple(
            fc.constant(events),
            fc.shuffledSubarray(events, { minLength: 1 }), // redelivery subset
          ),
        ),
        ([events, redelivery]) => {
          const store = new Store();
          try {
            for (const e of events) expect(store.ingest(e)).toBe("applied");
            const before = store.projection("sub_p");
            for (const e of redelivery) expect(store.ingest(e)).toBe("duplicate");
            const after = store.projection("sub_p");
            expect(after).toEqual(before);
          } finally {
            store.close();
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});

describe("P3: entitlement safety", () => {
  it("never grants access at or after accessUntil; revoked never grants access", () => {
    fc.assert(
      fc.property(
        eventStream,
        fc.integer({ min: -10, max: 500 }),
        (events, probeDay) => {
          const p = deriveProjection("sub_p", events);
          const now = T0 + probeDay * DAY;
          const ent = resolveEntitlement(p, now);
          if (ent.hasAccess) {
            expect(now).toBeLessThan(p.accessUntil);
            expect(p.status).not.toBe("revoked");
            expect(p.status).not.toBe("expired");
          }
          if (p.status === "revoked") expect(ent.hasAccess).toBe(false);
        },
      ),
      { numRuns: 500 },
    );
  });
});
