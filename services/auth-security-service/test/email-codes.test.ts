import { notificationMethods } from "@heydovo/contracts";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import {
  EMAIL_CODE_LOCK_HOURS,
  EMAIL_CODE_LOCK_WRONG,
  EMAIL_CODE_MAX_SENDS,
  EMAIL_CODE_MINUTES,
  EMAIL_CODE_TRIES,
  EMAIL_PASS_MINUTES,
} from "../src/email-codes";
import type { EmailCodeMessage, EmailCodeSender } from "../src/email-codes";
import { createHandlers } from "../src/handlers";
import { emailCodeSenderFrom } from "../src/notification-service";
import { uuidv7 } from "../src/lib/ids";
import { withPasskeyFactor } from "../src/passkeys";
import { noResetChecks } from "../src/pins";
import { pinStateFromTable } from "../src/sources";
import { confirmedEmail } from "./email-helpers";
import { addLink, meta, NOW, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { enrol, softwarePasskey } from "./passkey-helpers";
import { pinRow } from "./pin-helpers";

/**
 * The emailed code (D-076, D-081 C3, C5, C8, D-082 3.6, D-094 items 1, 2 and 4): a 6-digit code
 * emailed through notification-service's private method to the person's confirmed address,
 * bound to the link; a right code answers a one-time pass to that browser only, which `setPin`
 * (with the texted code) and `unfreeze` (with the texted code) must present.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const PIN = "482913";
const NEW_PIN = "730541";
const PHONE = "+14165550123";
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

interface FakeSender extends EmailCodeSender {
  sent: EmailCodeMessage[];
  fail: boolean;
  /** While set, notification-service answers only once it resolves. */
  gate: Promise<void> | undefined;
}

/**
 * The real sender (src/notification-service.ts) over the sdk's typed fake of notification-service:
 * every message is parsed with packages/contracts `sendSecurityCode`, so a drift from the contract
 * fails these tests.
 */
function fakeSender(): FakeSender {
  const record = {
    sent: [] as EmailCodeMessage[],
    fail: false,
    gate: undefined as Promise<void> | undefined,
  };
  const fake = createFake(notificationMethods, {
    sendSecurityCode: async (input) => {
      if (record.gate !== undefined) await record.gate;
      if (record.fail) throw fakeError("FORBIDDEN");
      record.sent.push(input);
      return { sent: true as const };
    },
  });
  return Object.assign(record, emailCodeSenderFrom(fake.stub));
}

async function deps(): Promise<TestDeps & { sender: FakeSender }> {
  const d = await testDeps({ profile: { locale: "fr", firstName: undefined, phoneE164: PHONE } });
  d.pinStates = pinStateFromTable(d.pinStore);
  const sender = fakeSender();
  d.emailSender = sender;
  // Wired as src/index.ts wires it.
  d.resetChecks = {
    factorPassed: (...args) =>
      withPasskeyFactor(noResetChecks, d.passkeys, d.webauthn, d.emails).factorPassed(...args),
    useFactor: (...args) =>
      withPasskeyFactor(noResetChecks, d.passkeys, d.webauthn, d.emails).useFactor(...args),
    simChange: () => Promise.resolve("unavailable"),
  };
  return Object.assign(d, { sender });
}

async function link(
  d: TestDeps,
  userId: string,
  purpose: "pin_reset" | "unfreeze" | "setup" = "pin_reset",
  otp = false,
) {
  return addLink(d.store, {
    userId,
    purpose,
    ...noRef,
    // Longer than a real link, so the lock's hours can pass in one test.
    expiresAt: new Date(d.clock.now() + 48 * HOUR),
    ...(otp ? { otpVerifiedAt: new Date(d.clock.now() - 1000) } : {}),
  });
}

/** A person with a PIN, a confirmed email that counts and a live `pin_reset` link. */
async function setUp(d: TestDeps, options: { otp?: boolean } = {}) {
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN));
  const email = confirmedEmail(d.emails, userId);
  const { token, link: row } = await link(d, userId, "pin_reset", options.otp ?? false);
  return { userId, email, token, link: row };
}

