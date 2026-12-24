import { EVENTS } from "@heydovo/contracts";
import type { RpcStub } from "@heydovo/sdk";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { afterAll, beforeAll } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import type { Deps, Flags } from "../../src/deps";
import { emailHasherFromConfig } from "../../src/email-hash";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { cloudflareMailer } from "../../src/mailer";
import { userServiceAddressBook } from "../../src/user-service";
import { vendorAlertRecipients } from "../../src/vendor-service";
import { envelope } from "../helpers";

/** What the real-dependency tests share: the database as an administrator sees it, made-up vendors
 * and orders, and the Worker's queue handler or its handlers on the real stack. */

type TestEnv = Env & { ADMIN_DB_URL: string; EMAIL_HASH_KEY_V1: string };
export const testEnv = env as unknown as TestEnv;
export const KEY_V1 = testEnv.EMAIL_HASH_KEY_V1;
const admin = new Client({ connectionString: testEnv.ADMIN_DB_URL });
admin.on("error", () => undefined);

beforeAll(async () => {
  await admin.connect();
});
afterAll(async () => {
  await admin.end();
});

export const sql = async (
  text: string,
  values: unknown[] = [],
): Promise<Record<string, unknown>[]> =>
  (await admin.query<Record<string, unknown>>(text, values)).rows;
export const count = async (table: string, where: string, values: unknown[]) =>
  Number((await sql(`select count(*)::int as n from ${table} where ${where}`, values))[0]?.["n"]);

/** An approved vendor with one location, its owner, a manager there, one elsewhere and a staff. */
export async function seedVendor() {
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

export function orderConfirmed(locationId: string, vendorId: string) {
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

export const INBOX = "heydovo-local-notification-service";
/** auth-security's private lane (D-058): not consumed yet, so only a test delivers from it. */
export const FROM_AUTH_SECURITY = `${INBOX}-from-auth-security`;

/** One message through the Worker's real queue handler; its ack or retry, after the publisher. */
export async function deliver(body: unknown, workerEnv: object = testEnv, queue = INBOX) {
  const batch = createMessageBatch(queue, [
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

/**
 * The handlers' dependencies on the real stack, with a stand-in for auth-security: it has no
 * entrypoint for this Worker yet (an allow-list row the owner approves; CLAUDE.md, Open), so its
 * real Worker cannot be bound. It gives a made-up token per request and keeps what it was asked.
 */
export function realDeps(flags: Partial<Flags>, overrides: Partial<Deps> = {}) {
  const issued: string[] = [];
  const deps: Deps = {
    flags: { newOrderAlerts: true, pinResetEmail: false, readyPrompts: false, ...flags },
    store: postgresStore(hyperdriveConnect(testEnv.HYPERDRIVE)),
    now: () => Date.now(),
    logger: (correlationId) =>
      createLogger({ service: "notification-service", correlationId, level: "error" }),
    hasher: emailHasherFromConfig({ EMAIL_HASH_KEY_V1: KEY_V1 }),
    mailer: cloudflareMailer(testEnv.EMAIL),
    addresses: userServiceAddressBook(testEnv.USER_SERVICE as unknown as RpcStub),
    recipients: vendorAlertRecipients(testEnv.VENDOR_SERVICE as unknown as RpcStub),
    actions: {
      issue: (request) => {
        issued.push(request.actions.join("+"));
        return Promise.resolve({ buttonToken: `tok${uuidv7().replaceAll("-", "")}` });
      },
    },
    links: {
      create: () => Promise.resolve({ url: `https://staging.heydovo.com/l/${uuidv7()}` }),
    },
    push: undefined,
    ...overrides,
  };
  return { deps, issued };
}
