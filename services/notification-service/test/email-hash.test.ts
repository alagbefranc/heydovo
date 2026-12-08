import { describe, expect, it } from "vitest";

import * as theirs from "../../auth-security-service/src/email-hash";
import { emailAddressHash, emailHasherFromConfig, normaliseEmail } from "../src/email-hash";

/**
 * The keyed address hash must be the one auth-security computes, or no code is ever sent (or one
 * reaches the wrong mailbox). Until the module moves to packages/sdk (CLAUDE.md), this suite runs
 * auth-security's own module beside this copy on the same inputs, and pins one shared vector.
 */
const KEY = "a-made-up-email-hash-key-for-the-hash-test-000000";

describe("email address hash: the same as auth-security's", () => {
  it("matches a fixed vector (HMAC-SHA256 over the trimmed, NFC, lowercased address)", async () => {
    await expect(emailAddressHash(KEY, "  Person@Example.COM ")).resolves.toBe(
      "1f4aa020d49d516422b4b511d04361338c4caf349cf172a928a8445821c09c36",
    );
  });

  it("equals auth-security's hash and normalisation on every input", async () => {
    for (const address of [
      "person@example.com",
      "  Andre@Example.COM\t",
      "ANDRÉ@example.com",
      "andré@example.com",
      "x+tag@sub.example.ca",
    ]) {
      expect(normaliseEmail(address)).toBe(theirs.normaliseEmail(address));
      expect(await emailAddressHash(KEY, address)).toBe(
        await theirs.emailAddressHash(KEY, address),
      );
    }
  });

  it("hashes with the key of the version asked for, never another", async () => {
    const config = { EMAIL_HASH_KEY_V1: `${KEY}-v1`, EMAIL_HASH_KEY_V3: `${KEY}-v3` };
    const hasher = emailHasherFromConfig(config);
    await expect(hasher?.hashWith(1, "a@example.com")).resolves.toBe(
      await theirs.emailHasherFromConfig(config)?.hashWith(1, "a@example.com"),
    );
    await expect(hasher?.hashWith(2, "a@example.com")).resolves.toBeUndefined();
    expect(emailHasherFromConfig({})).toBeUndefined();
  });
});
