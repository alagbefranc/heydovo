/**
 * The keyed hash of an email address (D-081 C8, D-094 item 1; packages/contracts
 * `EmailAddressHash`): HMAC-SHA256 keyed with EMAIL_HASH_KEY's UTF-8 bytes over the address trimmed,
 * Unicode NFC and lowercased, as 64 lowercase hex. auth-security keeps only this (never the
 * address, which is user-service's); notification-service, the only other holder of the key,
 * computes the same over the stored address and sends a code only when the two are equal. Keyed,
 * because a plain hash of an address can be recomputed by anyone who guesses the address. Used
 * when an address is added or confirmed (slice 6 part 3).
 */
const encoder = new TextEncoder();

export function normaliseEmail(address: string): string {
  return address.trim().normalize("NFC").toLowerCase();
}

export async function emailAddressHash(key: string, address: string): Promise<string> {
  const hmacKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(key),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", hmacKey, encoder.encode(normaliseEmail(address)));
  return Array.from(new Uint8Array(mac), (b) => b.toString(16).padStart(2, "0")).join("");
}
