import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { LINK_OTP_PURPOSE, newOtpCode, noOtpSender, otpHasherFrom } from "../src/otp";
import { addLink, block, meta, NOW } from "./helpers";
import type { TestDeps } from "./helpers";
import { testDeps } from "./helpers";

/**
 * startOtp and verifyOtp (docs/ALGORITHMS.md §9, docs/AUTH.md §2; D-021, D-082 item 4) through the
 * handler frame. The sender is the test double (`fakeOtpSender`): the only place a code exists
 * outside the hash, and only in memory.
 */

const PHONE = "+14165550173";
const MIN = 60_000;

async function deps(): Promise<TestDeps> {
  return testDeps({ profile: { locale: "fr", firstName: "Ama", phoneE164: PHONE } });
}

async function linkOf(
  d: TestDeps,
  purpose: "setup" | "unfreeze" | "pin_approve" | "privacy" = "setup",
) {
  return addLink(d.store, {
    purpose,
    expiresAt: new Date(d.clock.now() + 30 * MIN),
    ...(purpose === "pin_approve"
      ? {}
      : { refType: undefined, refId: undefined, amountCents: undefined }),
  });
}

const key = () => `otp:${uuidv7()}`;

async function start(d: TestDeps, token: string, purpose = "setup", idempotencyKey = key()) {
  return createHandlers(d).startOtp({ purpose, token, idempotencyKey }, meta());
}

function lastCode(d: TestDeps): string {
  const sent = d.otpSender.sent.at(-1);
  if (sent === undefined) throw new Error("nothing sent");
  return sent.code;
}

