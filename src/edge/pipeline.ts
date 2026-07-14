/**
 * The webhook edge: raw HTTP body -> verified -> normalized -> ingested.
 *
 * Framework-agnostic on purpose (pass rawBody + headers from Express/Fastify/
 * Lambda — anything). The one transport rule that matters: hand this the RAW
 * request bytes. Body-parsing middleware that re-serializes JSON breaks
 * Stripe signatures.
 *
 * Outcomes are a closed set — callers switch on `outcome` and map to HTTP:
 *   applied / duplicate / dead_lettered -> 200 (provider must not retry)
 *   rejected (bad signature)            -> 400
 */

import type { Store } from "../store/db.js";
import {
  normalizeApple,
  normalizeStripe,
  type AppleNotificationV2,
  type StripeWebhook,
} from "../ingest/normalize.js";
import { verifyStripeSignature, type StripeVerifyOptions } from "./stripeSignature.js";
import { verifyAppleJws } from "./appleJws.js";

export type EdgeOutcome =
  | { outcome: "applied"; subscriptionId: string }
  | { outcome: "duplicate"; subscriptionId: string }
  | { outcome: "dead_lettered"; reason: string }
  | { outcome: "rejected"; reason: string };

export function handleStripeWebhook(
  store: Store,
  rawBody: string,
  signatureHeader: string,
  webhookSecret: string,
  opts?: StripeVerifyOptions,
): EdgeOutcome {
  const sig = verifyStripeSignature(rawBody, signatureHeader, webhookSecret, opts);
  if (!sig.ok) return { outcome: "rejected", reason: sig.reason };

  let payload: StripeWebhook;
  try {
    payload = JSON.parse(rawBody) as StripeWebhook;
  } catch {
    // Signed but unparseable: keep it for forensics, don't make Stripe retry.
    store.deadLetter("stripe", "unparseable_json", rawBody);
    return { outcome: "dead_lettered", reason: "unparseable_json" };
  }

  const event = normalizeStripe(payload);
  if (event === undefined) {
    store.deadLetter("stripe", `unmapped_type:${payload.type}`, payload);
    return { outcome: "dead_lettered", reason: `unmapped_type:${payload.type}` };
  }

  const result = store.ingest(event);
  return { outcome: result, subscriptionId: event.subscriptionId };
}

export function handleAppleNotification(
  store: Store,
  signedPayload: string,
  pinnedRootFingerprints: readonly string[],
  now: Date = new Date(),
): EdgeOutcome {
  const verified = verifyAppleJws(signedPayload, pinnedRootFingerprints, now);
  if (!verified.ok) return { outcome: "rejected", reason: verified.reason };

  const n = verified.payload as AppleNotificationV2;
  const event = normalizeApple(n);
  if (event === undefined) {
    store.deadLetter("apple", `unmapped_type:${n.notificationType}`, n);
    return {
      outcome: "dead_lettered",
      reason: `unmapped_type:${n.notificationType}`,
    };
  }

  const result = store.ingest(event);
  return { outcome: result, subscriptionId: event.subscriptionId };
}
