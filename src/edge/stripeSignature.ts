/**
 * Stripe webhook signature verification (Stripe-Signature header, scheme v1).
 *
 * Implemented from the spec rather than the SDK so every decision is visible:
 *   - signed payload is `${t}.${rawBody}` — the RAW request bytes, never a
 *     re-serialized JSON object (re-serialization breaks signatures and is
 *     the classic integration bug).
 *   - HMAC-SHA256, hex, compared with crypto.timingSafeEqual — a plain `===`
 *     leaks a timing oracle.
 *   - the header may carry MULTIPLE v1 signatures (key rotation): accept if
 *     ANY verifies.
 *   - timestamp tolerance (default 5 min) bounds replay of captured payloads.
 *     Note this bounds replay of the HTTP request; event-level idempotency is
 *     still owned by the store's unique constraint — defense in depth.
 */

import { createHmac, timingSafeEqual } from "node:crypto";

export interface StripeVerifyOptions {
  /** Max allowed age of the signature timestamp, seconds. Default 300. */
  toleranceSec?: number;
  /** Injectable clock (ms epoch) for tests. */
  now?: () => number;
}

export type StripeVerifyResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: "malformed_header" | "stale_timestamp" | "no_matching_signature" };

export function verifyStripeSignature(
  rawBody: string | Buffer,
  signatureHeader: string,
  webhookSecret: string,
  opts: StripeVerifyOptions = {},
): StripeVerifyResult {
  const toleranceSec = opts.toleranceSec ?? 300;
  const nowMs = (opts.now ?? Date.now)();

  let timestamp: number | undefined;
  const candidates: Buffer[] = [];

  for (const part of signatureHeader.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      const t = Number(value);
      if (Number.isFinite(t)) timestamp = t;
    } else if (key === "v1" && /^[0-9a-f]{64}$/.test(value)) {
      candidates.push(Buffer.from(value, "hex"));
    }
  }

  if (timestamp === undefined || candidates.length === 0) {
    return { ok: false, reason: "malformed_header" };
  }
  if (Math.abs(nowMs / 1000 - timestamp) > toleranceSec) {
    return { ok: false, reason: "stale_timestamp" };
  }

  const body = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const expected = createHmac("sha256", webhookSecret)
    .update(`${timestamp}.`)
    .update(body)
    .digest();

  for (const candidate of candidates) {
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) {
      return { ok: true, timestamp };
    }
  }
  return { ok: false, reason: "no_matching_signature" };
}
