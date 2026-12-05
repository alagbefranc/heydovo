import { notificationMethods, userServiceMethods } from "@heydovo/contracts";
import { createFake } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { emailHasherFromConfig } from "../src/email-hash";
import { emailCodeSenderFrom, emailConfirmSenderFrom } from "../src/notification-service";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import {
  anyFactorCounts,
  issueRegistrationTicket,
  passkeyLinkSource,
  withPasskeyFactor,
} from "../src/passkeys";
import { noResetChecks } from "../src/pins";
import { pinStateFromTable } from "../src/sources";
import { lifetimeMinutes } from "../src/secure-links";
import { emailAddressesFrom } from "../src/user-service";
import { confirmedEmail } from "./email-helpers";
import { addLink, LINK_BASE_URL, meta, NOW, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { enrol, keyFor, ORIGIN, RP_ID, softwarePasskey } from "./passkey-helpers";
import type { StoredPasskey } from "./passkey-helpers";
import { pinRow } from "./pin-helpers";

/**
 * Changing and removing a factor (slice 6 part 3c; D-079, D-081 A3, C9, D-082 3.7, D-094 items 5
 * and 6, D-096 items 3, 4, 6 and 7): the factor page with a factor that counts needs that factor's
 * pass from a check on the page's own link (never a downgrade), what it adds waits 72 hours, and
 * `security.factor_changed` goes out for the undo text and the email to the confirmed address.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const PIN = "582913";
const KEYS = { EMAIL_HASH_KEY_V1: "test-email-hash-key-one-not-real-000000" };
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

async function harness() {
  const d = await testDeps({
    profile: { locale: "en", firstName: undefined, phoneE164: "+14165550123" },
  });
  d.pinStates = pinStateFromTable(d.pinStore);
  // Wired as src/index.ts wires it.
  d.resetChecks = {
    factorPassed: (...args) =>
      withPasskeyFactor(noResetChecks, d.passkeys, d.webauthn, d.emails).factorPassed(...args),
    useFactor: (...args) =>
      withPasskeyFactor(noResetChecks, d.passkeys, d.webauthn, d.emails).useFactor(...args),
    simChange: () => Promise.resolve("unavailable"),
  };
  d.emailHasher = emailHasherFromConfig(KEYS);
  const removed: { userId: string; emailId?: string }[] = [];
  /** How many of the next `removeEmailAddress` calls fail (user-service down). */
  const failing = { next: 0 };
  d.emailAddresses = emailAddressesFake(removed, failing);
  const codes: { code: string; purpose: string; addressHash: string }[] = [];
  const confirms: string[] = [];
  const notify = createFake(notificationMethods, {
    sendSecurityCode: (input) => {
      codes.push({ code: input.code, purpose: input.purpose, addressHash: input.addressHash });
      return { sent: true as const };
    },
    sendEmailConfirm: (input) => {
      confirms.push(input.confirmUrl);
      return { sent: true as const };
    },
  });
  d.emailSender = emailCodeSenderFrom(notify.stub);
  d.emailConfirmSender = emailConfirmSenderFrom(notify.stub);
  d.passkeyLinks = passkeyLinkSource(d);
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN));
  return { d, userId, codes, confirms, removed, failing };
}
type Harness = Awaited<ReturnType<typeof harness>>;

function emailAddressesFake(
  removed: { userId: string; emailId?: string }[],
  failing: { next: number },
) {
  return emailAddressesFrom(
    createFake(userServiceMethods, {
      saveEmailAddress: () => ({ saved: true as const }),
      confirmEmailAddress: () => ({ confirmed: true as const }),
      removeEmailAddress: ({ userId, emailId }) => {
        if (failing.next > 0) {
          failing.next -= 1;
          throw new Error("user-service down");
        }
        removed.push(emailId === undefined ? { userId } : { userId, emailId });
        return { removed: true as const };
      },
    }).stub,
  );
}

/** A `factor` link whose texted code was verified on the page. */
const factorLink = (d: TestDeps, userId: string) =>
  addLink(d.store, {
    userId,
    purpose: "factor",
    ...noRef,
    expiresAt: new Date(d.now() + 15 * MIN),
    otpVerifiedAt: new Date(d.now() - 1000),
  });

