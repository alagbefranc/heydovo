import { hashWithPinParams, SALT_BYTES, verifyPinParams } from "./argon2";

/**
 * The PIN hash (docs/ALGORITHMS.md §7): `argon2id(HMAC-SHA256(pepper, pin), salt)`, stored as a PHC
 * string with the version of the pepper it used (`pins.pepper_version`, docs/ENV.md rotation).
 *
 * The exact bytes, so a second implementation can reproduce them (D-082 swap plan):
 * - HMAC-SHA256 with the key = the UTF-8 bytes of the pepper string as configured, and the message =
 *   the PIN's ASCII digits (4 to 6 bytes);
 * - the 32-byte MAC written as 64 lowercase hexadecimal characters;
 * - those 64 ASCII characters are argon2id's password (`@phi-ag/argon2` takes a string and encodes it
 *   as UTF-8, which for hex is the same 64 bytes); the salt is 16 random bytes; m=19456 KiB, t=2,
 *   p=1, 32-byte output, version 0x13, no secret key, no associated data.
 * Hex, not the raw MAC: the library's password is a string, and raw bytes would not survive the
 * UTF-8 encoding. test/pin-hash.test.ts pins this encoding with a fixed pepper and salt.
 *
 * Never logs or returns a PIN, a pepper, a MAC or a hash beyond the PHC string the store keeps.
 */

export interface Peppers {
  /** The version new hashes use: the highest configured (docs/ENV.md: re-hash with the newest). */
  current: number;
  byVersion: ReadonlyMap<number, string>;
}

export interface PinHasher {
  readonly currentVersion: number;
  /** A new PHC string with the current pepper. */
  hash(pin: string): Promise<{ phc: string; pepperVersion: number }>;
  /** True on a match, false on a mismatch; throws when the version's pepper is not configured. */
  verify(phc: string, pepperVersion: number, pin: string): Promise<boolean>;
}

const encoder = new TextEncoder();

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** HMAC-SHA256(pepper, pin) as 64 lowercase hex characters: argon2id's password. */
export async function pepperedInput(pepper: string, pin: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(pepper),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return toHex(new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(pin))));
}

export interface HasherOptions {
  /** Test seam for a fixed salt; production uses 16 random bytes. */
  salt?: () => Uint8Array;
}

export function createPinHasher(peppers: Peppers, options: HasherOptions = {}): PinHasher {
  const salt = options.salt ?? (() => crypto.getRandomValues(new Uint8Array(SALT_BYTES)));
  const pepperOf = (version: number): string => {
    const pepper = peppers.byVersion.get(version);
    if (pepper === undefined) throw new Error("no pepper for the stored version");
    return pepper;
  };
  return {
    currentVersion: peppers.current,
    async hash(pin) {
      const input = await pepperedInput(pepperOf(peppers.current), pin);
      const { encoded } = await hashWithPinParams(input, salt());
      return { phc: encoded, pepperVersion: peppers.current };
    },
    async verify(phc, pepperVersion, pin) {
      return verifyPinParams(phc, await pepperedInput(pepperOf(pepperVersion), pin));
    },
  };
}

/** The peppers in the checked config (`PIN_PEPPER_V1` … `PIN_PEPPER_V9`); undefined when none is set. */
export function peppersFrom(config: Readonly<Record<string, unknown>>): Peppers | undefined {
  const byVersion = new Map<number, string>();
  for (let version = 1; version <= 9; version += 1) {
    const value = config[`PIN_PEPPER_V${version}`];
    if (typeof value === "string") byVersion.set(version, value);
  }
  if (byVersion.size === 0) return undefined;
  return { current: Math.max(...byVersion.keys()), byVersion };
}

/**
 * The Worker's hasher: always the real argon2id one (`createPinHasher`), from the configured
 * peppers; undefined when none is set. Tests inject a cheap double through the handlers' deps; the
 * Worker's wiring (src/index.ts) has no way to choose one (test/pin-hash.test.ts checks both).
 */
export function pinHasherFromConfig(
  config: Readonly<Record<string, unknown>>,
): PinHasher | undefined {
  const peppers = peppersFrom(config);
  return peppers === undefined ? undefined : createPinHasher(peppers);
}
