import { CODE_ALPHABET, PickupCode } from "@heydovo/contracts";

import { sha256Hex } from "./summary";

/**
 * Pickup codes (docs/ALGORITHMS.md §16, D-048): 6 characters of the alphabet with at least one
 * letter and one digit, from the platform's CSPRNG without modulo bias. Stored only as a hash
 * bound to the order; the code itself leaves this service once, in `order.ready`.
 */
export function newPickupCode(): string {
  const n = CODE_ALPHABET.length; // 31
  const limit = 256 - (256 % n);
  for (;;) {
    let code = "";
    while (code.length < 6) {
      for (const byte of crypto.getRandomValues(new Uint8Array(12))) {
        if (byte < limit && code.length < 6) code += CODE_ALPHABET.charAt(byte % n);
      }
    }
    if (PickupCode.safeParse(code).success) return code;
  }
}

export const hashPickupCode = (orderId: string, code: string): Promise<string> =>
  sha256Hex(`pickup:${orderId}:${code}`);

/**
 * HMAC-SHA256 with PICKUP_ATTEMPT_KEY over a request's key, the order and the code typed (D-127
 * item 5): tells a retry of one attempt from another attempt without keeping the code or a
 * reversible hash of it.
 */
export async function attemptMac(
  secret: string,
  key: string,
  orderId: string,
  code: string,
): Promise<string> {
  const enc = new TextEncoder();
  const hmac = await crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", hmac, enc.encode(`${key}\n${orderId}\n${code}`));
  return [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
