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
