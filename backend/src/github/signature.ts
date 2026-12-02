/**
 * GitHub webhook signature check: `X-Hub-Signature-256` is `sha256=` followed by the hex HMAC-SHA256 of
 * the raw request body, keyed with the webhook secret. The comparison is constant time.
 */
import { createHmac, timingSafeEqual } from "node:crypto";

const PREFIX = "sha256=";
const HEX_DIGEST = /^[0-9a-f]{64}$/;

/** The header value GitHub would send for this body and secret. */
export function signBody(rawBody: string | Uint8Array, secret: string): string {
  return `${PREFIX}${createHmac("sha256", secret).update(rawBody).digest("hex")}`;
}

/**
 * True only when `header` is exactly `sha256=` plus the lowercase hex HMAC of `rawBody`. A missing or
 * malformed header, an empty secret, and any mismatch return false without throwing. `rawBody` must be
 * the bytes GitHub sent: re-serialized JSON would not match.
 */
export function verifySignature(rawBody: string | Uint8Array, header: string | undefined, secret: string): boolean {
  if (secret === "" || header === undefined || !header.startsWith(PREFIX)) return false;
  const received = header.slice(PREFIX.length);
  if (!HEX_DIGEST.test(received)) return false;

  const expected = createHmac("sha256", secret).update(rawBody).digest();
  return timingSafeEqual(expected, Buffer.from(received, "hex"));
}
