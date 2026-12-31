import { execFileSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";

import type { Person } from "./stack";

/**
 * Seeds for e2e-real, on the real test database and the real Supabase Auth (global-setup.ts):
 * a sign-in made through GoTrue's admin API (as vendor-service's integration suite makes them),
 * its authenticator factor and the store rows as the image's superuser (no service method creates
 * an approved store or a verified factor without staff and the person's phone), and the two rows
 * auth-security keeps from vendor-service's events (staff index, status cache). Every value is
 * made up, on the reserved example domain.
 */

export function uuidv7(): string {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function sql(query: string): string {
  const container = process.env["E2E_REAL_DB_CONTAINER"];
  if (container === undefined) throw new Error("no test database");
  return execFileSync(
    "docker",
    [
      "exec",
      "-i",
      container,
      "psql",
      "-U",
      "supabase_admin",
      "-d",
      "postgres",
      "-X",
      "-q",
      "-At",
      "-v",
      "ON_ERROR_STOP=1",
    ],
    { input: query, encoding: "utf8", stdio: "pipe" },
  ).trim();
}

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const base32Secret = () => Array.from({ length: 32 }, () => BASE32[randomInt(32)]).join("");

export interface SeedOptions {
  storeName?: string;
  status?: "approved" | "under_review" | "paused" | "applied" | "rejected";
  /** False: the person has no authenticator (only an AAL1 sign-in is possible). */
  factor?: boolean;
  /** The store's kind and one category (which portal it gets, src/lib/setup.ts). */
  kind?: "product" | "service";
  category?: string;
  /** The timezone its days are cut in (D-220). */
  timezone?: string;
  /**
   * An applicant whose token does not carry the store yet (D-023): the store and its owner row,
   * but no `vendor_ids` on the sign-in and no staff index row, so only the applicant routes work.
   */
  applicant?: boolean;
}

export async function seedVendorPerson({
  storeName = "Corner Market",
  status = "approved",
  factor = true,
  kind = "product",
  category = "groceries",
  timezone = "America/Winnipeg",
  applicant = false,
}: SeedOptions = {}): Promise<Person> {
  const admin = process.env["E2E_REAL_AUTH_ADMIN"];
  const token = process.env["E2E_REAL_AUTH_TOKEN"];
  if (admin === undefined || token === undefined) throw new Error("no Supabase Auth");
  const vendorId = uuidv7();
  const email = `owner-${randomBytes(4).toString("hex")}@example.com`;
  const password = randomBytes(18).toString("base64url");
  const res = await fetch(`${admin}/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      ...(applicant ? {} : { app_metadata: { vendor_ids: [vendorId], vendor_role: "owner" } }),
    }),
  });
  if (!res.ok)
    throw new Error(`creating a test sign-in answered ${String(res.status)} ${await res.text()}`);
  const userId = ((await res.json()) as { id: string }).id;
  const secret = factor ? base32Secret() : undefined;
  const staffId = uuidv7();
  const locationId = uuidv7();
  const name = storeName.replace(/'/g, "''");
  sql(`
    insert into vendors.vendors (id, kind, legal_name, display_name, status, status_reason, closed_at)
      values ('${vendorId}', '${kind}', '${name} Inc.', '${name}', '${status}',
              ${status === "paused" ? "'review'" : "null"}, null);
    insert into vendors.vendor_categories (vendor_id, category) values ('${vendorId}', '${category}');
    insert into vendors.vendor_locations (id, vendor_id, line1, line2, city, province, postal_code,
      geom, timezone, pickup_enabled, delivery_enabled, delivery_radius_m)
      values ('${locationId}', '${vendorId}', '1 Main St', null, 'Winnipeg', 'MB', 'R3C 1A1',
              'SRID=4326;POINT(-97.1384 49.9041)', '${timezone}', true, true, 8000);
    insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role, location_ids)
      values ('${staffId}', '${vendorId}', '${userId}', 'owner', '{}');
    ${
      applicant
        ? ""
        : `insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role, location_ids)
             values ('${userId}', '${vendorId}', '${staffId}', 'owner', '{}');`
    }
    insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
      values ('${vendorId}', '${status}', now(), '${uuidv7()}');
    ${
      secret === undefined
        ? ""
        : `insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
             values ('${uuidv7()}', '${userId}', 'Authenticator', 'totp', 'verified', now(), now(), '${secret}');`
    }
  `);
  return { email, password, secret, userId, vendorId, locationId };
}

/**
 * Another person on a store's team (owner, manager or staff) at the given locations: a sign-in
 * with an authenticator and the two staff rows (vendor-service's and auth-security's index), as
 * vendor-service's team events would write them.
 */
export async function seedTeamMember(
  vendorId: string,
  role: "manager" | "staff",
  locationIds: readonly string[],
): Promise<Person> {
  const admin = process.env["E2E_REAL_AUTH_ADMIN"];
  const token = process.env["E2E_REAL_AUTH_TOKEN"];
  if (admin === undefined || token === undefined) throw new Error("no Supabase Auth");
  const email = `${role}-${randomBytes(4).toString("hex")}@example.com`;
  const password = randomBytes(18).toString("base64url");
  const res = await fetch(`${admin}/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      email,
      password,
      email_confirm: true,
      app_metadata: { vendor_ids: [vendorId], vendor_role: role },
    }),
  });
  if (!res.ok)
    throw new Error(`creating a test sign-in answered ${String(res.status)} ${await res.text()}`);
  const userId = ((await res.json()) as { id: string }).id;
  const secret = base32Secret();
  const staffId = uuidv7();
  const locations = `{${locationIds.join(",")}}`;
  sql(`
    insert into vendors.vendor_staff (id, vendor_id, auth_user_id, role, location_ids)
      values ('${staffId}', '${vendorId}', '${userId}', '${role}', '${locations}');
    insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role, location_ids)
      values ('${userId}', '${vendorId}', '${staffId}', '${role}', '${locations}');
    insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
      values ('${uuidv7()}', '${userId}', 'Authenticator', 'totp', 'verified', now(), now(), '${secret}');
  `);
  return { email, password, secret, userId, vendorId };
}