/** The emailed code on the factor page: started, read from the mailbox, its pass answered. */
async function emailPassOn(h: Harness, token: string): Promise<string> {
  const later: Promise<void>[] = [];
  await createHandlers(h.d).startEmailCode({ token }, meta(), (w) => later.push(w));
  await Promise.all(later);
  const sent = h.codes.at(-1);
  if (sent === undefined) throw new Error("no code emailed");
  const out = (await createHandlers(h.d).finishEmailCode({ token, code: sent.code }, meta())) as {
    emailPass: string;
  };
  return out.emailPass;
}

/** The passkey check on the factor page with the person's enrolled passkey. */
async function passkeyPassOn(h: Harness, token: string, row: StoredPasskey): Promise<string> {
  const started = (await createHandlers(h.d).startPasskeyCheck({ token }, meta())) as {
    options: { challenge: string };
  };
  const key = keyFor(row);
  if (key === undefined) throw new Error("no key");
  const response = await key.assert({
    challenge: started.options.challenge,
    origin: ORIGIN,
    rpId: RP_ID,
  });
  const out = (await createHandlers(h.d).finishPasskeyCheck({ token, response }, meta())) as {
    passkeyPass: string;
  };
  return out.passkeyPass;
}

const events = (d: TestDeps, type: string) =>
  [...d.passkeys.outbox, ...d.pinStore.outbox].filter((e) => e.type === type).map((e) => e.data);

