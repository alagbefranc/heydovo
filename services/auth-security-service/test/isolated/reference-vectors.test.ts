import { Argon2Type, Argon2Version } from "@phi-ag/argon2";
import { describe, expect, it } from "vitest";

import { argon2 } from "../../src/argon2";

/**
 * Run on its own, never beside other tests (vitest.isolated.config.ts, `pnpm test`'s second run):
 * these vectors allocate up to 256 MiB and take seconds of CPU, which on a small CI runner slowed
 * other packages' tests running at the same time. Required by D-082 item 2 (amendment 2a).
 */

const encoder = new TextEncoder();
const hex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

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
      // The encoded string equal to test.c's `mcfref` checks the PHC form; verifying it again would
      // double the work, so `argon2_verify` is checked once, on the smallest vector, below.
      expect(out.encoded).toBe(mcf);
    },
  );
});

describe("argon2_verify on a reference vector", () => {
  it("accepts test.c's encoded string for its password, and refuses another", async () => {
    const a = await argon2();
    const small = REFERENCE_VECTORS[2];
    expect(a.tryVerify(small.mcf, small.pwd, Argon2Type.Argon2id)).toEqual({ success: true });
    expect(a.tryVerify(small.mcf, "passwore", Argon2Type.Argon2id).success).toBe(false);
  });
});