/** A second location of a store (a staff member's place elsewhere). */
export function seedLocation(vendorId: string): string {
  const id = uuidv7();
  sql(`insert into vendors.vendor_locations (id, vendor_id, line1, line2, city, province,
         postal_code, geom, timezone, pickup_enabled, delivery_enabled, delivery_radius_m)
       values ('${id}', '${vendorId}', '9 Side St', null, 'Winnipeg', 'MB', 'R3C 1A2',
               'SRID=4326;POINT(-97.1400 49.9050)', 'America/Winnipeg', true, true, 8000);`);
  return id;
}

/**
 * The store's address as the order's pickup snapshot (0029 `pickup_address`): order-booking writes
 * it on every order and reads it back as a required Address, so an order without it cannot be listed.
 */
const PICKUP_ADDRESS = JSON.stringify({
  line1: "1 Main St",
  city: "Winnipeg",
  province: "MB",
  postalCode: "R3C 1A1",
  country: "CA",
});

export interface SeededOrder {
  orderId: string;
  ref: string;
}

/**
 * A paid order waiting for the store (CONFIRMED, an hour to accept), as order-booking writes one
 * after the customer's payment: two lines, totals that hold 0029's checks, no customer data
 * beyond a made-up user id. Pickup has no delivery fee (0029 `orders_pickup_fee`).
 */
export function seedOrder(
  vendorId: string,
  locationId: string,
  fulfilment: "pickup" | "delivery" = "pickup",
): SeededOrder {
  const orderId = uuidv7();
  const ref = `D${String(randomInt(100_000, 999_999))}`;
  const items = 2 * 899 + 1250;
  const delivery = fulfilment === "delivery" ? 799 : 0;
  const deliveryTax = fulfilment === "delivery" ? 96 : 0;
  const feesTax = 30 + deliveryTax;
  const total = items + feesTax + delivery + 250;
  sql(`
    insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment,
      status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
      delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province,
      summary_hash, summary_shown_at, payment_plan, pickup_address, accept_deadline,
      idempotency_key, correlation_id, created_at, updated_at)
    values ('${orderId}', '${ref}', '${uuidv7()}', '${vendorId}', 'Test store', '${locationId}',
      '${fulfilment}', 'CONFIRMED', ${String(items)}, 0, ${String(feesTax)}, ${String(feesTax)},
      ${String(delivery)}, ${String(deliveryTax)}, 250, ${String(total)}, 500, 'MB',
      '${"a".repeat(64)}', now(), '{"walletCents":0,"linkCents":${String(total)}}',
      '${PICKUP_ADDRESS}', now() + interval '1 hour', 'e2e-${orderId}', '${uuidv7()}', now(), now());
    insert into orders.order_items (order_id, position, id, product_id, name_snapshot, qty,
      unit_price_cents, tax_category, tax_cents, status)
    values ('${orderId}', 0, '${uuidv7()}', '${uuidv7()}', 'Palm oil 1L', 2, 899, 'grocery', 0, 'ok'),
      ('${orderId}', 1, '${uuidv7()}', '${uuidv7()}', 'Puna yam', 1, 1250, 'grocery', 0, 'ok');
  `);
  return { orderId, ref };
}

/** Move a seeded order on, as order-booking would have (a list needs orders at every step). */
export function setOrderStatus(orderId: string, status: "PREPARING" | "COLLECTED"): void {
  sql(
    `update orders.orders set status = '${status}', accept_deadline = null where id = '${orderId}'`,
  );
}