/** As SecurePagesApi runs it: the delivery is handed to `waitUntil`, awaited here after the answer. */
async function start(d: TestDeps, token: string) {
  const later: Promise<void>[] = [];
  const out = await createHandlers(d).startEmailCode({ token }, meta(), (work) => later.push(work));
  await Promise.all(later);
  return out;
}
const finish = (d: TestDeps, token: string, code: string) =>
  createHandlers(d).finishEmailCode({ token, code }, meta()) as Promise<{
    emailPass: string;
    expiresAt: string;
  }>;
const wrongOf = (code: string) => (code === "000000" ? "000001" : "000000");

describe("startEmailCode: the code goes to the confirmed address only (D-081 C8, D-094 item 1)", () => {
  it("emails a 6-digit code bound to the address's hash, 10 minutes, in the person's language", async () => {
    const d = await deps();
    const { userId, email, token } = await setUp(d);
    const out = await start(d, token);
    expect(out).toEqual({ expiresAt: new Date(NOW + EMAIL_CODE_MINUTES * MIN).toISOString() });
    expect(EMAIL_CODE_MINUTES).toBe(10);
    expect(d.sender.sent).toHaveLength(1);
    const [message] = d.sender.sent;
    expect(message).toMatchObject({
      userId,
      addressHash: email.addressHash,
      purpose: "pin_reset",
      locale: "fr",
      expiresAt: out.expiresAt,
    });
    expect(message?.code).toMatch(/^\d{6}$/);
    // Only a keyed hash of the code is kept, never the code.
    const stored = JSON.stringify(d.emails.challenges);
    expect(stored).not.toContain(`"${message?.code ?? "x"}"`);
    expect(d.logs.join("\n")).not.toContain(message?.code ?? "x");
  });

  it("sends the key version that made the address's hash (D-095 item 2)", async () => {
    const d = await deps();
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    confirmedEmail(d.emails, userId, { keyVersion: 2, addressHash: "ef".repeat(32) });
    const { token } = await link(d, userId);
    await start(d, token);
    expect(d.sender.sent[0]).toMatchObject({ addressHash: "ef".repeat(32), addressKeyVersion: 2 });
  });

  it("answers the same and sends nothing without a confirmed email that counts (no oracle)", async () => {
    const d = await deps();
    const cases: ((userId: string) => void)[] = [
      () => undefined,
      (userId) => confirmedEmail(d.emails, userId, { confirmedAt: undefined }),
      (userId) => confirmedEmail(d.emails, userId, { removedAt: new Date(NOW - 1000) }),
      (userId) => confirmedEmail(d.emails, userId, { countsFrom: new Date(NOW + HOUR) }),
      (userId) => confirmedEmail(d.emails, userId, { countsFrom: undefined }),
      (userId) =>
        confirmedEmail(d.emails, userId, { cancelledAt: new Date(NOW), cancelledBy: "staff" }),
    ];
    for (const arrange of cases) {
      const userId = uuidv7();
      arrange(userId);
      const { token } = await link(d, userId);
      await expect(start(d, token)).resolves.toEqual({
        expiresAt: new Date(NOW + EMAIL_CODE_MINUTES * MIN).toISOString(),
      });
    }
    expect(d.sender.sent).toEqual([]);
  });

  it("sends nothing when a passkey decides: never a downgrade from a passkey (D-081)", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    enrol(d.passkeys, userId, await softwarePasskey());
    await expect(start(d, token)).resolves.toBeDefined();
    const flagged = await setUp(d);
    enrol(d.passkeys, flagged.userId, await softwarePasskey(), { flaggedAt: new Date(NOW) });
    await expect(start(d, flagged.token)).resolves.toBeDefined();
    expect(d.sender.sent).toEqual([]);
  });

  it("fails closed: UNAVAILABLE without the sender, the code pepper or the relying party", async () => {
    for (const unset of ["emailSender", "otpHasher", "webauthn"] as const) {
      const d = await deps();
      const { token } = await setUp(d);
      d[unset] = undefined;
      await expect(start(d, token)).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(d.emails.challenges).toEqual([]);
    }
  });

  it("only on a live pin_reset or unfreeze link", async () => {
    const d = await deps();
    const { userId } = await setUp(d);
    const setup = await link(d, userId, "setup");
    await expect(start(d, setup.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
    const unfreeze = await link(d, userId, "unfreeze");
    await expect(start(d, unfreeze.token)).resolves.toBeDefined();
    expect(d.sender.sent.at(-1)?.purpose).toBe("unfreeze");
    const used = await addLink(d.store, {
      userId,
      purpose: "pin_reset",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      usedAt: new Date(NOW - 1000),
    });
    await expect(start(d, used.token)).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("3 sends per person per 15 minutes, across links (D-082 3.6)", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    expect(EMAIL_CODE_MAX_SENDS).toBe(3);
    for (let i = 0; i < 3; i += 1) await start(d, token);
    await expect(start(d, token)).rejects.toMatchObject({ code: "OTP_SEND_LIMIT" });
    const other = await link(d, userId);
    await expect(start(d, other.token)).rejects.toMatchObject({ code: "OTP_SEND_LIMIT" });
    d.clock.advance(15 * MIN);
    await expect(start(d, token)).resolves.toBeDefined();
  });

  it("a new code ends the link's earlier one", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    await start(d, token);
    const first = d.sender.sent[0]?.code ?? "";
    await start(d, token);
    const second = d.sender.sent[1]?.code ?? "";
    if (first !== second) {
      await expect(finish(d, token, first)).rejects.toMatchObject({ code: "OTP_INCORRECT" });
    }
    const out = await finish(d, token, second);
    expect(out.emailPass).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("a failed send answers the same and leaves the code live: the next finish is OTP_INCORRECT", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    d.sender.fail = true;
    await expect(start(d, token)).resolves.toBeDefined();
    // Never delivered, so nobody holds it; ending it would tell a later finish (OTP_EXPIRED) that
    // the send failed, an oracle on the address (review item 4).
    expect(d.emails.challenges[0]?.endedAt).toBeUndefined();
    await expect(finish(d, token, "123456")).rejects.toMatchObject({ code: "OTP_INCORRECT" });
    expect(d.logs.join("\n")).toContain("email_code_send_failed");
  });

  it("answers before the lookup and the send: the same time with or without an email", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    const opener: { open?: () => void } = {};
    d.sender.gate = new Promise<void>((resolve) => {
      opener.open = resolve;
    });
    const open = () => opener.open?.();
    const later: Promise<void>[] = [];
    const out = await createHandlers(d).startEmailCode({ token }, meta(), (work) =>
      later.push(work),
    );
    expect(out).toEqual({ expiresAt: new Date(NOW + EMAIL_CODE_MINUTES * MIN).toISOString() });
    expect(later).toHaveLength(1);
    expect(d.sender.sent).toEqual([]);
    open();
    await Promise.all(later);
    expect(d.sender.sent).toHaveLength(1);
  });

  it("the work after the answer never rejects: a failed lookup is logged, nothing sent", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    d.emails.countingEmail = () => Promise.reject(new Error("db down"));
    await expect(start(d, token)).resolves.toBeDefined();
    expect(d.sender.sent).toEqual([]);
    expect(d.logs.join("\n")).toContain("email_code_send_failed");
  });
});