describe("startFactorAdd with a factor that counts: that factor approves the change (D-079)", () => {
  it("a counting email: the emailed code on this link, then the PIN; the new passkey waits 72 hours", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    expect(h.codes.at(-1)?.purpose).toBe("factor");
    const { registrationTicket } = (await createHandlers(h.d).startFactorAdd(
      { token, pin: PIN, emailPass },
      meta(),
    )) as { registrationTicket: string };
    const started = (await createHandlers(h.d).startPasskeyRegistration(
      { token: registrationTicket },
      meta(),
    )) as { options: { challenge: string } };
    const key = await softwarePasskey();
    const response = await key.register({
      challenge: started.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await createHandlers(h.d).finishPasskeyRegistration(
      { token: registrationTicket, response },
      meta(),
    );
    expect(events(h.d, "security.factor_changed")).toEqual([
      {
        userId: h.userId,
        factor: "passkey",
        change: "added",
        addressHash: "cd".repeat(32),
        addressKeyVersion: 1,
      },
    ]);
    expect(events(h.d, "security.factor_added")).toEqual([]);
    expect(await h.d.passkeys.countingPasskeys(h.userId, RP_ID)).toEqual([]);
    h.d.clock.advance(72 * HOUR);
    expect(await h.d.passkeys.countingPasskeys(h.userId, RP_ID)).toHaveLength(1);
  });

  it("FORBIDDEN before any hash without the pass, with a made-up one, or another link's", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const start = (extra: Record<string, unknown>) =>
      createHandlers(h.d).startFactorAdd({ token, pin: PIN, ...extra }, meta());
    await expect(start({})).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(start({ emailPass: "A".repeat(43) })).rejects.toMatchObject({ code: "FORBIDDEN" });
    const other = await factorLink(h.d, h.userId);
    const otherPass = await emailPassOn(h, other.token);
    await expect(start({ emailPass: otherPass })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.d.hasher.verifies).toBe(0);
  });

  it("a counting passkey decides: an email pass is no stand-in (no downgrade), its own pass is", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const row = enrol(h.d.passkeys, h.userId, await softwarePasskey());
    const { token } = await factorLink(h.d, h.userId);
    // No code is emailed while a passkey decides, so no email pass can be had at all.
    await expect(emailPassOn(h, token)).rejects.toThrow();
    const passkeyPass = await passkeyPassOn(h, token, row);
    await expect(
      createHandlers(h.d).startFactorAdd({ token, pin: PIN, passkeyPass }, meta()),
    ).resolves.toHaveProperty("registrationTicket");
  });

  it("the pass is used before the PIN: a wrong PIN counts and needs a new check", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    await expect(
      createHandlers(h.d).startFactorAdd({ token, pin: "111222", emailPass }, meta()),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    expect(h.d.pinStore.pins.get(h.userId)?.failedAttempts).toBe(1);
    await expect(
      createHandlers(h.d).startFactorAdd({ token, pin: PIN, emailPass }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

/** The factor page with the email's pass and the PIN: the ticket that adds the replacement. */
async function changeTicket(h: Harness): Promise<string> {
  const { token } = await factorLink(h.d, h.userId);
  const emailPass = await emailPassOn(h, token);
  const { registrationTicket } = (await createHandlers(h.d).startFactorAdd(
    { token, pin: PIN, emailPass },
    meta(),
  )) as { registrationTicket: string };
  return registrationTicket;
}

/** Nothing is deferred: the call refuses before any work. */
const noDefer = (work: Promise<void>) => void work;

describe("the factor page without notification-service (D-146 covers the setup page only)", () => {
  it("an email from the factor page is UNAVAILABLE: nothing saved, no event, the ticket unused", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const ticket = await changeTicket(h);
    h.d.emailConfirmSender = undefined;
    const before = h.d.emails.emails.length;
    await expect(
      createHandlers(h.d).addEmail({ token: ticket, email: "new@example.com" }, meta(), noDefer),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h.d.emails.emails).toHaveLength(before);
    expect(events(h.d, "security.factor_changed")).toEqual([]);
    expect(events(h.d, "security.factor_added")).toEqual([]);
  });
});

describe("changing a factor never leaves a gap (D-096 item 7, D-099 items 1 and 2)", () => {
  it("an email-only account: the old email counts, and gets the codes, until the new one counts", async () => {
    const h = await harness();
    const old = confirmedEmail(h.d.emails, h.userId);
    const later: Promise<void>[] = [];
    await createHandlers(h.d).addEmail(
      { token: await changeTicket(h), email: "new@example.com" },
      meta(),
      (w) => later.push(w),
    );
    await Promise.all(later);
    // The alert goes to the old address, named by its keyed hash (D-099 item 1).
    expect(events(h.d, "security.factor_changed")).toEqual([
      {
        userId: h.userId,
        factor: "email",
        change: "added",
        addressHash: old.addressHash,
        addressKeyVersion: 1,
      },
    ]);
    const url = h.confirms.at(-1) ?? "";
    await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
    for (const hours of [0, 71]) {
      h.d.clock.advance(hours * HOUR);
      expect((await h.d.emails.countingEmail(h.userId))?.id).toBe(old.id);
      expect(await anyFactorCounts(h.d, h.userId)).toBe(true);
      // The factor page still needs the old email's pass, and its code goes to the old address.
      const { token } = await factorLink(h.d, h.userId);
      await expect(
        createHandlers(h.d).removeFactor(
          { token, pin: PIN, factor: "email" },
          meta(),
          () => undefined,
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await emailPassOn(h, token);
      expect(h.codes.at(-1)?.addressHash).toBe(old.addressHash);
    }
    h.d.clock.advance(1 * HOUR);
    const now = await h.d.emails.countingEmail(h.userId);
    expect(now?.id).not.toBe(old.id);
    expect(now).toBeDefined();
    // The next emailed code drops the superseded address: here, then in user-service (D-100 item 2).
    expect(h.removed).toEqual([]);
    const { token } = await factorLink(h.d, h.userId);
    await emailPassOn(h, token);
    expect(h.codes.at(-1)?.addressHash).toBe(now?.addressHash);
    expect(old.removedAt).toBeDefined();
    expect(h.removed).toEqual([{ userId: h.userId, emailId: old.id }]);
  });

  it("a failed drop keeps the superseded email, and the next emailed code retries it (D-100 item 2)", async () => {
    const h = await harness();
    const old = confirmedEmail(h.d.emails, h.userId);
    const sent: Promise<void>[] = [];
    await createHandlers(h.d).addEmail(
      { token: await changeTicket(h), email: "new@example.com" },
      meta(),
      (w) => sent.push(w),
    );
    await Promise.all(sent);
    const url = h.confirms.at(-1) ?? "";
    await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
    h.d.clock.advance(73 * HOUR);
    h.failing.next = 99; // user-service down, the client's own retries included
    await emailPassOn(h, (await factorLink(h.d, h.userId)).token);
    expect(old.removedAt).toBeUndefined();
    h.failing.next = 0;
    await emailPassOn(h, (await factorLink(h.d, h.userId)).token);
    expect(old.removedAt).toBeDefined();
    expect(h.removed).toEqual([{ userId: h.userId, emailId: old.id }]);
  });

  it("a failed drop after a freeze keeps the cancelled replacement until the next code retries it", async () => {
    const h = await harness();
    const old = confirmedEmail(h.d.emails, h.userId);
    const sent: Promise<void>[] = [];
    await createHandlers(h.d).addEmail(
      { token: await changeTicket(h), email: "new@example.com" },
      meta(),
      (w) => sent.push(w),
    );
    await Promise.all(sent);
    const url = h.confirms.at(-1) ?? "";
    await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
    const replacement = h.d.emails.emails.find((e) => e.id !== old.id);
    const undo = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_undo",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    h.failing.next = 99;
    const later: Promise<void>[] = [];
    await createHandlers(h.d).freeze({ linkToken: undo.token }, meta(), (w) => later.push(w));
    await Promise.all(later);
    expect(replacement?.removedAt).toBeUndefined();
    h.failing.next = 0;
    await emailPassOn(h, (await factorLink(h.d, h.userId)).token);
    expect(replacement?.removedAt).toBeDefined();
    expect(h.removed).toEqual([{ userId: h.userId, emailId: replacement?.id }]);
  });

  for (const purpose of ["factor_undo", "factor_cancel"] as const) {
    it(`a ${purpose} freeze cancels a confirmed replacement: user-service drops it, the old one stays (D-100 item 2)`, async () => {
      const h = await harness();
      const old = confirmedEmail(h.d.emails, h.userId);
      const sent: Promise<void>[] = [];
      await createHandlers(h.d).addEmail(
        { token: await changeTicket(h), email: "new@example.com" },
        meta(),
        (w) => sent.push(w),
      );
      await Promise.all(sent);
      const url = h.confirms.at(-1) ?? "";
      await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
      const replacement = h.d.emails.emails.find((e) => e.id !== old.id);
      const link = await addLink(h.d.store, {
        userId: h.userId,
        purpose,
        ...noRef,
        expiresAt: new Date(NOW + 72 * HOUR),
      });
      const later: Promise<void>[] = [];
      await createHandlers(h.d).freeze({ linkToken: link.token }, meta(), (w) => later.push(w));
      await Promise.all(later);
      expect(replacement?.cancelledAt).toBeDefined();
      expect(h.removed).toEqual([{ userId: h.userId, emailId: replacement?.id }]);
      h.d.clock.advance(80 * HOUR);
      expect((await h.d.emails.countingEmail(h.userId))?.id).toBe(old.id);
    });
  }

  it("cancelFactor cancels a confirmed replacement the same way", async () => {
    const h = await harness();
    const old = confirmedEmail(h.d.emails, h.userId);
    const sent: Promise<void>[] = [];
    await createHandlers(h.d).addEmail(
      { token: await changeTicket(h), email: "new@example.com" },
      meta(),
      (w) => sent.push(w),
    );
    await Promise.all(sent);
    const url = h.confirms.at(-1) ?? "";
    await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
    const replacement = h.d.emails.emails.find((e) => e.id !== old.id);
    const link = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    const later: Promise<void>[] = [];
    await createHandlers(h.d).cancelFactor({ token: link.token }, meta(), (w) => later.push(w));
    await Promise.all(later);
    expect(h.removed).toEqual([{ userId: h.userId, emailId: replacement?.id }]);
  });

  it("unfreezing while the old email counts still needs its pass", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    await createHandlers(h.d).addEmail(
      { token: await changeTicket(h), email: "new@example.com" },
      meta(),
      () => undefined,
    );
    const unfreeze = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "unfreeze",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    await expect(
      createHandlers(h.d).unfreeze({ token: unfreeze.token, pin: PIN }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("a replaced passkey counts until the new one does; removing passkeys spares the waiting one", async () => {
    const h = await harness();
    const old = enrol(h.d.passkeys, h.userId, await softwarePasskey());
    const { token } = await factorLink(h.d, h.userId);
    const passkeyPass = await passkeyPassOn(h, token, old);
    const { registrationTicket } = (await createHandlers(h.d).startFactorAdd(
      { token, pin: PIN, passkeyPass },
      meta(),
    )) as { registrationTicket: string };
    const started = (await createHandlers(h.d).startPasskeyRegistration(
      { token: registrationTicket },
      meta(),
    )) as { options: { challenge: string } };
    const response = await (
      await softwarePasskey()
    ).register({
      challenge: started.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await createHandlers(h.d).finishPasskeyRegistration(
      { token: registrationTicket, response },
      meta(),
    );
    const ids = async () => (await h.d.passkeys.countingPasskeys(h.userId, RP_ID)).map((p) => p.id);
    expect(await ids()).toEqual([old.id]);
    h.d.clock.advance(72 * HOUR);
    const fresh = h.d.passkeys.passkeys.find((p) => p.id !== old.id);
    expect(await ids()).toEqual([fresh?.id]);

    // A second account, mid-change: removing passkeys revokes only the one that counts.
    const m = await harness();
    confirmedEmail(m.d.emails, m.userId);
    const counting = enrol(m.d.passkeys, m.userId, await softwarePasskey());
    const waiting = enrol(m.d.passkeys, m.userId, await softwarePasskey(), {
      countsFrom: undefined,
      waitsFrom: new Date(NOW),
    });
    const link = await factorLink(m.d, m.userId);
    const pass = await passkeyPassOn(m, link.token, counting);
    await createHandlers(m.d).removeFactor(
      { token: link.token, pin: PIN, factor: "passkey", passkeyPass: pass },
      meta(),
      () => undefined,
    );
    expect(counting.revokedAt).toBeDefined();
    expect(waiting.revokedAt).toBeUndefined();
  });

  it("D-082 3.8: a passkey added with the emailed code approves nothing for 72 hours", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const ticket = await changeTicket(h);
    const started = (await createHandlers(h.d).startPasskeyRegistration(
      { token: ticket },
      meta(),
    )) as { options: { challenge: string } };
    const key = await softwarePasskey();
    const response = await key.register({
      challenge: started.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await createHandlers(h.d).finishPasskeyRegistration({ token: ticket, response }, meta());
    const row = h.d.passkeys.passkeys[0];
    if (row === undefined) throw new Error("no passkey");
    const { token } = await factorLink(h.d, h.userId);
    const check = (await createHandlers(h.d).startPasskeyCheck({ token }, meta())) as {
      options: { challenge: string };
    };
    const assertion = await key.assert({
      challenge: check.options.challenge,
      origin: ORIGIN,
      rpId: RP_ID,
    });
    await expect(
      createHandlers(h.d).finishPasskeyCheck({ token, response: assertion }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    // The email still decides.
    await expect(emailPassOn(h, token)).resolves.toBeDefined();
  });

  it("a cancelled replacement still blocks a new email until user-service has dropped it (D-104 item 7)", async () => {
    const h = await harness();
    const old = confirmedEmail(h.d.emails, h.userId);
    const add = async (email: string) => {
      const later: Promise<void>[] = [];
      await createHandlers(h.d).addEmail({ token: await changeTicket(h), email }, meta(), (w) =>
        later.push(w),
      );
      await Promise.all(later);
    };
    await add("b@example.com");
    const url = h.confirms.at(-1) ?? "";
    await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
    const link = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(h.d.now() + 72 * HOUR),
    });
    // user-service is down: the cancel's drop fails, and so does its retry at C's emailed code.
    h.failing.next = 100;
    const later: Promise<void>[] = [];
    await createHandlers(h.d).cancelFactor({ token: link.token }, meta(), (w) => later.push(w));
    await Promise.all(later);
    await expect(add("c@example.com")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.removed).toEqual([]);
    // user-service is back: the next emailed code's retry drops B, and C is allowed.
    h.failing.next = 0;
    await expect(add("c@example.com")).resolves.toBeUndefined();
    const b = h.d.emails.emails.find((e) => e.id !== old.id && e.confirmedAt !== undefined);
    expect(h.removed).toEqual([{ userId: h.userId, emailId: b?.id }]);
  });

  it("one email change at a time: a third while a replacement waits its 72 hours is FORBIDDEN (D-104 item 7)", async () => {
    for (const ending of ["cancelled", "counts"] as const) {
      for (const confirmB of [true, false]) {
        if (ending === "counts" && !confirmB) continue;
        const h = await harness();
        confirmedEmail(h.d.emails, h.userId);
        const add = async (email: string) => {
          const later: Promise<void>[] = [];
          await createHandlers(h.d).addEmail({ token: await changeTicket(h), email }, meta(), (w) =>
            later.push(w),
          );
          await Promise.all(later);
        };
        await add("b@example.com");
        if (confirmB) {
          const url = h.confirms.at(-1) ?? "";
          await createHandlers(h.d).confirmEmail(
            { token: url.slice(LINK_BASE_URL.length) },
            meta(),
          );
        }
        const before = h.d.emails.emails.length;
        await expect(add("c@example.com")).rejects.toMatchObject({ code: "FORBIDDEN" });
        expect(h.d.emails.emails).toHaveLength(before);
        if (ending === "cancelled") {
          const link = await addLink(h.d.store, {
            userId: h.userId,
            purpose: "factor_cancel",
            ...noRef,
            expiresAt: new Date(h.d.now() + 72 * HOUR),
          });
          const later: Promise<void>[] = [];
          await createHandlers(h.d).cancelFactor({ token: link.token }, meta(), (w) =>
            later.push(w),
          );
          await Promise.all(later);
        } else {
          h.d.clock.advance(72 * HOUR);
        }
        await expect(add("c@example.com")).resolves.toBeUndefined();
      }
    }
  });

  it("a setup ticket still cannot replace a confirmed email (FORBIDDEN)", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const setup = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    const ticket = await issueRegistrationTicket(h.d, h.userId, setup.link.id);
    await expect(
      createHandlers(h.d).addEmail(
        { token: ticket?.registrationTicket ?? "", email: "new@example.com" },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });
});

describe("removeFactor: the counting factor's pass and the PIN (D-079)", () => {
  it("removes the email with its own pass, uses the link, and the undo text's event goes out", async () => {
    const h = await harness();
    const email = confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    const later: Promise<void>[] = [];
    await expect(
      createHandlers(h.d).removeFactor(
        { token, pin: PIN, factor: "email", emailPass },
        meta(),
        (w) => later.push(w),
      ),
    ).resolves.toEqual({ ok: true });
    await Promise.all(later);
    expect(await h.d.emails.countingEmail(h.userId)).toBeUndefined();
    expect(events(h.d, "security.factor_changed")).toEqual([
      {
        userId: h.userId,
        factor: "email",
        change: "removed",
        addressHash: email.addressHash,
        addressKeyVersion: 1,
      },
    ]);
    // user-service erases the address after the answer (D-099 item 5).
    expect(h.removed).toEqual([{ userId: h.userId }]);
    await expect(
      createHandlers(h.d).removeFactor(
        { token, pin: PIN, factor: "email", emailPass },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("removes every passkey with a passkey's pass; the email stays", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const row = enrol(h.d.passkeys, h.userId, await softwarePasskey());
    const { token } = await factorLink(h.d, h.userId);
    const passkeyPass = await passkeyPassOn(h, token, row);
    await createHandlers(h.d).removeFactor(
      { token, pin: PIN, factor: "passkey", passkeyPass },
      meta(),
      () => undefined,
    );
    expect(row.revokedAt).toBeDefined();
    expect(await h.d.emails.countingEmail(h.userId)).toBeDefined();
  });

  it("FORBIDDEN before any hash: no pass, or nothing counts (a waiting factor has its cancel link)", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    await expect(
      createHandlers(h.d).removeFactor(
        { token, pin: PIN, factor: "email" },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const none = await harness();
    const other = await factorLink(none.d, none.userId);
    await expect(
      createHandlers(none.d).removeFactor(
        { token: other.token, pin: PIN, factor: "email" },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.d.hasher.verifies + none.d.hasher.verifies).toBe(0);
  });

  it("a removal also ends a replacement still waiting: its confirm link voided, its factor cancelled", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    await createHandlers(h.d).addEmail(
      { token: await changeTicket(h), email: "new@example.com" },
      meta(),
      () => undefined,
    );
    const pending = h.d.emails.emails.find((e) => e.confirmedAt === undefined);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    await createHandlers(h.d).removeFactor(
      { token, pin: PIN, factor: "email", emailPass },
      meta(),
      () => undefined,
    );
    expect(pending?.removedAt).toBeDefined();
    expect(pending?.cancelledAt).toBeDefined();
    // Not a cancel toward D-081 C16's 3 pages per 7 days (D-100).
    expect(pending?.cancelledBy).toBe("replaced");
    const link = h.d.store.links.find((l) => l.id === pending?.confirmLinkId);
    expect(link?.usedAt).toBeDefined();
  });

  it("nothing of that kind to remove: FORBIDDEN, no event, the link still usable", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    await expect(
      createHandlers(h.d).removeFactor(
        { token, pin: PIN, factor: "passkey", emailPass },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(events(h.d, "security.factor_changed")).toEqual([]);
    expect(h.d.store.links.find((l) => l.purpose === "factor")?.usedAt).toBeUndefined();
  });

  it("a wrong PIN counts toward the lock and removes nothing", async () => {
    const h = await harness();
    confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    await expect(
      createHandlers(h.d).removeFactor(
        { token, pin: "111222", factor: "email", emailPass },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    expect(h.d.pinStore.pins.get(h.userId)?.failedAttempts).toBe(1);
    expect(await h.d.emails.countingEmail(h.userId)).toBeDefined();
    expect(events(h.d, "security.factor_changed")).toEqual([]);
  });
});

describe("the factor-undo link (D-082 3.7, D-094 item 6, D-096 item 6)", () => {
  const undoLink = (d: TestDeps, userId: string) =>
    addLink(d.store, {
      userId,
      purpose: "factor_undo",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });

  it("lives 72 hours", () => {
    expect(lifetimeMinutes("factor_undo", {} as never)).toBe(72 * 60);
  });

  it("freezes the account with its own cause, which the customer's unfreeze cannot lift", async () => {
    const h = await harness();
    const { token } = await undoLink(h.d, h.userId);
    await expect(createHandlers(h.d).freeze({ linkToken: token }, meta())).resolves.toEqual({
      frozen: "account",
    });
    const freezes = await h.d.pinStore.transaction((tx) => tx.activeFreezes(h.userId));
    expect(freezes.map((f) => f.cause)).toEqual(["factor_undo"]);
    const unfreeze = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "unfreeze",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
      otpVerifiedAt: new Date(NOW - 1000),
    });
    await expect(
      createHandlers(h.d).unfreeze({ token: unfreeze.token, pin: PIN }, meta()),
    ).rejects.toMatchObject({ code: "BLOCK_NOT_LIFTABLE" });
  });

  it("never reverts by itself: a removed factor stays removed", async () => {
    const h = await harness();
    const email = confirmedEmail(h.d.emails, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    const emailPass = await emailPassOn(h, token);
    await createHandlers(h.d).removeFactor(
      { token, pin: PIN, factor: "email", emailPass },
      meta(),
      () => undefined,
    );
    const undo = await undoLink(h.d, h.userId);
    await createHandlers(h.d).freeze({ linkToken: undo.token }, meta());
    expect(email.removedAt).toBeDefined();
  });
});
