import Argon2, { Argon2Type, Argon2Version } from "@phi-ag/argon2";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import committedSha from "../argon2.wasm.sha256?raw";
import packageJson from "../package.json?raw";
import {
  argon2,
  hashWithPinParams,
  hasPinParams,
  PIN_PARAMS,
  verifyPinParams,
  VERIFY_MISMATCH,
} from "../src/argon2";

/**
 * The D-082 item 2 safeguards for `@phi-ag/argon2` (docs/TESTING.md, "argon2id"): the exact pin, the
 * `.wasm` SHA-256 and the stored regression vector. The reference implementation's own argon2id
 * vectors are in test/isolated/reference-vectors.test.ts, run on their own (`pnpm test`'s second
 * run, vitest.isolated.config.ts) since they allocate up to 256 MiB. Any implementation that replaces
 * phi-ag must pass both files unchanged first (swap plan).
 */

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

describe("the dependency", () => {
  it("is pinned exactly to 0.6.4", () => {
    const pkg = JSON.parse(packageJson) as { dependencies: Record<string, string> };
    expect(pkg.dependencies["@phi-ag/argon2"]).toBe("0.6.4");
  });

  it("bundles the .wasm whose SHA-256 is committed (argon2.wasm.sha256)", () => {
    const line = committedSha.trim();
    expect(line).toMatch(/^[0-9a-f]{64} {2}node_modules\/@phi-ag\/argon2\/dist\/argon2\.wasm$/);
    const actual = (env as unknown as Record<string, string>)["TEST_ARGON2_WASM_SHA256"];
    expect(actual).toMatch(/^[0-9a-f]{64}$/);
    expect(actual).toBe(line.slice(0, 64));
    // The value the staging benchmark ran (infra/workers/argon2-bench/argon2.wasm.sha256).
    expect(actual).toBe("8240187b8adfb14080a3d829ed5a47e67849d830dc5fe9001410c5eb06b0ea60");
  });

  it("is instantiated once per isolate", async () => {
    expect(await argon2()).toBe(await argon2());
    expect(await argon2()).toBeInstanceOf(Argon2);
  });
});

/**
 * The stored regression vector (D-082 2b, "The stored value"): argon2id v0x13, password the ASCII
 * PIN `482913`, salt the 16 ASCII characters `0123456789abcdef` (not read as hex), no secret key
 * and no associated data, m=19456 KiB, t=2, p=1, 32 bytes. Source: the reference argon2 C
 * implementation, run through argon2-cffi 25.1.0 with argon2-cffi-bindings 26.2.0; Node's
 * crypto.argon2Sync (OpenSSL) and @noble/hashes agree. Stored, not computed live (CI runs Node 22).
 */
export const REGRESSION_VECTOR = {
  pin: "482913",
  salt: "0123456789abcdef",
  hex: "050c1c8d6173440235435e8f0e3e794bf41069966a6fa2fb95d2a2b220f61d52",
} as const;

describe("the stored regression vector", () => {
  it("is reproduced at the PIN's parameters", async () => {
    expect(PIN_PARAMS).toEqual({
      memoryCost: 19456,
      timeCost: 2,
      parallelism: 1,
      hashLength: 32,
      type: Argon2Type.Argon2id,
      version: Argon2Version.Version13,
    });
    const out = await hashWithPinParams(
      REGRESSION_VECTOR.pin,
      encoder.encode(REGRESSION_VECTOR.salt),
    );
    expect(hex(out.hash)).toBe(REGRESSION_VECTOR.hex);
    expect(hasPinParams(out.encoded)).toBe(true);
    expect(await verifyPinParams(out.encoded, REGRESSION_VECTOR.pin)).toBe(true);
  });
});

describe("verifyPinParams", () => {
  it("tells a mismatch (false) from a failure (an error)", async () => {
    const out = await hashWithPinParams("a".repeat(64), encoder.encode("saltsaltsaltsalt"));
    expect(await verifyPinParams(out.encoded, "b".repeat(64))).toBe(false);
    // The library's mismatch message is the reference implementation's, which the mapping relies on.
    const a = await argon2();
    expect(a.tryVerify(out.encoded, "b".repeat(64), Argon2Type.Argon2id)).toEqual({
      success: false,
      error: VERIFY_MISMATCH,
    });
    // A truncated hash with the right shape decodes but cannot match: still a plain mismatch or an
    // error, never a match.
    const tampered = `${out.encoded.slice(0, -1)}${out.encoded.endsWith("A") ? "B" : "A"}`;
    expect(await verifyPinParams(tampered, "a".repeat(64)).catch(() => false)).toBe(false);
  });

  it("refuses a stored string without exactly the PIN's parameters, before any work", async () => {
    // phc-winner-argon2's first argon2id vector (m=65536): valid, but not the PIN's parameters.
    const reference =
      "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc";
    await expect(verifyPinParams(reference, "password")).rejects.toThrow(/PIN parameters/);
    const pinShaped = (await hashWithPinParams("x".repeat(64), encoder.encode("0123456789abcdef")))
      .encoded;
    for (const bad of [
      pinShaped.replace("m=19456", "m=4194304"),
      pinShaped.replace("t=2", "t=200"),
      pinShaped.replace("$argon2id$", "$argon2i$"),
      pinShaped.replace("v=19", "v=16"),
      `${pinShaped}A`,
      "",
    ]) {
      expect(hasPinParams(bad)).toBe(false);
      await expect(verifyPinParams(bad, "x".repeat(64))).rejects.toThrow();
    }
  });
});