describe("emailCodeSenderFrom: notification-service's private method through the sdk client", () => {
  const message = (): EmailCodeMessage => ({
    userId: uuidv7(),
    addressHash: "ab".repeat(32),
    addressKeyVersion: 1,
    purpose: "pin_reset",
    code: "123456",
    expiresAt: new Date(NOW).toISOString(),
    locale: "en",
    idempotencyKey: `email-code:${uuidv7()}`,
  });

  it("sends the message and the correlation id to sendSecurityCode", async () => {
    const fake = createFake(notificationMethods, {
      sendSecurityCode: () => ({ sent: true as const }),
    });
    const m = message();
    const correlationId = uuidv7();
    await emailCodeSenderFrom(fake.stub).send(m, correlationId);
    expect(fake.calls).toEqual([{ method: "sendSecurityCode", input: m, correlationId }]);
  });

  it("throws on a refusal, and never sends a message off the contract", async () => {
    const fake = createFake(notificationMethods, {
      sendSecurityCode: () => Promise.reject(fakeError("FORBIDDEN")),
    });
    const sender = emailCodeSenderFrom(fake.stub);
    await expect(sender.send(message(), uuidv7())).rejects.toMatchObject({ code: "FORBIDDEN" });
    const before = fake.calls.length;
    await expect(sender.send({ ...message(), code: "12345" }, uuidv7())).rejects.toMatchObject({
      name: "RpcError",
      code: "VALIDATION_FAILED",
    });
    for (const bad of [{ addressHash: "AB".repeat(32) }, { addressKeyVersion: 10 }]) {
      await expect(sender.send({ ...message(), ...bad }, uuidv7())).rejects.toMatchObject({
        name: "RpcError",
        code: "VALIDATION_FAILED",
      });
    }
    expect(fake.calls).toHaveLength(before);
  });
});

