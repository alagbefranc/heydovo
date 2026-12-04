import { describe, expect, it } from "vitest";

import { emailAddressHash } from "../src/email-hash";
import { uuidv7 } from "../src/lib/ids";
import { KEY_V1, KEY_V2, meta, setup } from "./helpers";

/**
 * The emailed security code and the email-confirm link (D-076, D-081 C8, D-094 item 4, D-095
 * item 2, D-096 items 1 and 8, D-100 item 1): sent only to user-service's address whose keyed hash
 * equals the one auth-security sent, straight to Email Service, once per key; nothing of the code,
 * the hash, the link or the address kept or logged.
 */

const CODE = "482913";
const EXPIRES = "2026-12-03T12:10:00.000Z";

async function codeInput(userId: string, address: string, overrides: Record<string, unknown> = {}) {
  return {
    userId,
    addressHash: await emailAddressHash(KEY_V1, address),
    addressKeyVersion: 1,
    purpose: "pin_reset",
    code: CODE,
    expiresAt: EXPIRES,
    locale: "en",
    idempotencyKey: `email-code:${uuidv7()}`,
    ...overrides,
  };
}

const errorOf = async (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (e: unknown) => (e as { code?: string }).code,
  );

describe("sendSecurityCode", () => {
  it("emails the code from security@ to the confirmed address whose hash matches, in the person's language", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "Ada@Example.com");
    await expect(
      t.h.sendSecurityCode(await codeInput(userId, " ada@example.com ", { locale: "fr" }), meta()),
    ).resolves.toEqual({ sent: true });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ from: "security@heydovo.com", to: "Ada@Example.com" });
    expect(t.sent[0]?.subject).toBe("Votre code de sécurité Hey Dovo");
    expect(t.sent[0]?.text).toContain(CODE);
    expect(t.sent[0]?.text).toContain("10 minutes");
  });

  it("sends to the previous address when that is the one whose hash auth-security holds (D-100 item 1)", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "new@example.com");
    t.address(userId, "previous", "old@example.com");
    await t.h.sendSecurityCode(await codeInput(userId, "old@example.com"), meta());
    expect(t.sent.map((e) => e.to)).toEqual(["old@example.com"]);
  });

  it("uses the key of the version sent, and an unknown version is FORBIDDEN (D-095 item 2)", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const v2 = await emailAddressHash(KEY_V2, "ada@example.com");
    await expect(
      t.h.sendSecurityCode(
        await codeInput(userId, "ada@example.com", { addressHash: v2, addressKeyVersion: 2 }),
        meta(),
      ),
    ).resolves.toEqual({ sent: true });
    expect(
      await errorOf(
        t.h.sendSecurityCode(
          await codeInput(userId, "ada@example.com", { addressHash: v2, addressKeyVersion: 3 }),
          meta(),
        ),
      ),
    ).toBe("FORBIDDEN");
    // The v1 hash under version 2 matches nothing.
    expect(
      await errorOf(
        t.h.sendSecurityCode(
          await codeInput(userId, "ada@example.com", { addressKeyVersion: 2 }),
          meta(),
        ),
      ),
    ).toBe("FORBIDDEN");
    expect(t.sent).toHaveLength(1);
  });

  it("an address changed elsewhere gets nothing: FORBIDDEN, never saying which part differed", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "someone.else@example.com");
    expect(
      await errorOf(t.h.sendSecurityCode(await codeInput(userId, "ada@example.com"), meta())),
    ).toBe("FORBIDDEN");
    expect(t.sent).toEqual([]);
    expect(t.state().log).toEqual([]);
  });

  it("NOT_FOUND when the person has no address at all", async () => {
    const t = setup();
    expect(
      await errorOf(t.h.sendSecurityCode(await codeInput(uuidv7(), "ada@example.com"), meta())),
    ).toBe("NOT_FOUND");
    expect(t.sent).toEqual([]);
  });

  it("a retry with the same key sends nothing new and answers the same; the same key for another request is refused", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const input = await codeInput(userId, "ada@example.com");
    await t.h.sendSecurityCode(input, meta());
    await expect(t.h.sendSecurityCode(input, meta())).resolves.toEqual({ sent: true });
    expect(t.sent).toHaveLength(1);
    expect(await errorOf(t.h.sendSecurityCode({ ...input, purpose: "unfreeze" }, meta()))).toBe(
      "IDEMPOTENCY_KEY_REUSED",
    );
    expect(t.sent).toHaveLength(1);
  });

  it("a send Email Service refused is UNAVAILABLE and leaves no claim, so a retry with the same key can send", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const input = await codeInput(userId, "ada@example.com");
    t.control.mailFails = true;
    expect(await errorOf(t.h.sendSecurityCode(input, meta()))).toBe("UNAVAILABLE");
    expect(t.state().log).toEqual([]);
    t.control.mailFails = false;
    await expect(t.h.sendSecurityCode(input, meta())).resolves.toEqual({ sent: true });
    expect(t.sent).toHaveLength(1);
  });

  it("a send with no clear answer (a timeout) keeps the claim: UNAVAILABLE, and a retry with that key sends nothing (decision 8)", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const input = await codeInput(userId, "ada@example.com");
    t.control.mailTimesOut = true;
    expect(await errorOf(t.h.sendSecurityCode(input, meta()))).toBe("UNAVAILABLE");
    expect(t.state().log[0]?.status).toBe("sending");
    t.control.mailTimesOut = false;
    expect(await errorOf(t.h.sendSecurityCode(input, meta()))).toBe("UNAVAILABLE");
    expect(t.sent).toEqual([]);
  });

  it("a claim left 'sending' (the send's record failed after Email Service took it): the email counts as sent; a retry with that key is UNAVAILABLE and sends nothing (decision 8)", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const input = await codeInput(userId, "ada@example.com");
    t.faults.add("markSent");
    await expect(t.h.sendSecurityCode(input, meta())).resolves.toEqual({ sent: true });
    expect(t.lines.some((l) => l.includes('"email_sent_unrecorded"'))).toBe(true);
    t.faults.clear();
    expect(t.state().log[0]?.status).toBe("sending");
    expect(await errorOf(t.h.sendSecurityCode(input, meta()))).toBe("UNAVAILABLE");
    expect(t.sent).toHaveLength(1);
  });

  it("a failed send whose claim cannot be dropped is still UNAVAILABLE, with a claim_stuck warning", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    t.control.mailFails = true;
    t.faults.add("dropClaim");
    expect(
      await errorOf(t.h.sendSecurityCode(await codeInput(userId, "ada@example.com"), meta())),
    ).toBe("UNAVAILABLE");
    expect(t.lines.some((l) => l.includes('"claim_stuck"'))).toBe(true);
    expect(t.sent).toEqual([]);
  });

  it("two calls at once with one key send one email", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const input = await codeInput(userId, "ada@example.com");
    const results = await Promise.allSettled([
      t.h.sendSecurityCode(input, meta()),
      t.h.sendSecurityCode(input, meta()),
    ]);
    expect(t.sent).toHaveLength(1);
    expect(results.some((r) => r.status === "fulfilled")).toBe(true);
  });

  it("states the minutes left from expiresAt, and sends nothing for a code already expired", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    t.advance(7 * 60_000);
    await t.h.sendSecurityCode(await codeInput(userId, "ada@example.com"), meta());
    expect(t.sent[0]?.text).toContain("3 minutes");
    t.advance(3 * 60_000);
    expect(
      await errorOf(t.h.sendSecurityCode(await codeInput(userId, "ada@example.com"), meta())),
    ).toBe("VALIDATION_FAILED");
    expect(t.sent).toHaveLength(1);
  });

  it("user-service failing, no keys or no email binding: UNAVAILABLE, nothing sent", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    t.control.bookFails = true;
    expect(
      await errorOf(t.h.sendSecurityCode(await codeInput(userId, "ada@example.com"), meta())),
    ).toBe("UNAVAILABLE");
    t.control.bookFails = false;
    t.deps.hasher = undefined;
    expect(
      await errorOf(t.h.sendSecurityCode(await codeInput(userId, "ada@example.com"), meta())),
    ).toBe("UNAVAILABLE");
    expect(t.sent).toEqual([]);
  });

  it("keeps only the send's record: no code, hash or address in the log rows, the outbox or the log lines", async () => {
    const t = setup();
    const userId = uuidv7();
    t.address(userId, "confirmed", "ada@example.com");
    const input = await codeInput(userId, "ada@example.com");
    await t.h.sendSecurityCode(input, meta());
    await errorOf(t.h.sendSecurityCode(await codeInput(userId, "x@example.com"), meta()));
    const kept = JSON.stringify([t.state().log, t.state().events, t.lines]);
    for (const secret of [CODE, input.addressHash, "ada@example.com"]) {
      expect(kept).not.toContain(secret);
    }
    expect(t.state().events).toEqual([]);
    expect(t.state().log).toEqual([
      expect.objectContaining({
        recipientType: "user",
        recipientId: userId,
        channel: "email",
        templateKey: "email.security_code",
        status: "sent",
      }),
    ]);
  });

  it("refuses a malformed input as VALIDATION_FAILED", async () => {
    const t = setup();
    expect(
      await errorOf(
        t.h.sendSecurityCode(
          { ...(await codeInput(uuidv7(), "a@example.com")), code: "12" },
          meta(),
        ),
      ),
    ).toBe("VALIDATION_FAILED");
    expect(await errorOf(t.h.sendSecurityCode({}, { correlationId: "nope" }))).toBe(
      "VALIDATION_FAILED",
    );
  });
});

