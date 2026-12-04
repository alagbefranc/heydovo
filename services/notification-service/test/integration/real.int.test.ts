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

import { emailAddressHash } from "../../src/email-hash";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { vendorAlertRecipients } from "../../src/vendor-service";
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
