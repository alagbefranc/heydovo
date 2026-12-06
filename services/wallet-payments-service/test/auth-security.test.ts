import { authSecurityMethods } from "@heydovo/contracts";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { authSecurityFrom } from "../src/auth-security";
import { uuidv7 } from "../src/lib/ids";

/**
 * auth-security's `createSecureLink` for the `vault` link (D-156 item 2) through the sdk client,
 * against the sdk's typed fake: inputs and outputs are parsed with packages/contracts. The real
 * Worker answers it in the integration run (test/integration/stripe.test.ts); this pins which of
 * its refusals the agent hears as they are, and the key it is asked under.
 */
const USER = "0193a000-0000-7000-8000-000000000101";
const EXPIRES = "2026-12-06T12:15:00.000Z";

const sha256Hex = async (text: string) =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

describe("createVaultLink: the `vault` link from auth-security", () => {
  it("asks for a `vault` link under the user and the agent's key hashed into the wallet's own space; keeps nothing of the URL", async () => {
    const fake = createFake(authSecurityMethods, {
      createSecureLink: () => ({
        linkId: uuidv7(),
        url: `https://heydovo.com/l/${"A".repeat(43)}`,
        expiresAt: EXPIRES,
      }),
    });
    const agentKey = uuidv7();
    const correlationId = uuidv7();
    const out = await authSecurityFrom(fake.stub).createVaultLink(
      { userId: USER, idempotencyKey: agentKey },
      correlationId,
    );
    expect(out).toEqual({
      url: `https://heydovo.com/l/${"A".repeat(43)}`,
      expiresAt: new Date(EXPIRES),
    });
    expect(fake.calls).toEqual([
      {
        method: "createSecureLink",
        input: {
          purpose: "vault",
          userId: USER,
          idempotencyKey: `vault:${await sha256Hex(`${USER}:${agentKey}`)}`,
        },
        correlationId,
      },
    ]);
  });

  it("the same agent key for two people is two keys at auth-security, so no answer tells of another person's link", async () => {
    const fake = createFake(authSecurityMethods, {
      createSecureLink: () => ({
        linkId: uuidv7(),
        url: `https://heydovo.com/l/${"B".repeat(43)}`,
        expiresAt: EXPIRES,
      }),
    });
    const auth = authSecurityFrom(fake.stub);
    const agentKey = uuidv7();
    const other = "0193a000-0000-7000-8000-000000000102";
    await auth.createVaultLink({ userId: USER, idempotencyKey: agentKey }, uuidv7());
    await auth.createVaultLink({ userId: other, idempotencyKey: agentKey }, uuidv7());
    const keys = fake.calls.map((c) => (c.input as { idempotencyKey: string }).idempotencyKey);
    expect(new Set(keys).size).toBe(2);
  });

  it("passes on auth-security's refusals the agent acts on (no PIN, locked, must reset, the hourly cap, a key already used for another link); anything else is UNAVAILABLE", async () => {
    const passed = [
      "PIN_LOCKED",
      "PIN_RESET_REQUIRED",
      "NOT_FOUND",
      "RATE_LIMITED",
      "IDEMPOTENCY_KEY_REUSED",
    ] as const;
    for (const code of [...passed, "FORBIDDEN", "CONFLICT", "INTERNAL_ERROR"] as const) {
      const fake = createFake(authSecurityMethods, {
        createSecureLink: () => {
          throw fakeError(code);
        },
      });
      await expect(
        authSecurityFrom(fake.stub).createVaultLink(
          { userId: USER, idempotencyKey: uuidv7() },
          uuidv7(),
        ),
      ).rejects.toMatchObject({
        code: (passed as readonly string[]).includes(code) ? code : "UNAVAILABLE",
      });
    }
  });
});
