import { notificationMethods, userServiceMethods } from "@heydovo/contracts";
import { createFake, fakeError } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { emailHasherFromConfig } from "../src/email-hash";
import { createHandlers } from "../src/handlers";
import { uuidv7 } from "../src/lib/ids";
import { emailConfirmSenderFrom } from "../src/notification-service";
import { issueRegistrationTicket, passkeyLinkSource } from "../src/passkeys";
import { EMAIL_CONFIRM_MINUTES } from "../src/setup-email";
import { emailAddressesFrom } from "../src/user-service";
import { addLink, LINK_BASE_URL, meta, NOW, sha256HexOf, testDeps } from "./helpers";
import type { TestDeps } from "./helpers";
import { enrol, softwarePasskey } from "./passkey-helpers";
import { pinRow } from "./pin-helpers";

/**
 * The email on the setup page and its confirm link (slice 6 part 3b-1; D-079, D-081 C8, C15,
 * D-094 item 3, D-095 item 1, D-096 items 1, 2 and 7). user-service and notification-service are
 * the sdk's typed fakes: every message they get is parsed with packages/contracts.
 */

const MIN = 60_000;
const ADDRESS = "Person.Name@Example.com";
/** Patterned, made-up keys: never a real secret. */
const KEYS = {
  EMAIL_HASH_KEY_V1: "test-email-hash-key-one-not-real-000000",
  EMAIL_HASH_KEY_V2: "test-email-hash-key-two-not-real-000000",
};
const noRef = { refType: undefined, refId: undefined, amountCents: undefined };

interface Call {
  method: string;
  input: Record<string, unknown>;
  correlationId: string;
}

interface Harness {
  d: TestDeps;
  users: { calls: Call[] };
  notify: { calls: Call[] };
  deferred: Promise<void>[];
  defer: (work: Promise<void>) => void;
  settle: () => Promise<void>;
}

async function harness(
  options: { userFails?: "save" | "confirm"; sendFails?: boolean } = {},
): Promise<Harness> {
  const d = await testDeps({
    profile: { locale: "fr", firstName: undefined, phoneE164: "+14165550123" },
  });
  const users = createFake(userServiceMethods, {
    saveEmailAddress: () =>
      options.userFails === "save"
        ? Promise.reject(fakeError("NOT_FOUND"))
        : { saved: true as const },
    confirmEmailAddress: () =>
      options.userFails === "confirm"
        ? Promise.reject(fakeError("NOT_FOUND"))
        : { confirmed: true as const },
  });
  const notify = createFake(notificationMethods, {
    sendEmailConfirm: () =>
      options.sendFails === true ? Promise.reject(fakeError("FORBIDDEN")) : { sent: true as const },
  });
  d.emailHasher = emailHasherFromConfig(KEYS);
  d.emailAddresses = emailAddressesFrom(users.stub);
  d.emailConfirmSender = emailConfirmSenderFrom(notify.stub);
  d.passkeyLinks = passkeyLinkSource(d);
  const deferred: Promise<void>[] = [];
  return {
    d,
    users: users as unknown as Harness["users"],
    notify: notify as unknown as Harness["notify"],
    deferred,
    defer: (work) => {
      deferred.push(work);
    },
    settle: async () => {
      await Promise.all(deferred);
    },
  };
}

/** A person whose setup page just set the PIN: the ticket `setPin` answered (D-093 item 1). */
async function ticketFor(d: TestDeps, userId = uuidv7()) {
  const setup = await addLink(d.store, { userId, purpose: "setup", ...noRef });
  const issued = await issueRegistrationTicket(d, userId, setup.link.id);
  return { userId, ticket: issued?.registrationTicket ?? "" };
}

const add = (h: Harness, token: string, email = ADDRESS) =>
  createHandlers(h.d).addEmail({ token, email }, meta(), h.defer);
const confirm = (h: Harness, token: string) => createHandlers(h.d).confirmEmail({ token }, meta());

/** The confirm link's token, as the email carried it. */
function confirmToken(h: Harness, index = 0): string {
  const url = h.notify.calls.filter((c) => c.method === "sendEmailConfirm")[index]?.input[
    "confirmUrl"
  ];
  if (typeof url !== "string" || !url.startsWith(LINK_BASE_URL))
    throw new Error("no confirm email");
  return url.slice(LINK_BASE_URL.length);
}

