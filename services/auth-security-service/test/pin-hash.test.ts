import { describe, expect, it } from "vitest";

import { hasPinParams } from "../src/argon2";
import indexSource from "../src/index.ts?raw";
import { createPinHasher, pepperedInput, peppersFrom, pinHasherFromConfig } from "../src/pin-hash";

/**
 * The PIN hash's exact encoding (docs/ALGORITHMS.md §7; src/pin-hash.ts): HMAC-SHA256 keyed with the
 * pepper's UTF-8 bytes over the PIN's ASCII digits, written as 64 lowercase hex characters, which
 * are argon2id's password. The expected values were computed outside this code, with Node 26.13.0's
 * crypto.createHmac and crypto.argon2Sync (OpenSSL's argon2, a separate implementation) on
 * 2026-12-02, from a made-up pepper.
 */
const ENCODING_VECTOR = {
  pepper: "test-pepper-fixed-for-the-encoding-vector-000001",
  pin: "730164",
  salt: "0123456789abcdef",
  mac: "1ad91dccc7a7378ee16f29fba7e7619148d69ab7a86abbbd71b206b1a2b85237",
  argon2: "f71cc32bcc0067fb438e9f72fc7d655a7837e31e34478d65c76075c296b996e0",
} as const;

const encoder = new TextEncoder();
const PEPPER_1 = "pepper-one-made-up-for-tests-0123456789abcdef";
const PEPPER_2 = "pepper-two-made-up-for-tests-0123456789abcdef";

function base64ToHex(value: string): string {
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  return Array.from(atob(padded), (c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("");
}

describe("the hash input", () => {
  it("is HMAC-SHA256(pepper, PIN) as 64 lowercase hex characters", async () => {
    expect(await pepperedInput(ENCODING_VECTOR.pepper, ENCODING_VECTOR.pin)).toBe(
      ENCODING_VECTOR.mac,
    );
  });

  it("gives the stored argon2id output for a fixed salt (the full pipeline, byte for byte)", async () => {
    const hasher = createPinHasher(
      { current: 1, byVersion: new Map([[1, ENCODING_VECTOR.pepper]]) },
      { salt: () => encoder.encode(ENCODING_VECTOR.salt) },
    );
    const { phc, pepperVersion } = await hasher.hash(ENCODING_VECTOR.pin);
    expect(pepperVersion).toBe(1);
    expect(hasPinParams(phc)).toBe(true);
    expect(base64ToHex(phc.split("$")[5] ?? "")).toBe(ENCODING_VECTOR.argon2);
    expect(phc).not.toContain(ENCODING_VECTOR.pin);
    expect(phc).not.toContain(ENCODING_VECTOR.mac);
  });
});

describe("createPinHasher", () => {
  const peppers = {
    current: 2,
    byVersion: new Map([
      [1, PEPPER_1],
      [2, PEPPER_2],
    ]),
  };

  it("hashes with the newest pepper and a fresh 16-byte salt each time", async () => {
    const hasher = createPinHasher(peppers);
    const a = await hasher.hash("482913");
    const b = await hasher.hash("482913");
    expect(a.pepperVersion).toBe(2);
    expect(a.phc).not.toBe(b.phc);
    expect(a.phc.split("$")[4]).toHaveLength(22);
    expect(await hasher.verify(a.phc, 2, "482913")).toBe(true);
    expect(await hasher.verify(a.phc, 2, "482914")).toBe(false);
  });

  it("verifies with the version stored beside the hash, and the pepper matters", async () => {
    const old = createPinHasher({ current: 1, byVersion: new Map([[1, PEPPER_1]]) });
    const { phc } = await old.hash("590417");
    const hasher = createPinHasher(peppers);
    expect(await hasher.verify(phc, 1, "590417")).toBe(true);
    expect(await hasher.verify(phc, 2, "590417")).toBe(false);
  });

  it("fails (never false) when the stored version's pepper is not configured", async () => {
    const { phc } = await createPinHasher(peppers).hash("590417");
    const onlyOne = createPinHasher({ current: 1, byVersion: new Map([[1, PEPPER_1]]) });
    await expect(onlyOne.verify(phc, 2, "590417")).rejects.toThrow(/no pepper/);
  });
});

describe("peppersFrom", () => {
  it("takes PIN_PEPPER_V1 to V9, the highest as current, and nothing when none is set", () => {
    expect(peppersFrom({})).toBeUndefined();
    expect(peppersFrom({ PIN_PEPPER_V1: undefined })).toBeUndefined();
    expect(peppersFrom({ PIN_PEPPER_V1: PEPPER_1 })).toEqual({
      current: 1,
      byVersion: new Map([[1, PEPPER_1]]),
    });
    const both = peppersFrom({ PIN_PEPPER_V1: PEPPER_1, PIN_PEPPER_V3: PEPPER_2 });
    expect(both?.current).toBe(3);
    expect([...(both?.byVersion.keys() ?? [])]).toEqual([1, 3]);
    expect(peppersFrom({ PIN_PEPPER_V10: PEPPER_1 })).toBeUndefined();
  });
});

describe("the Worker's wiring", () => {
  it("always builds the real argon2id hasher, and none without a pepper", async () => {
    expect(pinHasherFromConfig({})).toBeUndefined();
    const hasher = pinHasherFromConfig({ PIN_PEPPER_V1: PEPPER_1 });
    const { phc } = (await hasher?.hash("590417")) ?? { phc: "" };
    expect(hasPinParams(phc)).toBe(true);
  });

  it("src/index.ts takes the hasher only from pinHasherFromConfig and never a test double", () => {
    expect(indexSource).toContain("pinHasher: pinHasherFromConfig(config),");
    expect(indexSource.match(/pinHasher:/g)).toHaveLength(1);
    expect(indexSource).not.toMatch(/fakeHasher|pin-helpers|\/test\//);
  });
});
