/**
 * Blooio webhook signatures (D-162; docs/SECURITY.md, the webhook rule; Blooio's "Verify webhook
 * signatures" guide): `X-Blooio-Signature: t=<unix seconds>,v1=<lowercase hex>`, the HMAC-SHA256
 * of `${t}.${raw body}` keyed with the webhook's signing secret (its UTF-8 bytes, as Blooio's
 * samples use it) [CONFIRM with the first real webhook from Blooio]. Checked on the raw bytes
 * before any parse; WebCrypto's HMAC verify compares in constant time. Strict: exactly one `t`
 * (1 to 12 digits) and exactly one `v1` (64 lowercase hex), nothing else, so two headers (which
 * arrive joined by ", "), a second `v1` or an unknown layout are refused. 5 minutes either way
 * (Blooio's guide checks age; the future side is ours).
 */

export const BLOOIO_TOLERANCE_SECONDS = 300;

/** The signing secret (BLOOIO_WEBHOOK_SECRET) as an HMAC key that can only verify. */
export function importBlooioSecret(secret: string): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["verify"],
  );
}

const fromHex = (hex: string) =>
  Uint8Array.from(hex.match(/../g) ?? [], (pair) => Number.parseInt(pair, 16));

/** `{t, v1}` from the header, or undefined for anything but exactly that shape. */
function parseHeader(value: string | null): { t: string; v1: string } | undefined {
  if (value === null) return undefined;
  const parts = value.split(",");
  if (parts.length !== 2) return undefined;
  let t: string | undefined;
  let v1: string | undefined;
  for (const part of parts) {
    const at = part.indexOf("=");
    if (at < 0) return undefined;
    const name = part.slice(0, at);
    const content = part.slice(at + 1);
    if (name === "t" && t === undefined && /^\d{1,12}$/.test(content)) t = content;
    else if (name === "v1" && v1 === undefined && /^[0-9a-f]{64}$/.test(content)) v1 = content;
    else return undefined;
  }
  return t === undefined || v1 === undefined ? undefined : { t, v1 };
}

/**
 * `ok` only for a well-formed, fresh signature over exactly these bytes; otherwise why, for the log
 * (`stale` shows a retry Blooio did not re-sign). Never throws.
 */
export async function verifyBlooioSignature(
  key: CryptoKey,
  headers: Headers,
  raw: Uint8Array,
  nowMs: number,
): Promise<"ok" | "malformed" | "stale" | "mismatch"> {
  const header = parseHeader(headers.get("x-blooio-signature"));
  if (header === undefined) return "malformed";
  if (Math.abs(nowMs / 1000 - Number(header.t)) > BLOOIO_TOLERANCE_SECONDS) return "stale";
  const prefix = new TextEncoder().encode(`${header.t}.`);
  const signed = new Uint8Array(prefix.byteLength + raw.byteLength);
  signed.set(prefix);
  signed.set(raw, prefix.byteLength);
  try {
    return (await crypto.subtle.verify("HMAC", key, fromHex(header.v1), signed))
      ? "ok"
      : "mismatch";
  } catch {
    return "mismatch";
  }
}