function block(d: TestDeps, userId: string, kind: "sim_change" | "locked") {
  d.store.blocks.push({
    id: uuidv7(),
    subjectType: "user",
    subjectId: userId,
    kind,
    setAt: new Date(NOW - MIN),
    until: undefined,
    liftedAt: undefined,
  });
}

describe("addEmail: the setup page's email, bound to the browser that set the PIN", () => {
  it("passes the address to user-service as pending, keeps only its keyed hash, and emails the confirm link", async () => {
    const h = await harness();
    const { userId, ticket } = await ticketFor(h.d);
    await expect(add(h, ticket, `  ${ADDRESS}  `)).resolves.toEqual({ ok: true });
    await h.settle();

    const [email] = h.d.emails.emails;
    const hashed = await emailHasherFromConfig(KEYS)?.hash(ADDRESS);
    expect(h.d.emails.emails).toHaveLength(1);
    expect(email).toMatchObject({
      userId,
      addressHash: hashed?.addressHash,
      keyVersion: 2,
      confirmedAt: undefined,
      countsFrom: undefined,
    });
    // The address goes to user-service as pending, under the email factor's id (D-096 item 7).
    expect(h.users.calls).toEqual([
      {
        method: "saveEmailAddress",
        input: {
          userId,
          pendingId: email?.id,
          email: ADDRESS,
          idempotencyKey: `email-save:${email?.id ?? ""}`,
        },
        correlationId: expect.any(String) as unknown,
      },
    ]);
    // The confirm link: 24 hours, its own purpose, stored only as its hash.
    const link = h.d.store.links.find((l) => l.purpose === "email_confirm");
    expect(link).toMatchObject({ userId, usedAt: undefined, otpRequired: false });
    expect(link?.expiresAt).toEqual(new Date(NOW + EMAIL_CONFIRM_MINUTES * MIN));
    expect(EMAIL_CONFIRM_MINUTES).toBe(24 * 60);
    const token = confirmToken(h);
    expect(h.d.store.linkHashes.get(link?.id ?? "")).toBe(await sha256HexOf(token));
    expect(email?.confirmLinkId).toBe(link?.id);
    // The send names the pending address by id and hash, never the address itself.
    expect(h.notify.calls).toEqual([
      {
        method: "sendEmailConfirm",
        input: {
          userId,
          pendingId: email?.id,
          addressHash: hashed?.addressHash,
          addressKeyVersion: 2,
          confirmUrl: `${LINK_BASE_URL}${token}`,
          expiresAt: link?.expiresAt.toISOString(),
          locale: "fr",
          idempotencyKey: `email-confirm:${link?.id ?? ""}`,
        },
        correlationId: expect.any(String) as unknown,
      },
    ]);
    // Nothing here holds the address, and nothing logs it or the link.
    const kept = JSON.stringify([h.d.emails.emails, h.d.store.links, h.d.passkeys.tickets]);
    expect(kept.toLowerCase()).not.toContain("example.com");
    expect(h.d.logs.join("\n")).not.toMatch(/example\.com|Example|links\.test/);
    expect(h.d.logs.join("\n")).not.toContain(token);
    // It counts for nothing until its link's button is used.
    expect(await h.d.emails.countingEmail(userId)).toBeUndefined();
  });

  it("one email per ticket; the ticket still registers its passkey, and is used up once both are", async () => {
    const h = await harness();
    const { ticket } = await ticketFor(h.d);
    await add(h, ticket);
    await expect(add(h, ticket, "other@example.org")).rejects.toMatchObject({ code: "LINK_USED" });
    expect(h.d.emails.emails).toHaveLength(1);
    // resolveLink on the ticket: still live for the passkey...
    await expect(createHandlers(h.d).resolveLink({ token: ticket }, meta())).resolves.toMatchObject(
      {
        purpose: "passkey_register",
      },
    );
    // ...and used up once the passkey use is spent too.
    const row = h.d.passkeys.tickets[0];
    if (row !== undefined) row.usedAt = new Date(NOW);
    await expect(createHandlers(h.d).resolveLink({ token: ticket }, meta())).rejects.toMatchObject({
      code: "LINK_USED",
    });
  });

  it("a ticket whose passkey was registered still gives its one email", async () => {
    const h = await harness();
    const { ticket } = await ticketFor(h.d);
    const row = h.d.passkeys.tickets[0];
    if (row !== undefined) row.usedAt = new Date(NOW);
    await expect(createHandlers(h.d).resolveLink({ token: ticket }, meta())).resolves.toMatchObject(
      {
        purpose: "passkey_register",
      },
    );
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
  });

  it("only the ticket: an unknown token, the texted setup link itself or an expired ticket give no email", async () => {
    const h = await harness();
    const userId = uuidv7();
    const setup = await addLink(h.d.store, { userId, purpose: "setup", ...noRef });
    await expect(add(h, setup.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
    await expect(add(h, "A".repeat(43))).rejects.toMatchObject({ code: "LINK_INVALID" });
    const { ticket } = await ticketFor(h.d);
    h.d.clock.advance(10 * MIN);
    await expect(add(h, ticket)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    expect(h.users.calls).toEqual([]);
    expect(h.d.emails.emails).toEqual([]);
  });

  it("is FORBIDDEN while the person is blocked, before user-service hears anything", async () => {
    const h = await harness();
    const { userId, ticket } = await ticketFor(h.d);
    block(h.d, userId, "sim_change");
    await expect(add(h, ticket)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.users.calls).toEqual([]);
    expect(h.d.passkeys.tickets[0]?.emailUsedAt).toBeUndefined();
  });

  it("is FORBIDDEN when a confirmed email is on file (changing it is the factor page's), and changes nothing here", async () => {
    const h = await harness();
    const { userId, ticket } = await ticketFor(h.d);
    h.d.emails.emails.push({
      id: uuidv7(),
      userId,
      addressHash: "1".repeat(64),
      keyVersion: 1,
      confirmedAt: new Date(NOW - MIN),
      removedAt: undefined,
      countsFrom: new Date(NOW - MIN),
      cancelledAt: undefined,
      cancelledBy: undefined,
    });
    await expect(add(h, ticket)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.d.emails.emails).toHaveLength(1);
    expect(h.d.passkeys.tickets[0]?.emailUsedAt).toBeUndefined();
    expect(h.d.store.links.filter((l) => l.purpose === "email_confirm")).toEqual([]);
    await h.settle();
    expect(h.notify.calls).toEqual([]);
  });

  it("replaces an email never confirmed: removed, cancelled, and its link voided", async () => {
    const h = await harness();
    const { userId, ticket } = await ticketFor(h.d);
    await add(h, ticket);
    await h.settle();
    const first = confirmToken(h, 0);
    const again = await ticketFor(h.d, userId);
    await add(h, again.ticket, "second@example.org");
    await h.settle();
    const [old, current] = h.d.emails.emails;
    expect(old).toMatchObject({ removedAt: new Date(NOW), cancelledBy: "replaced" });
    expect(current).toMatchObject({ removedAt: undefined, confirmedAt: undefined });
    await expect(confirm(h, first)).rejects.toMatchObject({ code: "LINK_USED" });
    await expect(confirm(h, confirmToken(h, 1))).resolves.toEqual({ ok: true });
    expect((await h.d.emails.countingEmail(userId))?.id).toBe(current?.id);
  });

  it("fails closed: without the key, user-service, the link base or the store, UNAVAILABLE and the ticket unused", async () => {
    for (const missing of [
      "emailHasher",
      "emailAddresses",
      "linkBaseUrl",
      "setupEmails",
    ] as const) {
      const h = await harness();
      const { ticket } = await ticketFor(h.d);
      h.d[missing] = undefined;
      await expect(add(h, ticket), missing).rejects.toMatchObject({ code: "UNAVAILABLE" });
      expect(h.d.passkeys.tickets[0]?.emailUsedAt, missing).toBeUndefined();
      expect(h.users.calls, missing).toEqual([]);
    }
  });

  it("without notification-service (D-146): saved here and at user-service, no confirm link, logged at warn, and it never counts", async () => {
    const h = await harness();
    const { userId, ticket } = await ticketFor(h.d);
    h.d.emailConfirmSender = undefined;
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
    await h.settle();

    const [email] = h.d.emails.emails;
    expect(h.d.emails.emails).toHaveLength(1);
    expect(email).toMatchObject({ userId, confirmedAt: undefined, countsFrom: undefined });
    expect(email?.confirmLinkId).toBeUndefined();
    expect(h.d.passkeys.tickets[0]?.emailUsedAt).toBeDefined();
    expect(h.users.calls).toEqual([
      {
        method: "saveEmailAddress",
        input: {
          userId,
          pendingId: email?.id,
          email: ADDRESS,
          idempotencyKey: `email-save:${email?.id ?? ""}`,
        },
        correlationId: expect.any(String) as unknown,
      },
    ]);
    // No link nobody receives.
    expect(h.d.store.links.filter((l) => l.purpose === "email_confirm")).toEqual([]);
    const logs = h.d.logs.join("\n");
    expect(logs).toMatch(/warn.*email_confirm_skipped|email_confirm_skipped.*warn/);
    expect(logs).not.toMatch(/example\.com/i);
    expect(logs).not.toContain(userId);
    expect(await h.d.emails.countingEmail(userId)).toBeUndefined();
  });

  it("without notification-service, user-service refusing the save: the same answer, logged as a failed save", async () => {
    const h = await harness({ userFails: "save" });
    const { ticket } = await ticketFor(h.d);
    h.d.emailConfirmSender = undefined;
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
    await h.settle();
    const logs = h.d.logs.join("\n");
    expect(logs).toContain("email_confirm_skipped");
    expect(logs).toContain("email_save_failed");
    expect(logs).not.toMatch(/example\.com/i);
  });

  it("user-service refusing the save: the same answer, logged, and the email waits unsent (as a failed send)", async () => {
    const h = await harness({ userFails: "save" });
    const { ticket } = await ticketFor(h.d);
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
    await h.settle();
    expect(h.d.emails.emails[0]).toMatchObject({ confirmedAt: undefined, countsFrom: undefined });
    expect(h.notify.calls).toEqual([]);
    expect(h.d.logs.join("\n")).toContain("email_confirm_send_failed");
    expect(h.d.logs.join("\n")).not.toMatch(/example\.com/i);
  });

  it("a double submit: one wins the ticket, and only its address is saved and named by the confirm email", async () => {
    const h = await harness();
    const { ticket } = await ticketFor(h.d);
    const outcomes = await Promise.allSettled([
      add(h, ticket, "first@example.org"),
      add(h, ticket, "second@example.org"),
    ]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    expect(outcomes.find((o) => o.status === "rejected")).toMatchObject({
      reason: { code: "LINK_USED" },
    });
    await h.settle();
    const saves = h.users.calls.filter((c) => c.method === "saveEmailAddress");
    expect(saves).toHaveLength(1);
    expect(h.notify.calls[0]?.input["pendingId"]).toBe(saves[0]?.input["pendingId"]);
    expect(h.d.emails.emails.map((e) => e.id)).toEqual([saves[0]?.input["pendingId"]]);
  });

  it("a failed send answers the same, logs without the person, address or link, and leaves the email waiting", async () => {
    const h = await harness({ sendFails: true });
    const { userId, ticket } = await ticketFor(h.d);
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
    await h.settle();
    const logs = h.d.logs.join("\n");
    expect(logs).toContain("email_confirm_send_failed");
    expect(logs).not.toMatch(/example\.com|links\.test/i);
    expect(logs).not.toContain(userId);
    expect(h.d.emails.emails[0]).toMatchObject({ confirmedAt: undefined, removedAt: undefined });
  });

  it("an address off the contract is refused before anything", async () => {
    const h = await harness();
    const { ticket } = await ticketFor(h.d);
    for (const email of ["not an address", "Person <person@example.com>", "a@b.ca,c@d.ca"]) {
      await expect(add(h, ticket, email)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
    expect(h.users.calls).toEqual([]);
    expect(h.d.passkeys.tickets[0]?.emailUsedAt).toBeUndefined();
  });
});

describe("confirmEmail: the confirm page's button", () => {
  async function added(options: Parameters<typeof harness>[0] = {}) {
    const h = await harness(options);
    const { userId, ticket } = await ticketFor(h.d);
    await add(h, ticket);
    await h.settle();
    return { h, userId, token: confirmToken(h) };
  }

  it("opening the link does nothing; the button confirms, user-service swaps the address in, and it counts at once", async () => {
    const { h, userId, token } = await added();
    const view = await createHandlers(h.d).resolveLink({ token }, meta());
    expect(view).toMatchObject({ purpose: "email_confirm", otpRequired: false, userId });
    expect(h.d.emails.emails[0]?.confirmedAt).toBeUndefined();

    h.d.clock.advance(23 * 60 * MIN);
    await expect(confirm(h, token)).resolves.toEqual({ ok: true });
    const email = h.d.emails.emails[0];
    const link = h.d.store.links.find((l) => l.purpose === "email_confirm");
    expect(h.users.calls.filter((c) => c.method === "confirmEmailAddress")).toEqual([
      {
        method: "confirmEmailAddress",
        input: {
          userId,
          pendingId: email?.id,
          idempotencyKey: `email-confirm:${link?.id ?? ""}`,
        },
        correlationId: expect.any(String) as unknown,
      },
    ]);
    const at = new Date(NOW + 23 * 60 * MIN);
    expect(email).toMatchObject({ confirmedAt: at, countsFrom: at });
    expect(await h.d.emails.countingEmail(userId)).toEqual({
      id: email?.id,
      addressHash: email?.addressHash,
      keyVersion: 2,
    });
  });

  it("one use; past 24 hours it is expired and nothing counts; an unknown or other link is invalid", async () => {
    const { h, userId, token } = await added();
    await confirm(h, token);
    await expect(confirm(h, token)).rejects.toMatchObject({ code: "LINK_USED" });

    const late = await added();
    late.h.d.clock.advance(EMAIL_CONFIRM_MINUTES * MIN);
    await expect(confirm(late.h, late.token)).rejects.toMatchObject({ code: "LINK_EXPIRED" });
    expect(await late.h.d.emails.countingEmail(late.userId)).toBeUndefined();

    await expect(confirm(h, "B".repeat(43))).rejects.toMatchObject({ code: "LINK_INVALID" });
    const reset = await addLink(h.d.store, { userId, purpose: "pin_reset", ...noRef });
    await expect(confirm(h, reset.token)).rejects.toMatchObject({ code: "LINK_INVALID" });
  });

  it("a freeze voids the link and cancels the waiting email: the button then changes nothing", async () => {
    const { h, userId, token } = await added();
    const notMe = await addLink(h.d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await createHandlers(h.d).freeze({ linkToken: notMe.token }, meta());
    expect(h.d.emails.emails[0]).toMatchObject({ cancelledBy: "freeze" });
    await expect(confirm(h, token)).rejects.toMatchObject({ code: "LINK_USED" });
    expect(h.users.calls.filter((c) => c.method === "confirmEmailAddress")).toEqual([]);
    expect(await h.d.emails.countingEmail(userId)).toBeUndefined();
  });

  it("a freeze voids the ticket's email use too", async () => {
    const h = await harness();
    const { userId, ticket } = await ticketFor(h.d);
    const notMe = await addLink(h.d.store, {
      userId,
      purpose: "not_me",
      ...noRef,
      expiresAt: new Date(NOW + MIN),
    });
    await createHandlers(h.d).freeze({ linkToken: notMe.token }, meta());
    expect(h.d.passkeys.tickets[0]?.emailUsedAt).toEqual(new Date(NOW));
    await expect(add(h, ticket)).rejects.toMatchObject({ code: "LINK_USED" });
  });

  it("is FORBIDDEN while the person is blocked: the link stays live and user-service hears nothing", async () => {
    const { h, userId, token } = await added();
    block(h.d, userId, "locked");
    await expect(confirm(h, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.d.store.links.find((l) => l.purpose === "email_confirm")?.usedAt).toBeUndefined();
    expect(h.users.calls.filter((c) => c.method === "confirmEmailAddress")).toEqual([]);
  });

  it("a cancelled email's live link is FORBIDDEN (no confirmation of a cancelled factor)", async () => {
    const { h, token } = await added();
    const email = h.d.emails.emails[0];
    if (email !== undefined) {
      email.cancelledAt = new Date(NOW);
      email.cancelledBy = "staff";
    }
    await expect(confirm(h, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.users.calls.filter((c) => c.method === "confirmEmailAddress")).toEqual([]);
  });

  it("user-service confirmed but the store then refuses: refused, and logged for staff without the address", async () => {
    const { h, userId, token } = await added();
    const store = h.d.setupEmails;
    if (store === undefined) throw new Error("no store");
    h.d.setupEmails = { ...store, confirm: () => Promise.resolve("gone" as const) };
    await expect(confirm(h, token)).rejects.toMatchObject({ code: "FORBIDDEN" });
    const logs = h.d.logs.join("\n");
    expect(logs).toContain("email_confirm_disagrees");
    expect(logs).not.toMatch(/example\.com/i);
    expect(logs).not.toContain(h.d.emails.emails[0]?.addressHash ?? "-");
    expect(await h.d.emails.countingEmail(userId)).toBeUndefined();
  });

  it("user-service refusing: UNAVAILABLE, the link stays live and nothing counts", async () => {
    const { h, userId, token } = await added({ userFails: "confirm" });
    await expect(confirm(h, token)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(h.d.store.links.find((l) => l.purpose === "email_confirm")?.usedAt).toBeUndefined();
    expect(await h.d.emails.countingEmail(userId)).toBeUndefined();
  });

  it("fails closed without user-service or the store", async () => {
    for (const missing of ["emailAddresses", "setupEmails"] as const) {
      const { h, token } = await added();
      h.d[missing] = undefined;
      await expect(confirm(h, token), missing).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
  });
});

describe('addEmail on a resumed setup (D-147, the owner\'s "email only, with wait")', () => {
  const PIN = "482913";
  /** A person with a PIN, and a counting passkey or not, whose new setup link takes that PIN. */
  async function resumed(h: Harness, withPasskey: boolean) {
    const userId = uuidv7();
    h.d.pinStore.pins.set(userId, pinRow(userId, PIN));
    if (withPasskey) enrol(h.d.passkeys, userId, await softwarePasskey());
    h.d.registrationTickets = (u, linkId, again) =>
      issueRegistrationTicket(h.d, u, linkId, { resumed: again !== undefined, limited: again?.limited });
    const setup = await addLink(h.d.store, {
      userId,
      purpose: "setup",
      ...noRef,
      otpVerifiedAt: new Date(NOW - MIN),
    });
    const out = await createHandlers(h.d).setPin({ token: setup.token, pin: PIN, pinConfirm: PIN }, meta());
    return { userId, ticket: out.registrationTicket ?? "" };
  } // prettier-ignore

  it("with a counting passkey: saved as today, but it waits 72 hours, even once confirmed, with its event", async () => {
    const h = await harness();
    const { userId, ticket } = await resumed(h, true);
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
    await h.settle();
    const [email] = h.d.emails.emails;
    expect(email).toMatchObject({ userId, waitsFrom: new Date(NOW), countsFrom: undefined });
    expect(h.users.calls.map((c) => c.method)).toEqual(["saveEmailAddress"]);
    // The factor page's event for an addition while a factor counts (the undo text, D-099).
    expect(h.d.passkeys.outbox.map((e) => [e.type, (e.data as { change?: string }).change])).toEqual([["security.factor_changed", "added"]]);
    await confirm(h, confirmToken(h));
    expect(await h.d.emails.countingEmail(userId)).toBeUndefined();
  }); // prettier-ignore

  it("with a counting passkey and no notification-service (D-146): still saved, waiting, with its event", async () => {
    const h = await harness();
    h.d.emailConfirmSender = undefined;
    const { userId, ticket } = await resumed(h, true);
    await expect(add(h, ticket)).resolves.toEqual({ ok: true });
    await h.settle();
    expect(h.d.emails.emails[0]).toMatchObject({ userId, waitsFrom: new Date(NOW) });
    expect(h.users.calls.map((c) => c.method)).toEqual(["saveEmailAddress"]);
    expect(h.d.passkeys.outbox).toHaveLength(1);
  }); // prettier-ignore

  it("with a counting confirmed email: never replaced from a resumed ticket (FORBIDDEN)", async () => {
    const h = await harness();
    const userId = uuidv7();
    h.d.emails.emails.push({
      id: uuidv7(), userId, addressHash: "a".repeat(64), keyVersion: 2,
      confirmedAt: new Date(NOW - 2 * MIN), removedAt: undefined,
      countsFrom: new Date(NOW - 2 * MIN), cancelledAt: undefined, cancelledBy: undefined,
    });
    h.d.pinStore.pins.set(userId, pinRow(userId, PIN));
    h.d.registrationTickets = (u, linkId, again) => issueRegistrationTicket(h.d, u, linkId, { resumed: again !== undefined, limited: again?.limited });
    const setup = await addLink(h.d.store, { userId, purpose: "setup", ...noRef, otpVerifiedAt: new Date(NOW - MIN) });
    const out = await createHandlers(h.d).setPin({ token: setup.token, pin: PIN, pinConfirm: PIN }, meta());
    await expect(add(h, out.registrationTicket ?? "")).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(h.d.emails.emails).toHaveLength(1);
    expect(h.users.calls).toEqual([]);
  }); // prettier-ignore

  it("with no factor counting yet: as a first setup, the email counts once confirmed, no event", async () => {
    const h = await harness();
    const { userId, ticket } = await resumed(h, false);
    await add(h, ticket);
    await h.settle();
    expect(h.d.emails.emails[0]?.waitsFrom).toBeUndefined();
    await confirm(h, confirmToken(h));
    expect(await h.d.emails.countingEmail(userId)).toBeDefined();
    expect(h.d.passkeys.outbox).toEqual([]);
  }); // prettier-ignore
});
