import { EVENTS } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import {
  createExecutionContext,
  createMessageBatch,
  createScheduledController,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { emailAddressHash, emailHasherFromConfig } from "../../src/email-hash";
import { createHandlers } from "../../src/handlers";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { cloudflareMailer } from "../../src/mailer";
import { userServiceAddressBook } from "../../src/user-service";
import { vendorAlertRecipients } from "../../src/vendor-service";
import { webPushSender } from "../../src/web-push";
import { envelope } from "../helpers";

/**
 * Real dependencies (scripts/integration.sh): this Worker's own code on a real Postgres with every
 * migration (as svc_notify_app), and vendor-service and user-service as real Workers on their own
 * roles behind the bindings wrangler.jsonc declares. Rows are seeded and checked with the database
 * administrator's connection, the way a person would look at them; the code under test never uses
 * it. Made-up people only (the .invalid domain, 555 numbers).
 */

type Env = typeof env & { ADMIN_DB_URL: string };
const testEnv = env as Env;
const admin = new Client({ connectionString: testEnv.ADMIN_DB_URL });
admin.on("error", () => undefined);

beforeAll(async () => {
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});

const sql = async (text: string, values: unknown[] = []): Promise<Record<string, unknown>[]> =>
  (await admin.query<Record<string, unknown>>(text, values)).rows;
const count = async (table: string, where: string, values: unknown[]) =>
  Number((await sql(`select count(*)::int as n from ${table} where ${where}`, values))[0]?.["n"]);

/** An approved vendor with one location, its owner, a manager there, one elsewhere and a staff. */
async function seedVendor() {
  const vendorId = uuidv7();
  const here = uuidv7();
  const elsewhere = uuidv7();
  await sql(
    "insert into vendors.vendors (id, kind, legal_name, display_name, status) values ($1, 'product', 'Made-up Foods Inc.', 'Made-up Foods', 'approved')",
    [vendorId],
  );
  for (const id of [here, elsewhere]) {
    await sql(
      "insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, timezone) values ($1, $2, '1 Test St', 'Winnipeg', 'MB', 'R3C 0A1', 'America/Winnipeg')",
      [id, vendorId],
    );
  }
  const staff = async (role: string, locations: string[], phone: string | null) => {
    const id = uuidv7();
    await sql(
      "insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role, location_ids, phone_e164, phone_verified_at) values ($1, $2, $3, $4, $5, $6, case when $6::text is null then null else now() end)",
      [id, vendorId, uuidv7(), role, locations, phone],
    );
    return id;
  };
  const suffix = () => String(1000 + Math.floor(Math.random() * 8999));
  const owner = await staff("owner", [], `+1204555${suffix()}`);
  const manager = await staff("manager", [here], `+1204555${suffix()}`);
  await staff("manager", [elsewhere], `+1204555${suffix()}`);
  await staff("staff", [here], `+1204555${suffix()}`);
  await staff("manager", [here], null);
  return { vendorId, here, owner, manager };
}

const TOTALS = {
  itemsSubtotalCents: 2500,
  itemsTaxCents: 0,
  feesTaxCents: 33,
  taxCents: 33,
  deliveryFeeCents: 0,
  serviceFeeCents: 250,
  totalCents: 2783,
};

function orderConfirmed(locationId: string, vendorId: string) {
  return envelope(
    EVENTS["order.confirmed"],
    {
      orderId: uuidv7(),
      ref: "D4821",
      userId: uuidv7(),
      vendorId,
      locationId,
      fulfilment: "delivery",
      totals: TOTALS,
      acceptDeadline: new Date(Date.now() + 10 * 60_000).toISOString(),
    },
    Date.now(),
  );
}

/** One message through the Worker's real queue handler; its ack or retry, after the publisher. */
async function deliver(body: unknown, workerEnv: object = testEnv) {
  const batch = createMessageBatch("heydovo-local-notification-service", [
    { id: uuidv7(), timestamp: new Date(), attempts: 1, body },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, workerEnv as never, ctx);
  await waitOnExecutionContext(ctx);
  const result = await getQueueResult(batch, ctx);
  return {
    acked: result.explicitAcks.length === 1,
    retried: result.retryMessages.length === 1,
  };
}

describe("vendor-service, the real Worker (getAlertRecipients on NotificationApi)", () => {
  it("names the owner and the location's managers with a verified phone, nobody else", async () => {
    const v = await seedVendor();
    const list = await vendorAlertRecipients(testEnv.VENDOR_SERVICE as unknown as RpcStub).list(
      v.here,
      "new_order",
      uuidv7(),
    );
    expect(list.map((r) => r.staffId).sort()).toEqual([v.owner, v.manager].sort());
    expect(list.every((r) => /^\+1204555\d{4}$/.test(r.phoneE164))).toBe(true);
  });

  it("an unknown location is nobody to alert (NOT_FOUND), not a failure", async () => {
    const list = await vendorAlertRecipients(testEnv.VENDOR_SERVICE as unknown as RpcStub).list(
      uuidv7(),
      "new_order",
      uuidv7(),
    );
    expect(list).toEqual([]);
  });
});

describe("order.confirmed through the real queue handler and database", () => {
  it("flag on: fails closed while auth-security's action tokens are a stand-in: retried, nothing kept or sent", async () => {
    const v = await seedVendor();
    const event = orderConfirmed(v.here, v.vendorId);
    const orderId = (event.data as { orderId: string }).orderId;
    await expect(deliver(event)).resolves.toEqual({ acked: false, retried: true });
    expect(await count("notify.vendor_alerts", "order_id = $1", [orderId])).toBe(0);
    expect(await count("notify.outbox", "true", [])).toBe(0);
    expect(await count("notify.processed_events", "event_id = $1", [event.id])).toBe(0);
  });

  it("flag off: acknowledged, nobody asked, nothing kept or sent", async () => {
    const v = await seedVendor();
    const event = orderConfirmed(v.here, v.vendorId);
    const off = { ...testEnv, NEW_ORDER_ALERTS: "off" };
    await expect(deliver(event, off)).resolves.toEqual({ acked: true, retried: false });
    expect(
      await count("notify.vendor_alerts", "order_id = $1", [
        (event.data as { orderId: string }).orderId,
      ]),
    ).toBe(0);
    expect(await count("notify.processed_events", "event_id = $1", [event.id])).toBe(0);
  });

  it("an order settled first leaves a tombstone once, however often it is delivered", async () => {
    const orderId = uuidv7();
    const accepted = envelope(EVENTS["order.accepted"], {
      orderId,
      ref: "D4822",
      vendorId: uuidv7(),
    });
    await expect(deliver(accepted)).resolves.toEqual({ acked: true, retried: false });
    await expect(deliver(accepted)).resolves.toEqual({ acked: true, retried: false });
    expect(await count("notify.tombstones", "kind = 'order' and ref_id = $1", [orderId])).toBe(1);
    expect(await count("notify.processed_events", "event_id = $1", [accepted.id])).toBe(1);
  });
});

describe("consent and erasure through the real queue handler, database and publisher", () => {
  it("user.closed erases the consent copy, leaves a tombstone and publishes privacy.erasure_completed (outbox drained)", async () => {
    const userId = uuidv7();
    const consent = envelope(EVENTS["consent.changed"], {
      userId,
      kind: "marketing_casl",
      granted: true,
      version: "2026-12",
    });
    await expect(deliver(consent)).resolves.toEqual({ acked: true, retried: false });
    expect(await count("notify.marketing_consents", "user_id = $1", [userId])).toBe(1);

    const closed = envelope(EVENTS["user.closed"], {
      userId,
      mode: "delete",
      closedAt: new Date().toISOString(),
      erasureDueAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    // First without user-service's queue: the publisher cannot route the event, so its outbox row
    // stays where this test can see it.
    const noQueue = { ...testEnv, TO_USER_SERVICE: undefined };
    await expect(deliver(closed, noQueue)).resolves.toEqual({ acked: true, retried: false });
    expect(await count("notify.marketing_consents", "user_id = $1", [userId])).toBe(0);
    expect(await count("notify.tombstones", "kind = 'user' and ref_id = $1", [userId])).toBe(1);
    const held = await sql(
      "select envelope->'data'->>'userId' as user_id, envelope->'data'->>'service' as service from notify.outbox where type = 'privacy.erasure_completed'",
    );
    expect(held).toEqual([{ user_id: userId, service: "notification-service" }]);

    // The failed try's backoff passes; then the minute's cron with the real queue binding sends
    // the row and deletes it.
    await sql(
      "update notify.outbox set available_at = now() where type = 'privacy.erasure_completed'",
    );
    await worker.scheduled(
      createScheduledController({ cron: "* * * * *", scheduledTime: Date.now() }),
      testEnv,
    );
    expect(await count("notify.outbox", "true", [])).toBe(0);
  });
});

describe("sendSecurityCode through the real entrypoint, user-service Worker and Email Service (local)", () => {
  type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
  const stub = (exports as unknown as { AuthSecurityEmailApi: Stub }).AuthSecurityEmailApi;
  // Awaited inside a plain async function: the RPC promise's rejection is then handled once.
  const api = {
    sendSecurityCode: async (input: unknown, meta: unknown) =>
      await (stub as { sendSecurityCode: Stub[string] }).sendSecurityCode(input, meta),
  };
  const KEY = (testEnv as unknown as { EMAIL_HASH_KEY_V1: string }).EMAIL_HASH_KEY_V1;

  async function seedPerson(email: string | undefined) {
    const userId = uuidv7();
    await sql("insert into users.users (id, status) values ($1, 'active')", [userId]);
    if (email !== undefined) {
      await sql(
        "insert into users.security_emails (id, user_id, email, role) values ($1, $2, $3, 'confirmed')",
        [uuidv7(), userId, email],
      );
    }
    return userId;
  }

  const request = async (userId: string, address: string) => ({
    userId,
    addressHash: await emailAddressHash(KEY, address),
    addressKeyVersion: 1,
    purpose: "pin_reset",
    code: "135792",
    expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
    locale: "en",
    idempotencyKey: `email-code:${uuidv7()}`,
  });

  it("sends to the confirmed address whose hash matches, once per key, and keeps no code", async () => {
    const address = `person-${uuidv7()}@example.invalid`;
    const userId = await seedPerson(address);
    const input = await request(userId, address);
    await expect(api.sendSecurityCode(input, { correlationId: uuidv7() })).resolves.toEqual({
      sent: true,
    });
    await expect(api.sendSecurityCode(input, { correlationId: uuidv7() })).resolves.toEqual({
      sent: true,
    });
    const rows = await sql(
      "select status, template_key, channel, provider_id is not null as has_provider_id from notify.notification_log where recipient_id = $1",
      [userId],
    );
    // One row, `sent`, with the message id Email Service (Miniflare's local one) answered.
    expect(rows).toEqual([
      {
        status: "sent",
        template_key: "email.security_code",
        channel: "email",
        has_provider_id: true,
      },
    ]);
    const dump = JSON.stringify(
      await sql("select * from notify.notification_log where recipient_id = $1", [userId]),
    );
    expect(dump).not.toMatch(/135792|example\.invalid/);
  });

  it("another address's hash is FORBIDDEN; no address is NOT_FOUND; nothing sent", async () => {
    const userId = await seedPerson(`person-${uuidv7()}@example.invalid`);
    await expect(
      api.sendSecurityCode(await request(userId, "someone-else@example.invalid"), {
        correlationId: uuidv7(),
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    const nobody = await seedPerson(undefined);
    await expect(
      api.sendSecurityCode(await request(nobody, "x@example.invalid"), { correlationId: uuidv7() }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(
      await count("notify.notification_log", "recipient_id = any($1)", [[userId, nobody]]),
    ).toBe(0);
  });
});

// --- Step 17, third pass: the portal's push, bounces, the PIN-reset email, the ready prompt -------

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const portalStub = (exports as unknown as { VendorPortalApi: Stub }).VendorPortalApi;
const securityStub = (exports as unknown as { AuthSecurityEmailApi: Stub }).AuthSecurityEmailApi;
// Awaited inside a plain async function: the RPC promise's rejection is then handled once.
const portal = async (method: string, input: unknown) =>
  await portalStub[method]?.(input, { correlationId: uuidv7() });
const KEY_V1 = (testEnv as unknown as { EMAIL_HASH_KEY_V1: string }).EMAIL_HASH_KEY_V1;

const vendorActor = (vendorId: string, staffId: string, locationIds: string[] = []) => ({
  kind: "vendor",
  id: staffId,
  vendorId,
  role: "manager",
  locationIds,
  vendorStatus: "approved",
  via: "portal",
});
const madeUpSubscription = (n: string) => ({
  endpoint: `https://push.example.invalid/send/${n}`,
  keys: { p256dh: `B${"A".repeat(86)}`, auth: "Q".repeat(22) },
});

describe("VendorPortalApi through the real entrypoint and database", () => {
  it("saves, lists and deletes the staff member's own subscription and choices only", async () => {
    const vendorId = uuidv7();
    const me = uuidv7();
    const colleague = uuidv7();
    const sub = madeUpSubscription(uuidv7());
    await expect(
      portal("savePushSubscription", {
        actor: vendorActor(vendorId, me),
        subscription: sub,
        idempotencyKey: `push-${uuidv7()}`,
      }),
    ).resolves.toEqual({ saved: true });
    expect(await count("notify.push_subscriptions", "staff_id = $1", [me])).toBe(1);

    await expect(
      portal("setPreference", {
        actor: vendorActor(vendorId, me),
        channel: "push",
        kind: "payout",
        enabled: false,
        idempotencyKey: `pref-${uuidv7()}`,
      }),
    ).resolves.toEqual({ channel: "push", kind: "payout", enabled: false });
    const prefs = (await portal("getPreferences", { actor: vendorActor(vendorId, me) })) as {
      items: { kind: string; enabled: boolean }[];
    };
    expect(prefs.items.find((p) => p.kind === "payout")?.enabled).toBe(false);
    expect(prefs.items.find((p) => p.kind === "new_order")?.enabled).toBe(true);
    await expect(
      portal("setPreference", {
        actor: vendorActor(vendorId, me),
        channel: "push",
        kind: "security",
        enabled: false,
        idempotencyKey: `pref-${uuidv7()}`,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });

    // A colleague (or another vendor) cannot remove it.
    await expect(
      portal("deletePushSubscription", {
        actor: vendorActor(vendorId, colleague),
        endpoint: sub.endpoint,
        idempotencyKey: `push-del-${uuidv7()}`,
      }),
    ).resolves.toEqual({ deleted: false });
    await expect(
      portal("deletePushSubscription", {
        actor: vendorActor(uuidv7(), me),
        endpoint: sub.endpoint,
        idempotencyKey: `push-del-${uuidv7()}`,
      }),
    ).resolves.toEqual({ deleted: false });
    await expect(
      portal("deletePushSubscription", {
        actor: vendorActor(vendorId, me),
        endpoint: sub.endpoint,
        idempotencyKey: `push-del-${uuidv7()}`,
      }),
    ).resolves.toEqual({ deleted: true });
    expect(await count("notify.push_subscriptions", "staff_id = $1", [me])).toBe(0);
  });

  it("a customer actor is refused by the contract (VALIDATION_FAILED); nothing kept", async () => {
    await expect(
      portal("savePushSubscription", {
        actor: { kind: "user", id: uuidv7(), via: "link" },
        subscription: madeUpSubscription(uuidv7()),
        idempotencyKey: `push-${uuidv7()}`,
      }),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});

/** One Email Service event through the Worker's real queue handler, on the email-events queue. */
async function deliverEmailEvent(body: unknown) {
  const batch = createMessageBatch("heydovo-local-email-events", [
    { id: uuidv7(), timestamp: new Date(), attempts: 1, body },
  ]);
  const ctx = createExecutionContext();
  await worker.queue(batch, testEnv, ctx);
  await waitOnExecutionContext(ctx);
  const result = await getQueueResult(batch, ctx);
  return { acked: result.explicitAcks.length === 1, retried: result.retryMessages.length === 1 };
}

/** The shape Cloudflare documents (email-service/reference/event-subscriptions), made-up values. */
const emailEvent = (type: string, recipient: string, extra: Record<string, unknown> = {}) => ({
  type: `cf.email.sending.message.${type}`,
  source: { type: "email.sending", zoneId: "made-up-zone", domain: "heydovo.com" },
  payload: {
    eventId: uuidv7(),
    messageId: `<${uuidv7()}@heydovo.com>`,
    sender: "security@heydovo.com",
    recipient,
    terminal: true,
    ...extra,
  },
  metadata: {
    accountId: "made-up",
    eventSubscriptionId: "made-up",
    eventSchemaVersion: 1,
    eventTimestamp: new Date().toISOString(),
  },
});

describe("bounces and complaints from Email Service's event queue (D-130)", () => {
  async function seedPerson(email: string) {
    const userId = uuidv7();
    await sql("insert into users.users (id, status) values ($1, 'active')", [userId]);
    await sql(
      "insert into users.security_emails (id, user_id, email, role) values ($1, $2, $3, 'confirmed')",
      [uuidv7(), userId, email],
    );
    return userId;
  }
  const code = async (userId: string, address: string) =>
    await securityStub["sendSecurityCode"]?.(
      {
        userId,
        addressHash: await emailAddressHash(KEY_V1, address),
        addressKeyVersion: 1,
        purpose: "pin_reset",
        code: "246810",
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
        locale: "en",
        idempotencyKey: `email-code:${uuidv7()}`,
      },
      { correlationId: uuidv7() },
    );

  it("a hard bounce suppresses the address (hash only): no email is sent to it again", async () => {
    const address = `bounced-${uuidv7()}@example.invalid`;
    const userId = await seedPerson(address);
    await expect(
      deliverEmailEvent(
        emailEvent("bounced", address, {
          bounce: { type: "hard", classification: "permanent_failure", reason: "made up" },
        }),
      ),
    ).resolves.toEqual({ acked: true, retried: false });
    const hash = await emailAddressHash(KEY_V1, address);
    expect(
      await sql("select reason from notify.email_suppressions where address_hash = $1", [hash]),
    ).toEqual([{ reason: "hard_bounce" }]);
    await expect(code(userId, address)).rejects.toMatchObject({ code: "UNAVAILABLE" });
    expect(await count("notify.notification_log", "recipient_id = $1", [userId])).toBe(0);
    expect(JSON.stringify(await sql("select * from notify.email_suppressions"))).not.toMatch(
      /example\.invalid/,
    );
  });

  it("a complaint suppresses; a soft bounce and a delivery do not", async () => {
    const complained = `complained-${uuidv7()}@example.invalid`;
    const soft = `soft-${uuidv7()}@example.invalid`;
    await deliverEmailEvent(emailEvent("complained", complained, { complaint: { type: "abuse" } }));
    await deliverEmailEvent(emailEvent("bounced", soft, { bounce: { type: "soft" } }));
    await deliverEmailEvent(emailEvent("delivered", soft));
    const hashes = [
      await emailAddressHash(KEY_V1, complained),
      await emailAddressHash(KEY_V1, soft),
    ];
    expect(
      await sql(
        "select reason from notify.email_suppressions where address_hash = any($1) order by reason",
        [hashes],
      ),
    ).toEqual([{ reason: "complaint" }]);
    const userId = await seedPerson(soft);
    await expect(code(userId, soft)).resolves.toEqual({ sent: true });
  });

  it("our own events never arrive this way: anything not an Email Sending event is dead-lettered", async () => {
    const event = envelope(EVENTS["pin.reset"], { userId: uuidv7() });
    await expect(deliverEmailEvent(event)).resolves.toEqual({ acked: false, retried: true });
  });
});

describe("the PIN-reset email (pin.reset)", () => {
  it("flag on through the real Worker: fails closed while auth-security's links are a stand-in", async () => {
    const event = envelope(EVENTS["pin.reset"], { userId: uuidv7() });
    const on = { ...testEnv, PIN_RESET_EMAIL: "on" };
    // A person with no confirmed address is done before any link is asked for; give them one.
    const userId = (event.data as { userId: string }).userId;
    await sql("insert into users.users (id, status) values ($1, 'active')", [userId]);
    await sql(
      "insert into users.security_emails (id, user_id, email, role) values ($1, $2, $3, 'confirmed')",
      [uuidv7(), userId, `reset-${uuidv7()}@example.invalid`],
    );
    await expect(deliver(event, on)).resolves.toEqual({ acked: false, retried: true });
    expect(await count("notify.notification_log", "recipient_id = $1", [userId])).toBe(0);
  });

  it("flag off: acknowledged, nothing asked or sent", async () => {
    const event = envelope(EVENTS["pin.reset"], { userId: uuidv7() });
    await expect(deliver(event)).resolves.toEqual({ acked: true, retried: false });
  });
});

/**
 * The handlers on the real database, the real Email Service (local mode), the real user-service and
 * vendor-service Workers, with labelled stand-ins for the two things that cannot run here:
 * - auth-security's action tokens and `not_me` link: it has no entrypoint for this Worker yet (an
 *   allow-list row the owner approves; CLAUDE.md, Open), so its real Worker cannot be bound;
 * - the browser's push service: a real one (FCM, Mozilla, Apple) takes only a subscription a real
 *   browser made. The stand-in answers like one (201, or 410 for a gone subscription) and records
 *   the request; the request itself (RFC 8291/8292) is built by the real code with a made-up
 *   VAPID key pair made here (never the owner's keys).
 */
describe("the handlers on the real stack, with auth-security and a push service standing in", () => {
  const pushed: Request[] = [];
  let pushStatus = 201;

  async function realHandlers(flags: { pinResetEmail?: boolean; readyPrompts?: boolean }) {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
      "sign",
    ])) as CryptoKeyPair;
    const b64 = (buffer: ArrayBuffer) =>
      btoa(String.fromCharCode(...new Uint8Array(buffer)))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "");
    const issued: string[] = [];
    return {
      issued,
      handlers: createHandlers({
        flags: {
          newOrderAlerts: true,
          pinResetEmail: flags.pinResetEmail ?? false,
          readyPrompts: flags.readyPrompts ?? false,
        },
        store: postgresStore(hyperdriveConnect(testEnv.HYPERDRIVE)),
        now: () => Date.now(),
        logger: (correlationId) =>
          createLogger({ service: "notification-service", correlationId, level: "error" }),
        hasher: emailHasherFromConfig({ EMAIL_HASH_KEY_V1: KEY_V1 }),
        mailer: cloudflareMailer(testEnv.EMAIL),
        addresses: userServiceAddressBook(testEnv.USER_SERVICE as unknown as RpcStub),
        recipients: vendorAlertRecipients(testEnv.VENDOR_SERVICE as unknown as RpcStub),
        // Stand-in: auth-security (see above). A made-up token per request, its actions recorded.
        actions: {
          issue: (request) => {
            issued.push(request.actions.join("+"));
            return Promise.resolve({ buttonToken: `tok${uuidv7().replaceAll("-", "")}` });
          },
        },
        links: {
          create: () => Promise.resolve({ url: `https://staging.heydovo.com/l/${uuidv7()}` }),
        },
        push: webPushSender(
          {
            publicKey: b64((await crypto.subtle.exportKey("raw", pair.publicKey)) as ArrayBuffer),
            privateKey: b64(
              (await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
            ),
            subject: "mailto:ops@example.invalid",
          },
          (request) => {
            pushed.push(request);
            return Promise.resolve(new Response(null, { status: pushStatus }));
          },
        ),
      }),
    };
  }

  it("pin.reset: one email to the confirmed address with the not_me link, once per event", async () => {
    const { handlers } = await realHandlers({ pinResetEmail: true });
    const userId = uuidv7();
    await sql("insert into users.users (id, status) values ($1, 'active')", [userId]);
    await sql(
      "insert into users.security_emails (id, user_id, email, role) values ($1, $2, $3, 'confirmed')",
      [uuidv7(), userId, `reset-${uuidv7()}@example.invalid`],
    );
    const event = envelope(EVENTS["pin.reset"], { userId });
    await expect(handlers.handleEvent(event)).resolves.toBe("processed");
    await expect(handlers.handleEvent(event)).resolves.toBe("duplicate");
    expect(
      await sql(
        "select status, template_key, channel from notify.notification_log where recipient_id = $1",
        [userId],
      ),
    ).toEqual([{ status: "sent", template_key: "email.pin_reset", channel: "email" }]);
    // No address on file: nothing sent, the event is done.
    const nobody = uuidv7();
    await sql("insert into users.users (id, status) values ($1, 'active')", [nobody]);
    await expect(
      handlers.handleEvent(envelope(EVENTS["pin.reset"], { userId: nobody })),
    ).resolves.toBe("processed");
    expect(await count("notify.notification_log", "recipient_id = $1", [nobody])).toBe(0);
  });

  it("order.confirmed pushes the alerted staff's portals; a gone subscription is forgotten", async () => {
    const { handlers } = await realHandlers({});
    const v = await seedVendor();
    await sql(
      "insert into notify.push_subscriptions (id, vendor_id, staff_id, endpoint, p256dh, auth, created_at) values ($1, $2, $3, $4, $5, $6, now())",
      [
        uuidv7(),
        v.vendorId,
        v.owner,
        `https://push.example.invalid/send/${uuidv7()}`,
        // A real P-256 point is needed for the encryption: the browser's key, made here.
        await (async () => {
          const ua = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
            "deriveBits",
          ])) as CryptoKeyPair;
          const raw = new Uint8Array(
            (await crypto.subtle.exportKey("raw", ua.publicKey)) as ArrayBuffer,
          );
          return btoa(String.fromCharCode(...raw))
            .replaceAll("+", "-")
            .replaceAll("/", "_")
            .replaceAll("=", "");
        })(),
        "Q".repeat(22),
      ],
    );
    pushed.length = 0;
    pushStatus = 410;
    await expect(handlers.handleEvent(orderConfirmed(v.here, v.vendorId))).resolves.toBe(
      "processed",
    );
    expect(pushed).toHaveLength(1);
    const request = pushed[0];
    expect(request?.headers.get("content-encoding")).toBe("aes128gcm");
    expect(request?.headers.get("authorization")).toMatch(/^vapid t=[\w-]+\.[\w-]+\.[\w-]+, k=B/);
    expect(await count("notify.push_subscriptions", "staff_id = $1", [v.owner])).toBe(0);
    pushStatus = 201;
  });

  it("order.accepted on a pickup order: one Mark ready text per alerted person, once; delivery waits for the link", async () => {
    const { handlers, issued } = await realHandlers({ readyPrompts: true });
    const v = await seedVendor();
    const pickup = orderConfirmed(v.here, v.vendorId);
    (pickup.data as { fulfilment: string }).fulfilment = "pickup";
    const orderId = (pickup.data as { orderId: string }).orderId;
    await expect(handlers.handleEvent(pickup)).resolves.toBe("processed");
    const accepted = envelope(EVENTS["order.accepted"], {
      orderId,
      ref: "D4821",
      vendorId: v.vendorId,
    });
    await expect(handlers.handleEvent(accepted)).resolves.toBe("processed");
    await expect(handlers.handleEvent(accepted)).resolves.toBe("duplicate");
    const prompts = await sql(
      "select envelope->'data' as data from notify.outbox where envelope->'data'->>'templateKey' = 'vendor.accepted_ready_prompt' and envelope->'data'->'templateVars'->>'ref' = 'D4821' and created_at > now() - interval '1 minute'",
    );
    expect(prompts).toHaveLength(2);
    for (const { data } of prompts as { data: { buttons: { id: string }[]; text: string } }[]) {
      expect(data.buttons.map((b) => b.id.replace(/^va:[\w-]+:/, ""))).toEqual(["ready"]);
      expect(data.text).toMatch(/just tell me/);
    }
    expect(issued.filter((a) => a === "ready")).toHaveLength(2);

    // A delivery order: no prompt (its text must carry the ready link; CLAUDE.md, Open).
    const delivery = orderConfirmed(v.here, v.vendorId);
    await handlers.handleEvent(delivery);
    const deliveryId = (delivery.data as { orderId: string }).orderId;
    await handlers.handleEvent(
      envelope(EVENTS["order.accepted"], {
        orderId: deliveryId,
        ref: "D4821",
        vendorId: v.vendorId,
      }),
    );
    expect(
      await sql("select ready_prompted_at from notify.vendor_alerts where order_id = $1", [
        deliveryId,
      ]),
    ).toEqual([{ ready_prompted_at: null }]);
    await sql("delete from notify.outbox");
  });
});