describe("sendEmailConfirm", () => {
  const URL = "https://staging.heydovo.com/l/confirm-token-made-up";

  async function confirmInput(userId: string, pendingId: string, address: string) {
    return {
      userId,
      pendingId,
      addressHash: await emailAddressHash(KEY_V1, address),
      addressKeyVersion: 1,
      confirmUrl: URL,
      expiresAt: "2026-12-04T12:00:00.000Z",
      locale: "en",
      idempotencyKey: `email-confirm-send:${pendingId}`,
    };
  }

  it("emails the confirm link to the pending address read by its pendingId, when its hash matches", async () => {
    const t = setup();
    const userId = uuidv7();
    const pendingId = uuidv7();
    t.address(userId, "pending", "new@example.com", { pendingId });
    await expect(
      t.h.sendEmailConfirm(await confirmInput(userId, pendingId, "new@example.com"), meta()),
    ).resolves.toEqual({ sent: true });
    expect(t.addressReads).toEqual([{ userId, which: "pending", pendingId }]);
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0]).toMatchObject({ from: "security@heydovo.com", to: "new@example.com" });
    expect(t.sent[0]?.text).toContain(URL);
    expect(t.sent[0]?.text).toContain("24 hours");
  });

  it("states the hours left from expiresAt", async () => {
    const t = setup();
    const userId = uuidv7();
    const pendingId = uuidv7();
    t.address(userId, "pending", "new@example.com", { pendingId });
    t.advance(20 * 3_600_000);
    await t.h.sendEmailConfirm(await confirmInput(userId, pendingId, "new@example.com"), meta());
    expect(t.sent[0]?.text).toContain("4 hours");
  });

  it("FORBIDDEN on another hash, NOT_FOUND with no such pending address; never the confirmed one instead", async () => {
    const t = setup();
    const userId = uuidv7();
    const pendingId = uuidv7();
    t.address(userId, "confirmed", "new@example.com");
    expect(
      await errorOf(
        t.h.sendEmailConfirm(await confirmInput(userId, pendingId, "new@example.com"), meta()),
      ),
    ).toBe("NOT_FOUND");
    t.address(userId, "pending", "other@example.com", { pendingId });
    expect(
      await errorOf(
        t.h.sendEmailConfirm(await confirmInput(userId, pendingId, "new@example.com"), meta()),
      ),
    ).toBe("FORBIDDEN");
    expect(t.sent).toEqual([]);
  });

  it("sends once per key and never keeps or logs the link", async () => {
    const t = setup();
    const userId = uuidv7();
    const pendingId = uuidv7();
    t.address(userId, "pending", "new@example.com", { pendingId });
    const input = await confirmInput(userId, pendingId, "new@example.com");
    await t.h.sendEmailConfirm(input, meta());
    await t.h.sendEmailConfirm(input, meta());
    expect(t.sent).toHaveLength(1);
    const kept = JSON.stringify([t.state().log, t.lines]);
    expect(kept).not.toContain("confirm-token-made-up");
    expect(kept).not.toContain("new@example.com");
  });
});
