import { authSecurityMethods } from "@heydovo/contracts";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { afterEach, describe, expect, it, vi } from "vitest";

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

/**
 * The `pay_link` link the wallet mints for a payment link on our page (D-152), through the sdk
 * client. A re-mint under the same key re-keys the link at auth-security (the earlier token stops
 * working), so a first try that timed out but still lands after a retry was answered would kill the
 * URL just answered to order-booking: the mint is tried once (`retry: "never"`, D-164 amended,
 * order-booking's review M2), and a timeout or a broken connection is UNAVAILABLE, as before.
 */
describe("createPayLink: the `pay_link` link from auth-security, tried once", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const REF = "0193a000-0000-7000-8000-000000000501";
  const input = (idempotencyKey = `paylink:${uuidv7()}`) => ({
    userId: USER,
    refType: "order" as const,
    refId: REF,
    amountCents: 5182,
    summaryHash: "a".repeat(64),
    idempotencyKey,
  });
  const minting = () =>
    createFake(authSecurityMethods, {
      createSecureLink: () => ({
        linkId: uuidv7(),
        url: `https://heydovo.com/l/${"C".repeat(43)}`,
        expiresAt: EXPIRES,
      }),
    });

  it("asks for a `pay_link` link bound to the user, the ref, the amount and the summary, under the wallet's key", async () => {
    const fake = minting();
    const correlationId = uuidv7();
    const asked = input();
    expect(await authSecurityFrom(fake.stub).createPayLink(asked, correlationId)).toEqual({
      url: `https://heydovo.com/l/${"C".repeat(43)}`,
      expiresAt: new Date(EXPIRES),
    });
    expect(fake.calls).toEqual([
      { method: "createSecureLink", input: { purpose: "pay_link", ...asked }, correlationId },
    ]);
  });

  it("a broken connection on the one try is UNAVAILABLE, and the mint is never sent a second time", async () => {
    const fake = minting();
    fake.failNext("createSecureLink", "transport");
    await expect(
      authSecurityFrom(fake.stub).createPayLink(input(), uuidv7()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(fake.calls).toHaveLength(1);
  });

  it("a try that times out is UNAVAILABLE, and the mint is never sent a second time (its first try may still land)", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const fake = minting();
    fake.failNext("createSecureLink", "timeout");
    const answer = authSecurityFrom(fake.stub)
      .createPayLink(input(), uuidv7())
      .then(
        (value) => ({ value }),
        (error: unknown) => ({ error }),
      );
    // The sdk's write timeout (10 s), then well past any backoff before a retry (at most 2 s).
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await answer).toMatchObject({ error: { code: "UNAVAILABLE" } });
    expect(fake.calls).toHaveLength(1);
  });

  it("auth-security refusing the re-key (the link used, voided or expired) is LINK_EXPIRED; any other refusal is UNAVAILABLE", async () => {
    for (const code of ["IDEMPOTENCY_KEY_REUSED", "FORBIDDEN", "UNAVAILABLE"] as const) {
      const fake = createFake(authSecurityMethods, {
        createSecureLink: () => {
          throw fakeError(code);
        },
      });
      await expect(
        authSecurityFrom(fake.stub).createPayLink(input(), uuidv7()),
      ).rejects.toMatchObject({
        code: code === "IDEMPOTENCY_KEY_REUSED" ? "LINK_EXPIRED" : "UNAVAILABLE",
      });
      expect(fake.calls, code).toHaveLength(1);
    }
  });
});