describe("finishEmailCode: a right code answers this browser a one-time pass", () => {
  it("a right code passes once: the pass is 32 random bytes, 5 minutes; the code is spent", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    await start(d, token);
    const code = d.sender.sent[0]?.code ?? "";
    const out = await finish(d, token, code);
    expect(out.emailPass).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(out.expiresAt).toBe(new Date(NOW + EMAIL_PASS_MINUTES * MIN).toISOString());
    expect(JSON.stringify(d.emails.challenges)).not.toContain(out.emailPass);
    await expect(finish(d, token, code)).rejects.toMatchObject({ code: "OTP_EXPIRED" });
  });

  it("a wrong code counts; the fifth ends the code", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    await start(d, token);
    const code = d.sender.sent[0]?.code ?? "";
    expect(EMAIL_CODE_TRIES).toBe(5);
    for (let i = 0; i < 5; i += 1) {
      await expect(finish(d, token, wrongOf(code))).rejects.toMatchObject({
        code: "OTP_INCORRECT",
      });
    }
    await expect(finish(d, token, code)).rejects.toMatchObject({ code: "OTP_EXPIRED" });
  });

  it("past its 10 minutes the code is expired", async () => {
    const d = await deps();
    const { token } = await setUp(d);
    await start(d, token);
    d.clock.advance(EMAIL_CODE_MINUTES * MIN);
    await expect(finish(d, token, d.sender.sent[0]?.code ?? "")).rejects.toMatchObject({
      code: "OTP_EXPIRED",
    });
  });

  it("bound to its link: the code does not pass on another link of the same person", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    await start(d, token);
    const other = await link(d, userId);
    await expect(finish(d, other.token, d.sender.sent[0]?.code ?? "")).rejects.toMatchObject({
      code: "OTP_EXPIRED",
    });
  });

  it("refused when a passkey now decides, or the email stopped counting: the same answer", async () => {
    const d = await deps();
    const { userId, email, token } = await setUp(d);
    await start(d, token);
    const code = d.sender.sent[0]?.code ?? "";
    enrol(d.passkeys, userId, await softwarePasskey());
    await expect(finish(d, token, code)).rejects.toMatchObject({ code: "OTP_INCORRECT" });
    const second = await setUp(d);
    await start(d, second.token);
    second.email.removedAt = new Date(NOW);
    await expect(finish(d, second.token, d.sender.sent[1]?.code ?? "")).rejects.toMatchObject({
      code: "OTP_INCORRECT",
    });
    expect(email.id).toBeDefined();
  });

  it("10 wrong codes within 24 hours, across challenges, lock it for 24 hours (D-094 item 2)", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    expect([EMAIL_CODE_LOCK_WRONG, EMAIL_CODE_LOCK_HOURS]).toEqual([10, 24]);
    let wrong = 0;
    while (wrong < 10) {
      await start(d, token);
      const code = d.sender.sent.at(-1)?.code ?? "";
      for (let i = 0; i < 4 && wrong < 10; i += 1, wrong += 1) {
        await expect(finish(d, token, wrongOf(code))).rejects.toMatchObject({
          code: "OTP_INCORRECT",
        });
      }
      d.clock.advance(16 * MIN);
    }
    // Locked: a new code is refused, and so is the right code of a live one.
    await expect(start(d, token)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    const other = await link(d, userId, "unfreeze");
    await expect(start(d, other.token)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    d.clock.advance(23 * HOUR);
    await expect(start(d, token)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    d.clock.advance(HOUR);
    await expect(start(d, token)).resolves.toBeDefined();
  });

  it("a live code is refused once the lock is reached, even the right one", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    await start(d, token);
    const live = d.sender.sent[0]?.code ?? "";
    // Ten wrong tries on other challenges within the last 24 hours.
    d.emails.failures.push(
      ...Array.from({ length: 10 }, (_, i) => ({ userId, at: new Date(NOW - i * HOUR) })),
    );
    await expect(finish(d, token, live)).rejects.toMatchObject({ code: "RATE_LIMITED" });
  });
});

