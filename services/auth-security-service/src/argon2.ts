import Argon2, { Argon2Type, Argon2Version } from "@phi-ag/argon2";
import argon2Wasm from "@phi-ag/argon2/argon2.wasm";

/**
 * argon2id through `@phi-ag/argon2` 0.6.4 (D-081 B1, D-082 items 1, 2 and 4; docs/ALGORITHMS.md §7):
 * the reference C implementation (phc-winner-argon2) compiled to WebAssembly.
 * - The `.wasm` is imported as a module, so Wrangler bundles it compiled: nothing is compiled at run
 *   time (Workers forbid it). Its SHA-256 is committed (argon2.wasm.sha256) and checked by
 *   test/argon2.test.ts on every test run.
 * - One instance per isolate: hashing is synchronous, so the requests of one isolate take turns and
 *   share its ~19 MiB of WebAssembly memory (the staging benchmark measured it this way).
 * - Swap plan (D-082 2b): another argon2id implementation may replace this one only after it
 *   reproduces the stored regression vector (test/argon2.test.ts, `REGRESSION_VECTOR`) and the
 *   reference vectors there, byte for byte; the PHC strings already stored stay verifiable because
 *   the format is the standard one.
 */

/** The PIN's parameters (docs/ALGORITHMS.md §7, the staging benchmark's, D-082 item 1). */
export const PIN_PARAMS = {
  memoryCost: 19456,
  timeCost: 2,
  parallelism: 1,
  hashLength: 32,
  type: Argon2Type.Argon2id,
  version: Argon2Version.Version13,
} as const;

/** 16 random bytes of salt per hash. */
export const SALT_BYTES = 16;

/**
 * The reference implementation's message for ARGON2_VERIFY_MISMATCH (src/core.c). Any other error
 * from `verify` is a failure (memory, a corrupt record), never a wrong PIN.
 */
export const VERIFY_MISMATCH = "The password does not match the supplied hash";

/** A stored PHC string with exactly the PIN's parameters (salt and hash in unpadded base64). */
const PIN_PHC = /^\$argon2id\$v=19\$m=19456,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/;

let instance: Argon2 | undefined;

/** The isolate's one instance, from the bundled module. */
export async function argon2(): Promise<Argon2> {
  if (instance === undefined) {
    const wasm = await WebAssembly.instantiate(argon2Wasm, {});
    instance ??= new Argon2(wasm);
  }
  return instance;
}

/** True when `encoded` is a PHC string with exactly the PIN's parameters. */
export const hasPinParams = (encoded: string): boolean => PIN_PHC.test(encoded);

/** argon2id of `password` (encoded as UTF-8 by the library) with this salt, at the PIN's parameters. */
export async function hashWithPinParams(
  password: string,
  salt: Uint8Array,
): Promise<{ encoded: string; hash: Uint8Array }> {
  const a = await argon2();
  return a.hash(password, { ...PIN_PARAMS, salt });
}

/**
 * The reference `argon2_verify` (a constant-time comparison of the recomputed hash, src/argon2.c and
 * core.c): true on a match, false on a mismatch, and an Error for anything else. A stored string
 * without the PIN's parameters is refused before any work, so a corrupt or planted record cannot
 * make this isolate allocate more memory or time than the PIN's own cost.
 */
export async function verifyPinParams(encoded: string, password: string): Promise<boolean> {
  if (!hasPinParams(encoded)) throw new Error("stored hash does not have the PIN parameters");
  const a = await argon2();
  const result = a.tryVerify(encoded, password, Argon2Type.Argon2id);
  if (result.success) return true;
  if (result.error === VERIFY_MISMATCH) return false;
  throw new Error("argon2 verify failed");
}
