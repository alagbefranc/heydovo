import type { WebhookVerifier } from "./deps";

/**
 * Uber Direct's webhook signature (Uber's docs, read 2026-12-04): `x-uber-signature` is the lowercase hex
 * HMAC-SHA256 of the raw body with the webhook signing key (UBER_DIRECT_WEBHOOK_SIGNING_KEY).
 * Checked on the raw bytes before anything is parsed; compared in constant time by WebCrypto's
 * HMAC verify. Neither the key nor the signature is ever logged.
 */
export function uberSignatureVerifier(signingKey: string): WebhookVerifier {
  const key = crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(signingKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
  return async (body, headers) => {
    const signature = headers.get("x-uber-signature") ?? "";
    if (!/^[0-9a-f]{64}$/.test(signature)) return false;
    const bytes = new Uint8Array(32);
    for (let i = 0; i < 32; i += 1) bytes[i] = parseInt(signature.slice(i * 2, i * 2 + 2), 16);
    return crypto.subtle.verify("HMAC", await key, bytes, new TextEncoder().encode(body));
  };
}