describe("the lock under parallel tries (review item 3): checked again inside the write", () => {
  it("parallel wrong tries never count more than 10 before the lock answers", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    // Eight wrong tries already within 24 hours: two more lock it.
    d.emails.failures.push(
      ...Array.from({ length: 8 }, (_, i) => ({ userId, at: new Date(NOW - (i + 1) * HOUR) })),
    );
    await start(d, token);
    const code = d.sender.sent.at(-1)?.code ?? "";
    const answers = await Promise.allSettled(
      Array.from({ length: 5 }, () => finish(d, token, wrongOf(code))),
    );
    const codes = answers.map((a) =>
      a.status === "rejected" ? (a.reason as { code: string }).code : "ok",
    );
    expect(d.emails.failures.filter((f) => f.userId === userId)).toHaveLength(
      EMAIL_CODE_LOCK_WRONG,
    );
    expect(codes.filter((c) => c === "OTP_INCORRECT")).toHaveLength(2);
    expect(codes.filter((c) => c === "RATE_LIMITED")).toHaveLength(3);
  });

  it("a right code that races the tenth wrong one is refused once the lock is reached", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d);
    d.emails.failures.push(
      ...Array.from({ length: 9 }, (_, i) => ({ userId, at: new Date(NOW - (i + 1) * HOUR) })),
    );
    await start(d, token);
    const code = d.sender.sent.at(-1)?.code ?? "";
    const [wrong, right] = await Promise.allSettled([
      finish(d, token, wrongOf(code)),
      finish(d, token, code),
    ]);
    expect(wrong).toMatchObject({ status: "rejected", reason: { code: "OTP_INCORRECT" } });
    expect(right).toMatchObject({ status: "rejected", reason: { code: "RATE_LIMITED" } });
    expect(d.emails.challenges.some((c) => c.passHash !== undefined)).toBe(false);
  });
});

