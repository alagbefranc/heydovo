import { hex } from "./lib/bytes";

/** Stripe's default tolerance: an event signed more than 5 minutes away from now is a replay. */
const TOLERANCE_S = 300;

/**
 * Verifies a `Stripe-Signature` header (docs/SECURITY.md rule 7): `t=<unix seconds>` and one or
 * more `v1=<hex HMAC-SHA256 of "t.raw">` under an endpoint's signing secret. Only `v1` counts;
 * the timestamp must be within 5 minutes; comparison is constant-time. Fails closed on anything
 * malformed. `secrets`: every endpoint secret that may sign (platform and Connect).
 */
export async function verifyStripeSignature(input: {
  header: string | null;
  raw: Uint8Array;
  secrets: readonly string[];
  now: number;
}): Promise<boolean> {
  const { header } = input;
  if (header === null || header.length > 2048) return false;
  let t: number | undefined;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const at = part.indexOf("=");
    if (at < 1) continue;
    const name = part.slice(0, at).trim();
    const value = part.slice(at + 1).trim();
    if (name === "t") {
      if (!/^\d{1,12}$/.test(value)) return false;
      t = Number(value);
    } else if (name === "v1" && /^[0-9a-f]{64}$/.test(value)) {
      v1.push(value);
    }
  }
  if (t === undefined || v1.length === 0 || v1.length > 8) return false;
  if (Math.abs(Math.floor(input.now / 1000) - t) > TOLERANCE_S) return false;

  const prefix = new TextEncoder().encode(`${String(t)}.`);
  const payload = new Uint8Array(prefix.byteLength + input.raw.byteLength);
  payload.set(prefix, 0);
  payload.set(input.raw, prefix.byteLength);
  const encoder = new TextEncoder();
  let ok = false;
  for (const secret of input.secrets) {
    const key = await crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const expected = encoder.encode(hex(await crypto.subtle.sign("HMAC", key, payload)));
    for (const candidate of v1) {
      // Same length always (64 hex): compare every one without an early exit.
      if (crypto.subtle.timingSafeEqual(expected, encoder.encode(candidate))) ok = true;
    }
  }
  return ok;
}
