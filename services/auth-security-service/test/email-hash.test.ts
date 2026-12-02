import { createHmac } from "node:crypto";

import { describe, expect, it } from "vitest";

import { emailAddressHash, normaliseEmail } from "../src/email-hash";

/**
 * The keyed hash of a confirmed address (D-081 C8, D-094 item 1; packages/contracts
 * `EmailAddressHash`): HMAC-SHA256 keyed with EMAIL_HASH_KEY's UTF-8 bytes over the address trimmed,
 * NFC and lowercased, as 64 lowercase hex. notification-service computes the same to compare.
 */
const KEY = "a-made-up-email-hash-key-for-the-hash-test-000000";

describe("emailAddressHash", () => {
  it("is HMAC-SHA256 over the normalised address, 64 lowercase hex", async () => {
    const expected = createHmac("sha256", KEY).update("person@example.com").digest("hex");
    await expect(emailAddressHash(KEY, "person@example.com")).resolves.toBe(expected);
  });

  it("the same address however it was typed: case, surrounding spaces, Unicode form", async () => {
    const base = await emailAddressHash(KEY, "andre@example.com");
    expect(await emailAddressHash(KEY, "  Andre@Example.COM\t")).toBe(base);
    const composed = await emailAddressHash(KEY, "andré@example.com");
    expect(await emailAddressHash(KEY, "ANDRÉ@example.com")).toBe(composed);
    expect(normaliseEmail(" ANDRÉ@EXAMPLE.com ")).toBe("andré@example.com");
  });

  it("another key, another hash: never a plain hash anyone can recompute", async () => {
    const other = await emailAddressHash(`${KEY}-other`, "person@example.com");
    expect(other).not.toBe(await emailAddressHash(KEY, "person@example.com"));
  });
});