describe("setPin on a pin_reset link with the emailed code: the texted code too (D-081 C3)", () => {
  async function passed(d: TestDeps & { sender: FakeSender }, otp: boolean) {
    const s = await setUp(d, { otp });
    await start(d, s.token);
    const { emailPass } = await finish(d, s.token, d.sender.sent.at(-1)?.code ?? "");
    return { ...s, emailPass };
  }
  const setPin = (d: TestDeps, token: string, extra: Record<string, unknown>) =>
    createHandlers(d).setPin({ token, pin: NEW_PIN, pinConfirm: NEW_PIN, ...extra }, meta());

  it("sets the PIN with this browser's email pass and the texted code; the pass is used once", async () => {
    const d = await deps();
    const { userId, token, emailPass } = await passed(d, true);
    await expect(setPin(d, token, { emailPass })).resolves.toEqual({ ok: true });
    expect(d.pinStore.pins.get(userId)?.resetAt).toBeDefined();
    expect(d.emails.challenges.find((c) => c.passUsedAt !== undefined)).toBeDefined();
  });

  it("refused before any hash: no pass, no texted code, a made-up pass, another link's pass", async () => {
    const d = await deps();
    const { userId, token, emailPass } = await passed(d, false);
    await expect(setPin(d, token, { emailPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const withOtp = await passed(d, true);
    await expect(setPin(d, withOtp.token, {})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(setPin(d, withOtp.token, { emailPass: "A".repeat(43) })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    const other = await link(d, userId, "pin_reset", true);
    await expect(setPin(d, other.token, { emailPass })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(d.hasher.hashes + d.hasher.verifies).toBe(0);
  });

  it("an email pass never stands in for a passkey: refused once a passkey decides", async () => {
    const d = await deps();
    const { userId, token, emailPass } = await passed(d, true);
    enrol(d.passkeys, userId, await softwarePasskey());
    await expect(setPin(d, token, { emailPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refused when the email stopped counting after the pass", async () => {
    const d = await deps();
    const { email, token, emailPass } = await passed(d, true);
    email.removedAt = new Date(NOW);
    await expect(setPin(d, token, { emailPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a typo costs no new code: the pass survives a PIN refusal", async () => {
    const d = await deps();
    const { token, emailPass } = await passed(d, true);
    await expect(
      createHandlers(d).setPin({ token, pin: NEW_PIN, pinConfirm: "730542", emailPass }, meta()),
    ).rejects.toMatchObject({ code: "PIN_MISMATCH" });
    await expect(setPin(d, token, { emailPass })).resolves.toEqual({ ok: true });
  });
});

describe("unfreeze with the emailed code (D-081 C5, D-094): the texted code, the email pass, the PIN", () => {
  async function frozen(d: TestDeps & { sender: FakeSender }, otp: boolean) {
    const userId = uuidv7();
    d.pinStore.pins.set(userId, pinRow(userId, PIN));
    const notMe = await addLink(d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    confirmedEmail(d.emails, userId);
    const { token } = await link(d, userId, "unfreeze", otp);
    return { userId, token };
  }
  const unfreeze = (d: TestDeps, token: string, extra: Record<string, unknown> = {}) =>
    createHandlers(d).unfreeze({ token, pin: PIN, ...extra }, meta());

  it("unfreezes with the texted code, this browser's email pass and the PIN", async () => {
    const d = await deps();
    const { token } = await frozen(d, true);
    await start(d, token);
    const { emailPass } = await finish(d, token, d.sender.sent.at(-1)?.code ?? "");
    await expect(unfreeze(d, token, { emailPass })).resolves.toEqual({ ok: true });
  });

  it("the texted code alone is a downgrade: FORBIDDEN before any hash", async () => {
    const d = await deps();
    const { token } = await frozen(d, true);
    await expect(unfreeze(d, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(unfreeze(d, token, { emailPass: "A".repeat(43) })).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(d.hasher.verifies).toBe(0);
  });

  it("the email pass without the texted code: OTP_REQUIRED", async () => {
    const d = await deps();
    const { token } = await frozen(d, false);
    await start(d, token);
    const { emailPass } = await finish(d, token, d.sender.sent.at(-1)?.code ?? "");
    await expect(unfreeze(d, token, { emailPass })).rejects.toMatchObject({
      code: "OTP_REQUIRED",
    });
  });

  it("each PIN try needs a new code: the pass is used before the PIN is checked", async () => {
    const d = await deps();
    const { token } = await frozen(d, true);
    await start(d, token);
    const { emailPass } = await finish(d, token, d.sender.sent.at(-1)?.code ?? "");
    await expect(
      createHandlers(d).unfreeze({ token, pin: "000111", emailPass }, meta()),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    await expect(unfreeze(d, token, { emailPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("a freeze ends the emailed-code work in its own transaction", () => {
  it("live codes and unused passes are voided, and a waiting email factor is cancelled", async () => {
    const d = await deps();
    const { userId, token } = await setUp(d, { otp: true });
    await start(d, token);
    const { emailPass } = await finish(d, token, d.sender.sent.at(-1)?.code ?? "");
    const unfreeze = await link(d, userId, "unfreeze");
    await start(d, unfreeze.token);
    const waiting = confirmedEmail(d.emails, uuidv7());
    waiting.userId = userId;
    waiting.countsFrom = new Date(NOW + 72 * HOUR);
    const notMe = await addLink(d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    await createHandlers(d).freeze({ linkToken: notMe.token }, meta());
    expect(d.emails.challenges.every((c) => c.voidedAt !== undefined)).toBe(true);
    expect(waiting.cancelledBy).toBe("freeze");
    // The pass is dead even where its link outlives the freeze.
    expect(
      await d.emails.passValid({
        linkId: d.emails.challenges[0]?.linkId ?? "",
        userId,
        passHash: d.emails.challenges[0]?.passHash ?? "",
      }),
    ).toBe(false);
    expect(emailPass).toBeDefined();
  });
});
