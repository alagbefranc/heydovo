/**
 * Telnyx webhook signatures (adapted from team-telnyx/telnyx-code-examples
 * `receive-sms-webhook-nodejs`, MIT): Ed25519 over `${telnyx-timestamp}|${raw body}`, checked on
 * the raw bytes before any JSON parse, with a 5-minute tolerance either way. WebCrypto, no SDK.
 */

export const TOLERANCE_SECONDS = 300;

const fromBase64 = (value: string): Uint8Array | undefined => {
  try {
    return Uint8Array.from(atob(value), (char) => char.charCodeAt(0));
  } catch {
    return undefined;
  }
};

/** Telnyx's public key (the portal's base64 of 32 raw bytes, docs/ENV.md TELNYX_PUBLIC_KEY). */
export function importPublicKey(base64: string): Promise<CryptoKey> {
  const raw = fromBase64(base64);
  if (raw?.byteLength !== 32) return Promise.reject(new Error("Not an Ed25519 public key"));
  return crypto.subtle.importKey("raw", raw, { name: "Ed25519" }, false, ["verify"]);
}

/** True only for a well-formed, fresh signature over exactly these bytes. Never throws. */
export async function verifySignature(
  key: CryptoKey,
  headers: Headers,
  raw: Uint8Array,
  nowMs: number,
): Promise<boolean> {
  const timestamp = headers.get("telnyx-timestamp") ?? "";
  const signature = fromBase64(headers.get("telnyx-signature-ed25519") ?? "");
  if (!/^\d{1,12}$/.test(timestamp) || signature?.byteLength !== 64) return false;
  if (Math.abs(nowMs / 1000 - Number(timestamp)) > TOLERANCE_SECONDS) return false;
  const prefix = new TextEncoder().encode(`${timestamp}|`);
  const signed = new Uint8Array(prefix.byteLength + raw.byteLength);
  signed.set(prefix);
  signed.set(raw, prefix.byteLength);
  try {
    return await crypto.subtle.verify("Ed25519", key, signature, signed);
  } catch {
    return false;
  }
}
