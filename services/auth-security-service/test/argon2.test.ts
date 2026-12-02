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
 * `.wasm` SHA-256, the reference implementation's own argon2id vectors, and the stored regression
 * vector. Any implementation that replaces phi-ag must pass this file unchanged first (swap plan).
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
 * The reference implementation's argon2id vectors: P-H-C/phc-winner-argon2, src/test.c, at commit
 * f57e61e19229e23c4445b85494dbf7c07de721cb (`hashtest(version, t, m, p, pwd, salt, hexref, mcfref,
 * Argon2_id)` with version 0x13, memory 2^m KiB, a 32-byte output, no secret key and no associated
 * data). Copied exactly; `m` below is the exponent as test.c writes it. RFC 9106's vector needs a
 * secret key and associated data, which phi-ag's `.wasm` does not take (D-082 2a).
 */
const REFERENCE_VECTORS = [
  { t: 2, m: 16, p: 1, pwd: "password", salt: "somesalt",
    hex: "09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7",
    mcf: "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$CTFhFdXPJO1aFaMaO6Mm5c8y7cJHAph8ArZWb2GRPPc" },
  { t: 2, m: 18, p: 1, pwd: "password", salt: "somesalt",
    hex: "78fe1ec91fb3aa5657d72e710854e4c3d9b9198c742f9616c2f085bed95b2e8c",
    mcf: "$argon2id$v=19$m=262144,t=2,p=1$c29tZXNhbHQ$eP4eyR+zqlZX1y5xCFTkw9m5GYx0L5YWwvCFvtlbLow" },
  { t: 2, m: 8, p: 1, pwd: "password", salt: "somesalt",
    hex: "9dfeb910e80bad0311fee20f9c0e2b12c17987b4cac90c2ef54d5b3021c68bfe",
    mcf: "$argon2id$v=19$m=256,t=2,p=1$c29tZXNhbHQ$nf65EOgLrQMR/uIPnA4rEsF5h7TKyQwu9U1bMCHGi/4" },
  { t: 2, m: 8, p: 2, pwd: "password", salt: "somesalt",
    hex: "6d093c501fd5999645e0ea3bf620d7b8be7fd2db59c20d9fff9539da2bf57037",
    mcf: "$argon2id$v=19$m=256,t=2,p=2$c29tZXNhbHQ$bQk8UB/VmZZF4Oo79iDXuL5/0ttZwg2f/5U52iv1cDc" },
  { t: 1, m: 16, p: 1, pwd: "password", salt: "somesalt",
    hex: "f6a5adc1ba723dddef9b5ac1d464e180fcd9dffc9d1cbf76cca2fed795d9ca98",
    mcf: "$argon2id$v=19$m=65536,t=1,p=1$c29tZXNhbHQ$9qWtwbpyPd3vm1rB1GThgPzZ3/ydHL92zKL+15XZypg" },
  { t: 4, m: 16, p: 1, pwd: "password", salt: "somesalt",
    hex: "9025d48e68ef7395cca9079da4c4ec3affb3c8911fe4f86d1a2520856f63172c",
    mcf: "$argon2id$v=19$m=65536,t=4,p=1$c29tZXNhbHQ$kCXUjmjvc5XMqQedpMTsOv+zyJEf5PhtGiUghW9jFyw" },
  { t: 2, m: 16, p: 1, pwd: "differentpassword", salt: "somesalt",
    hex: "0b84d652cf6b0c4beaef0dfe278ba6a80df6696281d7e0d2891b817d8c458fde",
    mcf: "$argon2id$v=19$m=65536,t=2,p=1$c29tZXNhbHQ$C4TWUs9rDEvq7w3+J4umqA32aWKB1+DSiRuBfYxFj94" },
  { t: 2, m: 16, p: 1, pwd: "password", salt: "diffsalt",
    hex: "bdf32b05ccc42eb15d58fd19b1f856b113da1e9a5874fdcc544308565aa8141c",
    mcf: "$argon2id$v=19$m=65536,t=2,p=1$ZGlmZnNhbHQ$vfMrBczELrFdWP0ZsfhWsRPaHppYdP3MVEMIVlqoFBw" },
] as const; // prettier-ignore

describe("the reference implementation's argon2id vectors (phc-winner-argon2 src/test.c)", () => {
  it.each(REFERENCE_VECTORS)(
    "t=$t, m=2^$m KiB, p=$p, $pwd / $salt",
    async ({ t, m, p, pwd, salt, hex: expected, mcf }) => {
      const a = await argon2();
      const out = a.hash(pwd, {
        timeCost: t,
        memoryCost: 2 ** m,
        parallelism: p,
        hashLength: 32,
        salt: encoder.encode(salt),
        type: Argon2Type.Argon2id,
        version: Argon2Version.Version13,
      });
      expect(hex(out.hash)).toBe(expected);
      expect(out.encoded).toBe(mcf);
      expect(a.tryVerify(mcf, pwd, Argon2Type.Argon2id)).toEqual({ success: true });
    },
  );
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
    const reference = REFERENCE_VECTORS[0];
    await expect(verifyPinParams(reference.mcf, reference.pwd)).rejects.toThrow(/PIN parameters/);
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
