import { createHmac, randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { pseudonymiserFrom } from "../src/pseudonym";

const BASE = { SERVICE_NAME: "analytics-service", ENVIRONMENT: "local" };
const KEY_1 = "made-up-pseudonym-key-one-for-tests";
const KEY_2 = "made-up-pseudonym-key-two-for-tests";
const ID = "0192f0c1-2345-7abc-8def-0123456789ab";

const hmac = (key: string, text: string) => createHmac("sha256", key).update(text).digest("hex");

describe("the pseudonym keys in the configuration", () => {
  it("takes a random key, hexadecimal or base64", () => {
    for (let i = 0; i < 200; i += 1) {
      for (const [bytes, encoding] of [
        [16, "hex"],
        [32, "hex"],
        [32, "base64"],
      ] as const) {
        const key = randomBytes(bytes).toString(encoding);
        expect(Config.safeParse({ ...BASE, PSEUDONYM_KEY_V1: key }).success).toBe(true);
      }
    }
  });

  it("needs at least one key: with none the Worker refuses to serve", () => {
    expect(Config.safeParse(BASE).success).toBe(false);
    expect(Config.safeParse({ ...BASE, PSEUDONYM_KEY_V1: KEY_1 }).success).toBe(true);
    expect(Config.safeParse({ ...BASE, PSEUDONYM_KEY_V9: KEY_1 }).success).toBe(true);
  });

  it.each([
    ["too short", "short"],
    ["with a space", "a key with spaces that is long enough to pass"],
    ["not ASCII", "clé-de-pseudonymes-assez-longue-pour-passer"],
    ["empty", ""],
    ["of one character repeated", "x".repeat(32)],
    ["of a few characters", "abcabcaabbccabcacbabcabcaabbccabcacb"],
    ["of a short word repeated", "changeme-now".repeat(4)],
  ])("refuses a key %s", (_what, key) => {
    expect(
      Config.safeParse({ ...BASE, PSEUDONYM_KEY_V1: KEY_1, PSEUDONYM_KEY_V2: key }).success,
    ).toBe(false);
  });
});

describe("pseudonyms", () => {
  it("is HMAC-SHA256 over the kind and the id, with the version that made it", async () => {
    const pseudonymise = pseudonymiserFrom({ PSEUDONYM_KEY_V1: KEY_1 });
    expect(await pseudonymise("user", ID)).toEqual([
      { keyVersion: 1, hash: hmac(KEY_1, `user:${ID}`) },
    ]);
  });

  it("gives every version held, the newest first, so an old pseudonym is still found", async () => {
    const pseudonymise = pseudonymiserFrom({ PSEUDONYM_KEY_V1: KEY_1, PSEUDONYM_KEY_V3: KEY_2 });
    expect(await pseudonymise("order", ID)).toEqual([
      { keyVersion: 3, hash: hmac(KEY_2, `order:${ID}`) },
      { keyVersion: 1, hash: hmac(KEY_1, `order:${ID}`) },
    ]);
  });

  it("never gives two kinds the same pseudonym for one id, nor the same id two by its case", async () => {
    const pseudonymise = pseudonymiserFrom({ PSEUDONYM_KEY_V1: KEY_1 });
    const [user] = await pseudonymise("user", ID);
    const [vendor] = await pseudonymise("vendor", ID);
    const [upper] = await pseudonymise("user", ID.toUpperCase());
    expect(vendor.hash).not.toBe(user.hash);
    expect(upper.hash).toBe(user.hash);
  });
});