/** Open every day from midnight to midnight (closes 23:59, D-191), whatever hour the tests run. */
export function seedHours(locationId: string): void {
  sql(`insert into vendors.vendor_hours (location_id, weekday, opens, closes)
         select '${locationId}', d, '00:00', '23:59' from generate_series(0, 6) d;`);
}

export interface SaleOptions {
  /** When it was charged (UTC); now when left out. */
  at?: string;
  /** Tax the store collected on it. */
  taxCents?: number;
  /** An open dispute at the customer's bank. */
  disputeCents?: number;
}

/** A charged order in the wallet, as a capture leaves it: what the store's figures add up. */
export function seedSale(
  vendorId: string,
  salesCents: number,
  commissionCents: number,
  { at, taxCents = 0, disputeCents }: SaleOptions = {},
): void {
  const [hold, user, order] = [uuidv7(), uuidv7(), uuidv7()];
  const total = String(salesCents + taxCents + 250);
  sql(`insert into wallet.holds (id, user_id, ref_type, ref_id, part, kind, held_cents, amount_cents,
         status, vendor_id, captured_cents, items_subtotal_cents, vendor_tax_cents, commission_cents,
         captured_at)
       values ('${hold}', '${user}', 'order', '${order}', 'order', 'link', ${total}, ${total},
         'captured', '${vendorId}', ${total}, ${String(salesCents)},
         ${String(taxCents)}, ${String(commissionCents)}, ${at === undefined ? "now()" : `'${at}'`});
       ${
         disputeCents === undefined
           ? ""
           : `insert into wallet.chargebacks (id, dispute_id, hold_id, user_id, ref_type, ref_id,
                vendor_id, amount_cents, status, evidence_due_at)
              values ('${uuidv7()}', 'dp_${hold.replaceAll("-", "")}', '${hold}', '${user}', 'order',
                '${order}', '${vendorId}', ${String(disputeCents)}, 'open', now() + interval '7 days');`
       }`);
}

/** One posting on the store's account in the ledger; the wallet owes it what is below zero. */
function seedLedger(vendorId: string, kind: "capture" | "refund", cents: number, at: string): void {
  const id = uuidv7();
  sql(`begin;
       insert into wallet.ledger_transactions (id, kind, entry_key, created_at)
         values ('${id}', '${kind}', 'e2e:${id}', ${at});
       insert into wallet.ledger_entries (transaction_id, account, amount_cents)
         values ('${id}', 'vendor_payable:${vendorId}', ${String(cents)}),
                ('${id}', 'stripe_clearing', ${String(-cents)});
       commit;`);
}

/** What the wallet owes the store, before any refund seeded below. */
export function seedOwed(vendorId: string, cents: number): void {
  seedLedger(vendorId, "capture", -cents, "now()");
}

/** What a refund made at `at` (UTC) took off the store's credit, tax included (D-220). */
export function seedRefund(vendorId: string, cents: number, at: string): void {
  seedLedger(vendorId, "refund", cents, `'${at}'`);
}

/** One payout for these days, as the wallet's weekly run leaves it; `sentAt` only once sent. */
export function seedPayout(
  vendorId: string,
  { from, to }: { from: string; to: string },
  amountCents: number,
  status: { sentAt: string } | "pending" | "failed",
): void {
  const id = uuidv7();
  const sent = typeof status === "object";
  sql(`insert into wallet.payouts (id, vendor_id, period_from, period_to, amount_cents, status,
         stripe_transfer_id, sent_at)
       values ('${id}', '${vendorId}', '${from}', '${to}', ${String(amountCents)},
         '${sent ? "sent" : status}', ${sent ? `'tr_${id.replaceAll("-", "")}'` : "null"},
         ${sent ? `'${status.sentAt}'` : "null"});`);
}

/** The store has begun at Stripe: an account of its own, which no key here can read. */
export function seedStripeAccount(vendorId: string): void {
  sql(`insert into wallet.connect_accounts (vendor_id, stripe_account_id)
       values ('${vendorId}', 'acct_${randomBytes(8).toString("hex")}')`);
}

/** When the store applied: how far back its months go. */
export function setStoreSince(vendorId: string, at: string): void {
  sql(`update vendors.vendors set created_at = '${at}' where id = '${vendorId}'`);
}

/** Pause or resume by text, as vendor-service leaves it: the portal hears nothing of it. */
export function setPausedByText(locationId: string, paused: boolean): void {
  sql(`update vendors.vendor_locations set paused = ${String(paused)},
         paused_at = ${paused ? "now()" : "null"} where id = '${locationId}'`);
}