describe("startOtp", () => {
  it("sends 6 digits to the link's user's phone, stores only a keyed hash, 5 minutes", async () => {
    const d = await deps();
    const { token, link } = await linkOf(d);
    const out = await start(d, token);
    expect(out).toMatchObject({ expiresAt: new Date(NOW + 5 * MIN).toISOString(), sendsLeft: 2 });
    expect(d.otpSender.sent).toHaveLength(1);
    expect(d.otpSender.sent[0]).toMatchObject({ toE164: PHONE, purpose: "setup", locale: "fr" });
    expect(d.otpSender.sent[0]?.code).toMatch(/^\d{6}$/);
    const row = d.pinStore.otps[0];
    expect(row).toMatchObject({ id: out.challengeId, linkId: link.id, userId: link.userId });
    expect(row?.codeHash).toMatch(/^[0-9a-f]{64}$/);
    expect(row?.codeHash).not.toContain(lastCode(d));
    // Neither the code nor the hash is in the answer or any log.
    const text = JSON.stringify(out) + d.logs.join("\n");
    expect(text).not.toContain(lastCode(d));
    expect(text).not.toContain(row?.codeHash);
  });

  it("refuses a purpose that is not the link's (the gateway's owed check)", async () => {
    const d = await deps();
    const { token } = await linkOf(d, "setup");
    await expect(start(d, token, "privacy")).rejects.toMatchObject({ code: "LINK_INVALID" });
    const approve = await linkOf(d, "pin_approve");
    await expect(start(d, approve.token, "pin_approve")).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect((await start(d, approve.token, "reverify")).challengeId).toBeDefined();
    expect(LINK_OTP_PURPOSE.not_me).toBeUndefined();
    expect(d.otpSender.sent).toHaveLength(1);
  });

  it("refuses unknown, used, expired and code-less links before anything is written", async () => {
    const d = await deps();
    const used = await linkOf(d);
    used.link.usedAt = new Date(NOW - 1000);
    const old = await linkOf(d);
    old.link.expiresAt = new Date(NOW - 1000);
    const notMe = await addLink(d.store, { purpose: "not_me", expiresAt: new Date(NOW + MIN) });
    await expect(start(d, used.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(start(d, old.token)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    await expect(start(d, notMe.token, "setup")).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(start(d, "A".repeat(43))).rejects.toMatchObject({ code: "LINK_INVALID" });
    expect(d.pinStore.otps).toHaveLength(0);
    expect(d.otpSender.sent).toHaveLength(0);
  });

  it("sends at most 3 codes per 15 minutes per number, counted under the number's lock", async () => {
    const d = await deps();
    const { token } = await linkOf(d);
    expect((await start(d, token)).sendsLeft).toBe(2);
    expect((await start(d, token)).sendsLeft).toBe(1);
    expect((await start(d, token)).sendsLeft).toBe(0);
    await expect(start(d, token)).rejects.toMatchObject({ code: "OTP_SEND_LIMIT" });
    expect(d.otpSender.sent).toHaveLength(3);
    expect(d.pinStore.locks.every((k) => k === `authsec.otp:${PHONE}`)).toBe(true);
    d.clock.advance(15 * MIN + 1);
    expect((await start(d, token)).sendsLeft).toBe(2);
  });

  it("a new code ends the open one for the same link; a retry with the same key sends nothing", async () => {
    const d = await deps();
    const { token } = await linkOf(d);
    const k = key();
    const first = await start(d, token, "setup", k);
    const again = await start(d, token, "setup", k);
    expect(again.challengeId).toBe(first.challengeId);
    expect(d.otpSender.sent).toHaveLength(1);
    const second = await start(d, token);
    expect(d.pinStore.otps.find((o) => o.id === first.challengeId)?.consumedAt).toBeDefined();
    expect(d.pinStore.otps.find((o) => o.id === second.challengeId)?.consumedAt).toBeUndefined();
    // The same key for another link is refused.
    const other = await linkOf(d);
    await expect(start(d, other.token, "setup", k)).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });

  it("refuses while Frozen for a spend, a reset or Muse, never for the unfreeze page", async () => {
    const d = await deps();
    const approve = await linkOf(d, "pin_approve");
    d.store.blocks.push(block({ kind: "frozen", subjectId: approve.link.userId }));
    await expect(start(d, approve.token, "reverify")).rejects.toMatchObject({
      code: "ACCOUNT_FROZEN",
    });
    const unfreeze = await addLink(d.store, {
      userId: approve.link.userId,
      purpose: "unfreeze",
      refType: undefined,
      refId: undefined,
      amountCents: undefined,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    expect((await start(d, unfreeze.token, "unfreeze")).sendsLeft).toBe(2);
  });

  it("fails closed with no sender, no pepper, no phone or no profile, writing nothing", async () => {
    const d = await deps();
    const { token } = await linkOf(d);
    const noSender = createHandlers({ ...d, otpSender: noOtpSender });
    await expect(
      noSender.startOtp({ purpose: "setup", token, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const noPepper = createHandlers({ ...d, otpHasher: undefined });
    await expect(
      noPepper.startOtp({ purpose: "setup", token, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const noPhone = createHandlers({
      ...d,
      profiles: { get: () => Promise.resolve({ locale: "en", firstName: undefined }) },
    });
    await expect(
      noPhone.startOtp({ purpose: "setup", token, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const noProfile = createHandlers({ ...d, profiles: { get: () => Promise.resolve(undefined) } });
    await expect(
      noProfile.startOtp({ purpose: "setup", token, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.pinStore.otps).toHaveLength(0);
  });

  it("a send that fails ends the challenge and answers UNAVAILABLE; the code is not logged", async () => {
    const d = await deps();
    const { token } = await linkOf(d);
    d.otpSender.fail = true;
    await expect(start(d, token)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(d.pinStore.otps[0]?.consumedAt).toBeDefined();
  });

  it("a page never names a phone; vendor-service only names one, for its own purpose", async () => {
    const d = await deps();
    const h = createHandlers(d);
    await expect(
      h.startOtp(
        { purpose: "vendor_staff_phone", phoneE164: PHONE, idempotencyKey: key() },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    await expect(
      h.startVendorOtp({ purpose: "setup", phoneE164: PHONE, idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    const out = await h.startVendorOtp(
      { purpose: "vendor_staff_phone", phoneE164: PHONE, idempotencyKey: key() },
      meta(),
    );
    expect(d.otpSender.sent[0]?.toE164).toBe(PHONE);
    await expect(
      h.verifyVendorOtp({ challengeId: out.challengeId, code: lastCode(d) }, meta()),
    ).resolves.toEqual({ verified: true });
  });
});

describe("verifyOtp", () => {
  async function started(d: TestDeps, purpose: "setup" | "unfreeze" = "setup") {
    const { token, link } = await linkOf(d, purpose);
    const { challengeId } = await start(d, token, purpose);
    return { token, link, challengeId, code: lastCode(d) };
  }
  const verify = (d: TestDeps, input: unknown) => createHandlers(d).verifyOtp(input, meta());
  const wrong = (code: string) => (code === "000000" ? "111111" : "000000");

  it("the right code confirms the link once and, for setup, says the phone is verified", async () => {
    const d = await deps();
    const { token, link, challengeId, code } = await started(d);
    await expect(verify(d, { challengeId, code, token })).resolves.toEqual({ verified: true });
    expect(link.otpVerifiedAt?.getTime()).toBe(NOW);
    expect(d.pinStore.outbox.map((e) => [e.type, e.data])).toEqual([
      ["auth.phone_verified", { userId: link.userId, phoneE164: PHONE }],
    ]);
    // Used once: the same code again is spent.
    await expect(verify(d, { challengeId, code, token })).rejects.toMatchObject({
      code: "OTP_EXPIRED",
    });
  });

  it("a wrong code counts; the fifth wrong try spends the challenge", async () => {
    const d = await deps();
    const { token, link, challengeId, code } = await started(d, "unfreeze");
    for (let i = 0; i < 4; i += 1) {
      await expect(verify(d, { challengeId, code: wrong(code), token })).rejects.toMatchObject({
        code: "OTP_INCORRECT",
      });
    }
    await expect(verify(d, { challengeId, code: wrong(code), token })).rejects.toMatchObject({
      code: "RATE_LIMITED",
    });
    await expect(verify(d, { challengeId, code, token })).rejects.toMatchObject({
      code: "OTP_EXPIRED",
    });
    expect(link.otpVerifiedAt).toBeUndefined();
    expect(d.pinStore.outbox).toHaveLength(0);
  });

  it("expires after 5 minutes", async () => {
    const d = await deps();
    const { token, challengeId, code } = await started(d);
    d.clock.advance(5 * MIN);
    await expect(verify(d, { challengeId, code, token })).rejects.toMatchObject({
      code: "OTP_EXPIRED",
    });
  });

  it("is bound to its link: another link's token, or none, is refused", async () => {
    const d = await deps();
    const { challengeId, code } = await started(d);
    const other = await linkOf(d);
    await expect(verify(d, { challengeId, code, token: other.token })).rejects.toMatchObject({
      code: "LINK_INVALID",
    });
    await expect(verify(d, { challengeId, code })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    await expect(
      createHandlers(d).verifyVendorOtp({ challengeId, code }, meta()),
    ).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(
      verify(d, { challengeId: uuidv7(), code, token: other.token }),
    ).rejects.toMatchObject({ code: "LINK_INVALID" });
  });

  it("a link used meanwhile is not confirmed, and the code is not spent", async () => {
    const d = await deps();
    const { token, link, challengeId, code } = await started(d);
    // Resolved live by the gateway, then used (or voided by a freeze) before the code arrives.
    const original = d.pinStore.transaction.bind(d.pinStore);
    d.pinStore.transaction = (work, access) => {
      link.usedAt = new Date(NOW);
      return original(work, access);
    };
    await expect(verify(d, { challengeId, code, token })).rejects.toMatchObject({
      code: "LINK_INVALID",
    });
    expect(d.pinStore.otps[0]?.consumedAt).toBeUndefined();
    expect(link.otpVerifiedAt).toBeUndefined();
  });

  it("fails closed without the pepper", async () => {
    const d = await deps();
    const { token, challengeId, code } = await started(d);
    await expect(
      createHandlers({ ...d, otpHasher: undefined }).verifyOtp(
        { challengeId, code, token },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});

describe("the code itself", () => {
  it("is 6 digits, and different peppers or challenges give different hashes", async () => {
    for (let i = 0; i < 200; i += 1) expect(newOtpCode()).toMatch(/^\d{6}$/);
    const a = otpHasherFrom("pepper-a-0123456789abcdef0123456789");
    const b = otpHasherFrom("pepper-b-0123456789abcdef0123456789");
    expect(otpHasherFrom(undefined)).toBeUndefined();
    const id = uuidv7();
    expect(await a?.hash(id, "123456")).not.toBe(await b?.hash(id, "123456"));
    expect(await a?.hash(id, "123456")).not.toBe(await a?.hash(uuidv7(), "123456"));
    expect(await a?.hash(id, "123456")).toBe(await a?.hash(id, "123456"));
  });
});
