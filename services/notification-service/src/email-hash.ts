/**
 * A copy of services/auth-security-service/src/email-hash.ts, kept equal to it by
 * test/email-hash.test.ts (which runs both on the same inputs), until the shared module moves to
 * packages/sdk (services/notification-service/CLAUDE.md; docs/overnight/step-17-decisions.md).
 *
 * The keyed hash of an email address (D-081 C8, D-094 item 1; packages/contracts
 * `EmailAddressHash`): HMAC-SHA256 keyed with EMAIL_HASH_KEY's UTF-8 bytes over the address trimmed,
 * Unicode NFC and lowercased, as 64 lowercase hex. auth-security keeps only this (never the
 * address, which is user-service's); notification-service, the only other holder of the key,
 * computes the same over the stored address and sends a code only when the two are equal. Keyed,
 * because a plain hash of an address can be recomputed by anyone who guesses the address. Used
 * when an address is added or confirmed (slice 6 part 3). Versioned (D-095 item 2): EMAIL_HASH_KEY_V1
 * to _V9, new hashes made with the highest set, and each hash keeps the version that made it, so the
 * key can be rotated without every person confirming their email again (notification-service holds
 * the same versions).
 */

import { hex } from "./lib/bytes";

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
  return hex(mac);
}

/** The address's keyed hash and the key version that made it. */
export interface VersionedEmailHash {
  addressHash: string;
  keyVersion: number;
}

export interface EmailHasher {
  /** The version new hashes are made with: the highest key set. */
  readonly version: number;
  hash(address: string): Promise<VersionedEmailHash>;
  /**
   * The hash with the key of a given version, to compare with a stored hash made by it; undefined
   * when that version's key is not held here (never a guess with another key).
   */
  hashWith(version: number, address: string): Promise<string | undefined>;
}

/** From EMAIL_HASH_KEY_V1 … _V9 (src/config.ts checks their shape); undefined when none is set. */
export function emailHasherFromConfig(
  config: Readonly<Record<string, unknown>>,
): EmailHasher | undefined {
  const byVersion = new Map<number, string>();
  for (let version = 1; version <= 9; version += 1) {
    const value = config[`EMAIL_HASH_KEY_V${String(version)}`];
    if (typeof value === "string") byVersion.set(version, value);
  }
  if (byVersion.size === 0) return undefined;
  const version = Math.max(...byVersion.keys());
  const key = byVersion.get(version) ?? "";
  return {
    version,
    async hash(address) {
      return { addressHash: await emailAddressHash(key, address), keyVersion: version };
    },
    async hashWith(wanted, address) {
      const held = byVersion.get(wanted);
      return held === undefined ? undefined : emailAddressHash(held, address);
    },
  };
}