/** The store's status as Hey Dovo's staff set it. */
export function setStoreStatus(vendorId: string, status: "approved" | "paused"): void {
  sql(`update vendors.vendors set status = '${status}' where id = '${vendorId}'`);
}

/** Whether vendor-service has the location paused. */
export const isPaused = (locationId: string): boolean =>
  sql(`select paused from vendors.vendor_locations where id = '${locationId}'`) === "t";

/** The order's status and whether it holds a pickup code's hash, as order-booking left them. */
export function orderRow(orderId: string): { status: string; hasCode: boolean } {
  const [status = "", code = ""] = sql(
    `select status, pickup_code_hash is not null from orders.orders where id = '${orderId}'`,
  ).split("|");
  return { status, hasCode: code === "t" };
}

/**
 * The pickup code a customer would read at the counter. order-booking texts the code only in
 * `order.ready` (no queue consumer runs here), so the test sets a known code's hash in its place,
 * computed as order-booking does (src/pickup.ts: SHA-256 of `pickup:<orderId>:<code>`).
 */
export function setPickupCode(orderId: string, code: string): void {
  sql(`update orders.orders set pickup_code_hash =
         encode(sha256(convert_to('pickup:${orderId}:${code}', 'UTF8')), 'hex')
       where id = '${orderId}' and status = 'READY_FOR_PICKUP'`);
}

/**
 * An applicant (D-023): a verified email and an authenticator, and no store yet, so the gateway
 * takes the session only on the three sign-up routes (apply, getApplication, the upload link).
 */
export async function seedApplicant(): Promise<Person> {
  const admin = process.env["E2E_REAL_AUTH_ADMIN"];
  const token = process.env["E2E_REAL_AUTH_TOKEN"];
  if (admin === undefined || token === undefined) throw new Error("no Supabase Auth");
  const email = `applicant-${randomBytes(4).toString("hex")}@example.com`;
  const password = randomBytes(18).toString("base64url");
  const res = await fetch(`${admin}/admin/users`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ email, password, email_confirm: true }),
  });
  if (!res.ok)
    throw new Error(`creating a test sign-in answered ${String(res.status)} ${await res.text()}`);
  const userId = ((await res.json()) as { id: string }).id;
  const secret = base32Secret();
  sql(`insert into auth.mfa_factors (id, user_id, friendly_name, factor_type, status, created_at, updated_at, secret)
         values ('${uuidv7()}', '${userId}', 'Authenticator', 'totp', 'verified', now(), now(), '${secret}');`);
  return { email, password, secret, userId, vendorId: "" };
}

/** The newest sign-up code Supabase Auth "emailed" this address (global-setup's Send Email hook). */
export function emailedCode(email: string): string | undefined {
  if (!/^[a-z0-9.@-]+$/.test(email)) throw new Error("not a test address");
  const code = sql(
    `select token from public.e2e_sent_emails where email = '${email}' and kind = 'signup'
       order by id desc limit 1;`,
  );
  return code === "" ? undefined : code;
}

/** How many emails this address was sent. */
export function emailsSent(email: string): number {
  if (!/^[a-z0-9.@-]+$/.test(email)) throw new Error("not a test address");
  return Number(sql(`select count(*) from public.e2e_sent_emails where email = '${email}';`));
}

const text = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/** A listing with every optional field filled in, as a bulk import or an earlier form left it. */
export function seedProduct(
  vendorId: string,
  locationId: string,
  name: string,
  { priceCents = 1299, inStock = true, active = true } = {},
): string {
  const id = uuidv7();
  sql(`insert into catalogue.products (id, vendor_id, location_id, name, description, category,
         brand, size_label, unit, price_cents, sale_price_cents, tax_category, in_stock, stock_qty,
         active)
       values ('${id}', '${vendorId}', '${locationId}', ${text(name)}, 'Cold pressed, deep red.',
               'groceries', 'Zomi', '1 L', 'bottle', ${String(priceCents)},
               ${String(priceCents - 200)}, 'grocery', ${String(inStock)}, 12, ${String(active)});`);
  return id;
}

/** What the store sells by this name, as Postgres holds it: one object a row, `null` for none. */
export const productRows = (vendorId: string, name: string): Record<string, unknown>[] =>
  JSON.parse(
    sql(`select coalesce(json_agg(to_jsonb(p) - 'search_tsv'), '[]') from catalogue.products p
         where vendor_id = '${vendorId}' and name = ${text(name)};`),
  ) as Record<string, unknown>[];

export const serviceRows = (vendorId: string, name: string): Record<string, unknown>[] =>
  JSON.parse(
    sql(`select coalesce(json_agg(to_jsonb(s) - 'search_tsv'), '[]')
         from catalogue.services_offered s
         where vendor_id = '${vendorId}' and name = ${text(name)};`),
  ) as Record<string, unknown>[];
