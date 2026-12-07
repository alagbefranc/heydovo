import { describe, expect, it } from "vitest";

import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { LINK_OTP_PURPOSE, newOtpCode, noOtpSender, OtpNotSent, otpHasherFrom } from "../src/otp";
import { addLink, block, meta, NOW } from "./helpers";
import { pinRow } from "./pin-helpers";
import type { TestDeps } from "./helpers";
import { testDeps } from "./helpers";

/**
 * startOtp and verifyOtp (docs/ALGORITHMS.md §9, docs/AUTH.md §2; D-021, D-082 item 4) through the
 * handler frame. The sender is the test double (`fakeOtpSender`): the only place a code exists
 * outside the hash, and only in memory.
 */

const PHONE = "+14165550173";
const MIN = 60_000;
// The card a pin_approve approval names (D-156, owner amendment 2026-12-07, item 5).
const CARD = uuidv7();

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
    expect(d.otpSender.sent[0]).toMatchObject({
      toE164: PHONE,
      purpose: "setup",
      locale: "fr",
      // The challenge id is messaging-gateway's key: unique per code (D-142 item 1).
      idempotencyKey: out.challengeId,
    });
    expect(d.otpSender.sent[0]?.correlationId).toMatch(/^[0-9a-f-]{36}$/);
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

  it("logs why messaging-gateway did not send (the contract's reason), never the code", async () => {
    const d = await deps();
    const { token } = await linkOf(d);
    const codes: string[] = [];
    d.otpSender.send = (message) => {
      codes.push(message.code);
      return Promise.reject(new OtpNotSent("opted_out"));
    };
    await expect(start(d, token)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    const logs = d.logs.join("\n");
    expect(logs).toContain("one-time code not sent: opted_out");
    expect(logs).not.toContain(codes[0] ?? "none");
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

describe("verifyOtp: a number another account holds needs that account's PIN (D-106)", () => {
  const HOLDER = "01900000-0000-7000-8000-0000000000aa";
  const PIN = "482915";
  async function bsuidSetup(holder: { suspended?: boolean } | null = {}) {
    const d = await deps();
    d.pinStore.pins.set(HOLDER, pinRow(HOLDER, PIN));
    d.phoneHolders = {
      get: (phone) =>
        Promise.resolve(
          phone === PHONE && holder !== null
            ? { userId: HOLDER, suspended: holder.suspended === true }
            : undefined,
        ),
    };
    const { token, link } = await linkOf(d);
    const { challengeId } = await start(d, token);
    return { d, token, link, challengeId, code: lastCode(d) };
  }
  const verify = (d: TestDeps, input: unknown) => createHandlers(d).verifyOtp(input, meta());
  const phoneVerified = (d: TestDeps) =>
    d.pinStore.outbox.filter((e) => e.type === "auth.phone_verified").map((e) => e.data);

  it("the code alone is not enough: refused, the code kept, nothing verified; with the PIN, verified naming the holder", async () => {
    const { d, token, link, challengeId, code } = await bsuidSetup();
    await expect(verify(d, { challengeId, code, token })).rejects.toMatchObject({
      code: "PIN_INCORRECT",
    });
    expect(phoneVerified(d)).toEqual([]);
    expect(link.otpVerifiedAt).toBeUndefined();
    expect(d.pinStore.pins.get(HOLDER)?.failedAttempts).toBe(0);
    await expect(verify(d, { challengeId, code, token, holderPin: PIN })).resolves.toEqual({
      verified: true,
    });
    expect(phoneVerified(d)).toEqual([
      { userId: link.userId, phoneE164: PHONE, holderUserId: HOLDER },
    ]);
  });

  it("wrong PINs never touch the holder's lock: 5 per number per 24 hours, then refused for the day and the code spent", async () => {
    const { d, token, link, challengeId, code } = await bsuidSetup();
    for (let i = 0; i < 4; i += 1) {
      await expect(
        verify(d, { challengeId, code, token, holderPin: "000000" }),
      ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    }
    await expect(
      verify(d, { challengeId, code, token, holderPin: "000000" }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    // The code is spent, even with the right PIN now.
    await expect(verify(d, { challengeId, code, token, holderPin: PIN })).rejects.toMatchObject({
      code: "OTP_EXPIRED",
    });
    // A new code the same day: still refused, before the PIN is checked.
    const again = await start(d, token);
    const verifies = d.hasher.verifies;
    await expect(
      verify(d, { challengeId: again.challengeId, code: lastCode(d), token, holderPin: PIN }),
    ).rejects.toMatchObject({ code: "RATE_LIMITED" });
    expect(d.hasher.verifies).toBe(verifies);
    expect(phoneVerified(d)).toEqual([]);
    expect(link.otpVerifiedAt).toBeUndefined();
    // The holder's own PIN and lock are untouched: no failure, no lock, no PIN event.
    expect(d.pinStore.pins.get(HOLDER)).toMatchObject({ failedAttempts: 0, lockedAt: undefined });
    expect(d.store.blocks).toEqual([]);
    expect(d.pinStore.outbox).toEqual([]);
    const approve = await addLink(d.store, {
      userId: HOLDER,
      purpose: "pin_approve",
      amountCents: 4250,
      expiresAt: new Date(d.clock.now() + 10 * MIN),
      otpVerifiedAt: new Date(d.clock.now() - 1000),
    });
    await expect(
      createHandlers(d).verifyPin({ token: approve.token, pin: PIN, savedCardId: CARD }, meta()),
    ).resolves.toEqual({ ok: true });
  });

  it("the day's cap ends after 24 hours", async () => {
    const { d, token, challengeId, code } = await bsuidSetup();
    for (let i = 0; i < 5; i += 1) {
      await verify(d, { challengeId, code, token, holderPin: "000000" }).catch(() => undefined);
    }
    d.clock.advance(24 * 60 * MIN);
    const fresh = await linkOf(d);
    const again = await start(d, fresh.token);
    await expect(
      verify(d, {
        challengeId: again.challengeId,
        code: lastCode(d),
        token: fresh.token,
        holderPin: PIN,
      }),
    ).resolves.toEqual({ verified: true });
  });

  it("a wrong code never reaches the PIN (no oracle before the code)", async () => {
    const { d, token, challengeId, code } = await bsuidSetup();
    const before = d.hasher.verifies;
    await expect(
      verify(d, {
        challengeId,
        code: code === "000000" ? "111111" : "000000",
        token,
        holderPin: PIN,
      }),
    ).rejects.toMatchObject({ code: "OTP_INCORRECT" });
    expect(d.hasher.verifies).toBe(before);
  });

  it("a Frozen or suspended holder is refused before the PIN is checked", async () => {
    const frozen = await bsuidSetup();
    frozen.d.store.blocks.push(block({ kind: "frozen", subjectId: HOLDER }));
    await expect(
      verify(frozen.d, {
        challengeId: frozen.challengeId,
        code: frozen.code,
        token: frozen.token,
        holderPin: PIN,
      }),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    const suspended = await bsuidSetup({ suspended: true });
    await expect(
      verify(suspended.d, {
        challengeId: suspended.challengeId,
        code: suspended.code,
        token: suspended.token,
        holderPin: PIN,
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    for (const { d } of [frozen, suspended]) {
      expect(d.hasher.verifies).toBe(0);
      expect(phoneVerified(d)).toEqual([]);
    }
  });

  it("a first link, where no other account holds the number, stays the code alone", async () => {
    const { d, token, link, challengeId, code } = await bsuidSetup(null);
    await expect(verify(d, { challengeId, code, token })).resolves.toEqual({ verified: true });
    expect(phoneVerified(d)).toEqual([{ userId: link.userId, phoneE164: PHONE }]);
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
