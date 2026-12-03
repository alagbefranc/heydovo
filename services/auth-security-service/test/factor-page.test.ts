import { notificationMethods, userServiceMethods } from "@heydovo/contracts";
import { createFake } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import {
  EMAIL_CANCELLED_REMOVE_SQL,
  EMAIL_COUNTS_NOW_SQL,
  EMAIL_FACTOR_STATE_INSERT_SQL,
  FACTOR_CANCEL_PENDING_SQL,
  FACTOR_INSERT_SQL,
  FACTOR_PAGES_LIMITED_SQL,
  PASSKEY_TICKET_FIND_SQL,
  PASSKEYS_COUNTING_SQL,
} from "../src/db";
import { emailHasherFromConfig } from "../src/email-hash";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { emailConfirmSenderFrom } from "../src/notification-service";
import { issueRegistrationTicket, passkeyLinkSource } from "../src/passkeys";
import type { ResetCheckSource } from "../src/pins";
import { emailAddressesFrom } from "../src/user-service";
import { confirmedEmail } from "./email-helpers";
import { addLink, LINK_BASE_URL, meta, NOW, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { enrol, ORIGIN, RP_ID, softwarePasskey } from "./passkey-helpers";
import { pinRow } from "./pin-helpers";
import pgtap17 from "../../../infra/db/tests/17_authsec_factor_later.sql?raw";

/**
 * A first factor added later (slice 6 part 3b-2; D-079, D-081 C16, C19, D-094 item 5, D-096 items
 * 3 to 5): the `factor` link, its code and the PIN; the factor waits 72 hours and the person is
 * texted the cancel link (`security.factor_added`). The pause during blocks is SQL's
 * (`FACTOR_COUNTS`, pgTAP 17).
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const PIN = "582913";
const KEYS = { EMAIL_HASH_KEY_V1: "test-email-hash-key-one-not-real-000000" };
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

async function harness(resetChecks?: ResetCheckSource) {
  const d = await testDeps({
    profile: { locale: "en", firstName: undefined, phoneE164: "+14165550123" },
    ...(resetChecks === undefined ? {} : { resetChecks }),
  });
  d.emailHasher = emailHasherFromConfig(KEYS);
  d.emailAddresses = emailAddressesFrom(
    createFake(userServiceMethods, {
      saveEmailAddress: () => ({ saved: true as const }),
      confirmEmailAddress: () => ({ confirmed: true as const }),
      removeEmailAddress: () => ({ removed: true as const }),
    }).stub,
  );
  const notify = createFake(notificationMethods, {
    sendEmailConfirm: () => ({ sent: true as const }),
  });
  d.emailConfirmSender = emailConfirmSenderFrom(notify.stub);
  d.passkeyLinks = passkeyLinkSource(d);
  const userId = uuidv7();
  d.pinStore.pins.set(userId, pinRow(userId, PIN));
  return {
    d,
    userId,
    notify: notify as unknown as { calls: { input: Record<string, unknown> }[] },
  };
}

/** A `factor` link whose texted code was verified on the page. */
const factorLink = (d: TestDeps, userId: string, verified = true) =>
  addLink(d.store, {
    userId,
    purpose: "factor",
    ...noRef,
    expiresAt: new Date(d.now() + 15 * MIN),
    otpVerifiedAt: verified ? new Date(d.now() - 1000) : undefined,
  });

const start = (d: TestDeps, token: string, pin = PIN) =>
  createHandlers(d).startFactorAdd({ token, pin }, meta()) as Promise<{
    registrationTicket: string;
  }>;

async function ticketFor(d: TestDeps, userId: string): Promise<string> {
  const { token } = await factorLink(d, userId);
  return (await start(d, token)).registrationTicket;
}

async function addEmailLater(h: Awaited<ReturnType<typeof harness>>): Promise<void> {
  const ticket = await ticketFor(h.d, h.userId);
  const deferred: Promise<void>[] = [];
  await createHandlers(h.d).addEmail({ token: ticket, email: "person@example.com" }, meta(), (w) =>
    deferred.push(w),
  );
  await Promise.all(deferred);
  const url = h.notify.calls[0]?.input["confirmUrl"];
  if (typeof url !== "string") throw new Error("no confirm email");
  await createHandlers(h.d).confirmEmail({ token: url.slice(LINK_BASE_URL.length) }, meta());
}

const added = (d: TestDeps) =>
  d.passkeys.outbox.filter((e) => e.type === "security.factor_added").map((e) => e.data);

describe("startFactorAdd: the factor page answers a ticket after the link, its code and the PIN", () => {
  it("uses the link and answers a ticket; an email added with it waits 72 hours, then counts", async () => {
    const h = await harness();
    await addEmailLater(h);
    expect(added(h.d)).toEqual([{ userId: h.userId, factor: "email" }]);
    expect(h.d.emails.emails[0]?.confirmedAt).toBeDefined();
    expect(await h.d.emails.countingEmail(h.userId)).toBeUndefined();
    h.d.clock.advance(72 * HOUR);
    expect(await h.d.emails.countingEmail(h.userId)).toBeDefined();
  });

  it("a passkey added with it waits 72 hours too, and the cancel text's event goes out", async () => {
    const h = await harness();
    const ticket = await ticketFor(h.d, h.userId);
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
    expect(added(h.d)).toEqual([{ userId: h.userId, factor: "passkey" }]);
    expect(await h.d.passkeys.countingPasskeys(h.userId, RP_ID)).toEqual([]);
    h.d.clock.advance(72 * HOUR);
    expect(await h.d.passkeys.countingPasskeys(h.userId, RP_ID)).toHaveLength(1);
  });

  it("needs the texted code first (OTP_REQUIRED), before the PIN", async () => {
    const h = await harness();
    const { token } = await factorLink(h.d, h.userId, false);
    await expect(start(h.d, token)).rejects.toMatchObject({ code: "OTP_REQUIRED" });
    expect(h.d.hasher.verifies).toBe(0);
  });

  it("a wrong PIN counts toward the lock and leaves the link usable", async () => {
    const h = await harness();
    const { token } = await factorLink(h.d, h.userId);
    await expect(start(h.d, token, "111222")).rejects.toMatchObject({ code: "PIN_INCORRECT" });
    expect(h.d.pinStore.pins.get(h.userId)?.failedAttempts).toBe(1);
    await expect(start(h.d, token)).resolves.toHaveProperty("registrationTicket");
    await expect(start(h.d, token)).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("FORBIDDEN when a factor already counts (changing one is 3c), while held, or after a reported SIM change", async () => {
    const counting = await harness();
    confirmedEmail(counting.d.emails, counting.userId);
    const a = await factorLink(counting.d, counting.userId);
    await expect(start(counting.d, a.token)).rejects.toMatchObject({ code: "FORBIDDEN" });

    const held = await harness();
    held.d.store.blocks.push({
      id: uuidv7(),
      subjectType: "user",
      subjectId: held.userId,
      kind: "frozen",
      setAt: new Date(NOW - MIN),
      until: undefined,
      liftedAt: undefined,
    });
    const b = await factorLink(held.d, held.userId);
    await expect(start(held.d, b.token)).rejects.toMatchObject({ code: "FORBIDDEN" });

    const swapped = await harness({
      factorPassed: () => Promise.resolve(false),
      useFactor: () => Promise.resolve(false),
      simChange: () => Promise.resolve("changed"),
    });
    const c = await factorLink(swapped.d, swapped.userId);
    await expect(start(swapped.d, c.token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(counting.d.hasher.verifies + held.d.hasher.verifies + swapped.d.hasher.verifies).toBe(0);
  });

  it("a freeze landing after the first hold check is still refused inside the PIN transaction, no ticket", async () => {
    const h = await harness();
    const { token } = await factorLink(h.d, h.userId);
    const store = h.d.pinStore;
    const transaction = store.transaction.bind(store);
    let calls = 0;
    store.transaction = (fn) => {
      calls += 1;
      if (calls === 2) {
        h.d.store.blocks.push({
          id: uuidv7(),
          subjectType: "user",
          subjectId: h.userId,
          kind: "frozen",
          setAt: new Date(NOW),
          until: undefined,
          liftedAt: undefined,
        });
      }
      return transaction(fn);
    };
    await expect(start(h.d, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.d.passkeys.tickets).toHaveLength(0);
    expect(h.d.hasher.verifies).toBe(0);
  });

  it("reset-required (the PIN's column, not a block) refuses the page, registration and the email", async () => {
    const h = await harness();
    const ticket = await ticketFor(h.d, h.userId);
    const pin = h.d.pinStore.pins.get(h.userId);
    if (pin === undefined) throw new Error("no pin");
    h.d.pinStore.pins.set(h.userId, { ...pin, resetRequiredAt: new Date(h.d.now()) });
    const { token } = await factorLink(h.d, h.userId);
    await expect(start(h.d, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      createHandlers(h.d).startPasskeyRegistration({ token: ticket }, meta()),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      createHandlers(h.d).addEmail(
        { token: ticket, email: "person@example.com" },
        meta(),
        () => undefined,
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("after a cancel, 3 factor pages per 7 days (D-081 C16)", async () => {
    const h = await harness();
    await addEmailLater(h);
    const cancel = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    await createHandlers(h.d).cancelFactor({ token: cancel.token }, meta());
    // The cancelled (confirmed) email is removed, so it no longer stands in the way of a new one.
    const next = await ticketFor(h.d, h.userId);
    await expect(
      createHandlers(h.d).addEmail(
        { token: next, email: "other@example.com" },
        meta(),
        () => undefined,
      ),
    ).resolves.toBeDefined();
    await ticketFor(h.d, h.userId);
    const { token } = await factorLink(h.d, h.userId);
    await expect(start(h.d, token)).rejects.toMatchObject({ code: "RATE_LIMITED" });
    h.d.clock.advance(7 * 24 * HOUR);
    await expect(start(h.d, (await factorLink(h.d, h.userId)).token)).resolves.toBeDefined();
  });

  it("replacing a mistyped waiting email is not a cancel: no limit", async () => {
    const h = await harness();
    for (const email of ["persn@example.com", "person@example.com"]) {
      const ticket = await ticketFor(h.d, h.userId);
      await createHandlers(h.d).addEmail({ token: ticket, email }, meta(), () => undefined);
    }
    expect(h.d.emails.emails[0]?.cancelledAt).toBeDefined();
    await ticketFor(h.d, h.userId);
    await expect(ticketFor(h.d, h.userId)).resolves.toBeDefined();
  });
});

describe("cancelFactor and the freeze", () => {
  it("the cancel link cancels a waiting factor and the live ticket; a counting one stays; the link stays for the freeze", async () => {
    const h = await harness();
    await addEmailLater(h);
    const ticket = await ticketFor(h.d, h.userId);
    const counting = enrol(h.d.passkeys, h.userId, await softwarePasskey());
    const cancel = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    const later: Promise<void>[] = [];
    await expect(
      createHandlers(h.d).cancelFactor({ token: cancel.token }, meta(), (w) => later.push(w)),
    ).resolves.toEqual({ ok: true });
    await Promise.all(later);
    expect(h.d.emails.emails[0]).toMatchObject({ cancelledBy: "customer" });
    expect(h.d.emails.emails[0]?.removedAt).toBeDefined();
    expect(counting.cancelledAt).toBeUndefined();
    await expect(
      createHandlers(h.d).startPasskeyRegistration({ token: ticket }, meta()),
    ).rejects.toMatchObject({ code: "LINK_USED" });
    // Cancelling again is harmless; the link is not spent, so the page's freeze still works.
    await expect(
      createHandlers(h.d).cancelFactor({ token: cancel.token }, meta()),
    ).resolves.toEqual({ ok: true });
    await expect(createHandlers(h.d).freeze({ linkToken: cancel.token }, meta())).resolves.toEqual({
      frozen: "account",
    });
    expect([...h.d.pinStore.blockMeta.values()].map((m) => m.cause)).toEqual(["factor_cancel"]);
  });

  it("the cancel link leaves a factor not added later (a setup email still waiting for its link)", async () => {
    const h = await harness();
    const setup = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "setup",
      ...noRef,
      expiresAt: new Date(NOW + 30 * MIN),
    });
    const ticket = await issueRegistrationTicket(h.d, h.userId, setup.link.id);
    if (ticket === undefined) throw new Error("no ticket");
    await createHandlers(h.d).addEmail(
      { token: ticket.registrationTicket, email: "person@example.com" },
      meta(),
      () => undefined,
    );
    const cancel = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    await createHandlers(h.d).cancelFactor({ token: cancel.token }, meta());
    expect(h.d.emails.emails[0]?.cancelledAt).toBeUndefined();
  });

  it("the cancel page's freeze is staff-only: the customer's unfreeze is BLOCK_NOT_LIFTABLE (D-097 item 5)", async () => {
    const h = await harness();
    const cancel = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(NOW + 72 * HOUR),
    });
    await createHandlers(h.d).freeze({ linkToken: cancel.token }, meta());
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
    expect(h.d.hasher.verifies).toBe(0);
  });

  it("a freeze removes a waiting email too", async () => {
    const h = await harness();
    await addEmailLater(h);
    const notMe = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + HOUR),
    });
    const later: Promise<void>[] = [];
    await createHandlers(h.d).freeze({ linkToken: notMe.token }, meta(), (w) => later.push(w));
    await Promise.all(later);
    expect(h.d.emails.emails[0]).toMatchObject({ cancelledBy: "freeze" });
    // Removed once user-service dropped its address (D-100 item 2).
    expect(h.d.emails.emails[0]?.removedAt).toBeDefined();
  });

  it("the cancel page's freeze works, and a freeze after the 72 hours cancels nothing that counts", async () => {
    const h = await harness();
    await addEmailLater(h);
    h.d.clock.advance(72 * HOUR);
    const cancel = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "factor_cancel",
      ...noRef,
      expiresAt: new Date(h.d.now() + HOUR),
    });
    await expect(createHandlers(h.d).freeze({ linkToken: cancel.token }, meta())).resolves.toEqual({
      frozen: "account",
    });
    expect(h.d.emails.emails[0]?.cancelledAt).toBeUndefined();
  });
});

describe("the factor links", () => {
  it("agent-orchestrator's factor link lives 15 minutes and needs the code; notification-service's cancel link 72 hours", async () => {
    const h = await harness();
    const handlers = createHandlers(h.d);
    const factor = (await handlers.createSecureLink("agent-orchestrator")(
      { purpose: "factor", userId: h.userId, idempotencyKey: "factor-1" },
      meta(),
    )) as { url: string; expiresAt: string };
    expect(factor.expiresAt).toBe(new Date(NOW + 15 * MIN).toISOString());
    const view = await handlers.resolveLink(
      { token: factor.url.slice(LINK_BASE_URL.length) },
      meta(),
    );
    expect(view).toMatchObject({ purpose: "factor", otpRequired: true });
    const cancel = (await handlers.createSecureLink("notification-service")(
      { purpose: "factor_cancel", userId: h.userId, idempotencyKey: "cancel-1" },
      meta(),
    )) as { expiresAt: string };
    expect(cancel.expiresAt).toBe(new Date(NOW + 72 * HOUR).toISOString());
    await expect(
      handlers.createSecureLink("agent-orchestrator")(
        { purpose: "factor_cancel", userId: h.userId, idempotencyKey: "cancel-2" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("while Frozen no factor link or its code, and a freeze voids a live factor link", async () => {
    const h = await harness();
    const live = await factorLink(h.d, h.userId, false);
    const notMe = await addLink(h.d.store, {
      userId: h.userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + HOUR),
    });
    const handlers = createHandlers(h.d);
    await handlers.freeze({ linkToken: notMe.token }, meta());
    expect(live.link.usedAt).toBeDefined();
    await expect(
      handlers.createSecureLink("agent-orchestrator")(
        { purpose: "factor", userId: h.userId, idempotencyKey: "factor-frozen" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
    const later = await factorLink(h.d, h.userId, false);
    await expect(
      handlers.startOtp(
        { token: later.token, purpose: "reverify", idempotencyKey: "otp-frozen" },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "ACCOUNT_FROZEN" });
  });

  it("the factor page's code is a `reverify` code", async () => {
    const h = await harness();
    const { token } = await factorLink(h.d, h.userId, false);
    await expect(
      createHandlers(h.d).startOtp(
        { token, purpose: "reverify", idempotencyKey: "otp-factor-1" },
        meta(),
      ),
    ).resolves.toBeDefined();
  });
});

describe("migration 0017 and pgTAP 17", () => {
  it("pgTAP 17 runs every new or changed statement verbatim as svc_auth_app", () => {
    for (const sql of [
      PASSKEYS_COUNTING_SQL,
      FACTOR_CANCEL_PENDING_SQL,
      FACTOR_INSERT_SQL,
      EMAIL_FACTOR_STATE_INSERT_SQL,
      EMAIL_COUNTS_NOW_SQL,
      PASSKEY_TICKET_FIND_SQL,
      FACTOR_PAGES_LIMITED_SQL,
      EMAIL_CANCELLED_REMOVE_SQL,
    ]) {
      expect(pgtap17).toContain(`$sql$${sql}$sql$`);
    }
  });
});
