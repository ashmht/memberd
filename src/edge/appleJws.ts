/**
 * Apple App Store Server Notification v2 verification.
 *
 * Apple delivers `signedPayload`: a JWS whose header carries an x5c
 * certificate chain [leaf, intermediate(s)..., root]. Verification, in order:
 *
 *   1. Parse the chain; verify each cert is signed by its successor
 *      (leaf <- intermediate <- root) and is within its validity window.
 *   2. Anchor trust: the FINAL cert's SHA-256 fingerprint must match a pinned
 *      root fingerprint (Apple Root CA G3 in production; injectable here so
 *      tests can pin their own root). Trust comes from the pin, never from
 *      the chain merely being internally consistent — a chain that validates
 *      to an attacker's root is internally consistent too.
 *   3. Verify the JWS ES256 signature over `header.payload` with the LEAF
 *      cert's public key.
 *   4. Only then parse the payload.
 *
 * No allowlist of algorithms beyond ES256: Apple only uses ES256, and
 * accepting whatever `alg` the header claims is the classic JWS downgrade
 * vulnerability (alg=none / HS256-with-public-key).
 */

import { X509Certificate, createVerify } from "node:crypto";

export type AppleVerifyResult =
  | { ok: true; payload: unknown }
  | {
      ok: false;
      reason:
        | "malformed_jws"
        | "unsupported_alg"
        | "bad_chain"
        | "cert_expired"
        | "untrusted_root"
        | "bad_signature"
        | "malformed_payload";
    };

export function verifyAppleJws(
  signedPayload: string,
  pinnedRootFingerprints: readonly string[],
  now: Date = new Date(),
): AppleVerifyResult {
  const parts = signedPayload.split(".");
  if (parts.length !== 3) return { ok: false, reason: "malformed_jws" };
  const [headerB64, payloadB64, sigB64] = parts as [string, string, string];

  let header: { alg?: string; x5c?: string[] };
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed_jws" };
  }

  if (header.alg !== "ES256") return { ok: false, reason: "unsupported_alg" };
  if (!Array.isArray(header.x5c) || header.x5c.length === 0) {
    return { ok: false, reason: "malformed_jws" };
  }

  // 1. Parse and link the chain.
  let chain: X509Certificate[];
  try {
    chain = header.x5c.map(
      (der) => new X509Certificate(Buffer.from(der, "base64")),
    );
  } catch {
    return { ok: false, reason: "bad_chain" };
  }

  for (let i = 0; i < chain.length; i++) {
    const cert = chain[i]!;
    if (now < new Date(cert.validFrom) || now > new Date(cert.validTo)) {
      return { ok: false, reason: "cert_expired" };
    }
    // Each cert must be signed by the next one; the last must be self-signed.
    const issuer = chain[i + 1] ?? cert;
    if (!cert.verify(issuer.publicKey)) {
      return { ok: false, reason: "bad_chain" };
    }
  }

  // 2. Anchor: pinned root fingerprint (normalize to bare uppercase hex).
  const root = chain[chain.length - 1]!;
  const rootFp = root.fingerprint256.replace(/:/g, "").toUpperCase();
  const pinned = pinnedRootFingerprints.map((f) =>
    f.replace(/:/g, "").toUpperCase(),
  );
  if (!pinned.includes(rootFp)) {
    return { ok: false, reason: "untrusted_root" };
  }

  // 3. ES256 over `header.payload` with the leaf key. JWS uses the raw (r,s)
  // 64-byte signature encoding; node verifies it with dsaEncoding "ieee-p1363".
  const leaf = chain[0]!;
  const verifier = createVerify("SHA256");
  verifier.update(`${headerB64}.${payloadB64}`);
  const valid = verifier.verify(
    { key: leaf.publicKey, dsaEncoding: "ieee-p1363" },
    Buffer.from(sigB64, "base64url"),
  );
  if (!valid) return { ok: false, reason: "bad_signature" };

  // 4. Parse payload only after the signature is trusted.
  try {
    const payload: unknown = JSON.parse(
      Buffer.from(payloadB64, "base64url").toString("utf8"),
    );
    return { ok: true, payload };
  } catch {
    return { ok: false, reason: "malformed_payload" };
  }
}

/** Apple Root CA G3 SHA-256 fingerprint — the production pin. */
export const APPLE_ROOT_CA_G3_FINGERPRINT =
  "63343ABFB89A6A03EBB57E9B3F5FA7BE7C4F5C756F3017B3A8C488C3653E9179";
