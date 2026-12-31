import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { TestProject } from "vitest/node";

import {
  stripeOutbound,
  stripeTestKey,
} from "../../../order-booking-service/test/bindings/stripe-gate";
import { cancelIntents, unrecorded } from "./stripe-cleanup";

/**
 * The real stack for test/integration (no fakes, D-126), as catalogue-quotes-service's:
 * - a throwaway Supabase Postgres in Docker (the image scripts/db-test.sh pins) with every
 *   migration, so messaging-gateway's relay keeps its budgets and kill switch as
 *   `svc_messaging_app` under RLS;
 * - messaging-gateway's real Worker, bundled by Wrangler (dry run, no Cloudflare credentials),
 *   run beside this one behind the real MESSAGING_GATEWAY binding (AgentOrchestratorRelayApi).
 *   Nothing consumes its outbound queue and its outbound fetch reaches only Telnyx's inference
 *   endpoint (vitest.integration.config.ts), so no text or call can be sent;
 * - catalogue-quotes-service, vendor-service and order-booking-service as their real Workers
 *   behind CATALOGUE and ORDER_BOOKING, and user-service and auth-security-service behind
 *   USER_SERVICE and AUTH_SECURITY, each as its own role, with one store, one listing, one confirmed
 *   order and one shown pickup draft seeded as those services would have written them;
 *   wallet-payments-service behind order-booking's WALLET (links on our pay page, Stripe's test
 *   mode only with a test key, vitest.integration.config.ts); and this Worker's own
 *   `svc_agent_app` (agent schema, RLS).
 * The model is real only when TELNYX_STAGING_KEY_FILE names a file holding the staging key (read
 * in Node, never printed, never passed to the tests); otherwise the model tests are skipped with
 * the reason. Without Docker everything is skipped with the reason; in CI that is a failure.
 */

declare module "vitest" {
  interface ProvidedContext {
    integration: Integration;
  }
}

export type Integration =
  | { skip: string }
  | {
      skip?: undefined;
      messagingDb: string;
      gatewayScript: string;
      /** This Worker's own database role, and its real peers (catalogue, vendor, orders). */
      agentDb: string;
      peers: Record<
        "catalogue" | "vendor" | "orders" | "users" | "auth" | "delivery" | "wallet",
        { db: string; script: string }
      >;
      seed: Seed;
      /** Why delivery-service has no Uber Direct test app (UBER_DIRECT_TEST_APP_FILE unset or missing). */
      uberSkip?: string;
      /** For the kill-switch control in vitest.integration.config.ts (Node side only). */
      control: { bin: string; port: string; password: string };
      /** Why the live-model tests are skipped, or undefined when the staging key is there. */
      liveSkip?: string;
      /** A file the Node side counts Telnyx inference calls in. */
      counter: string;
      /**
       * A file the Node side records, one per line, the id of each PaymentIntent this run made in
       * Stripe's test mode (stripe-cleanup.ts), cancelled when the run ends.
       */
      stripeIntents: string;
    };

/** What the tests read back: a store at Winnipeg with one listing, and one confirmed order. */
export interface Seed {
  vendorId: string;
  locationId: string;
  productId: string;
  userId: string;
  orderId: string;
  orderRef: string;
  orderTotalCents: number;
  /** A pickup draft whose summary was shown (SUMMARY_SHOWN), for markSummaryShown. */
  draftId: string;
  draftHash: string;
  /** A pending user (+16135550176) with a first name and a saved address: ready for the setup link. */
  readyUserId: string;
  /** A verified, active customer (+16135550178) with a default address near the store. */
  shopperId: string;
  /** Another verified customer (+16135550191), as the shopper; summary-changed.test.ts only. */
  payerId: string;
  /** A trade (service vendor) with one service and one free slot two days ahead. */
  tradeId: string;
  tradeServiceId: string;
  tradeLocationId: string;
  /** The shopper's booking B4823 with Fix-It, paid by link (BOOKED). */
  bookingId: string;
  /** The shopper's booking B4824, its link texted and not paid (AWAITING_PAYMENT). */
  unpaidBookingId: string;
  /** The shopper's booking B4828, the pro on the way (ON_THE_WAY): its track link, a late cancel (D-188). */
  onTheWayBookingId: string;
  /** The shopper's booking B4829, the work started (STARTED): no cancel, a dispute (D-185). */
  startedBookingId: string;
  /** The shopper's booking B4830, a $180 final price waiting (FINAL_QUOTE_PENDING, D-184). */
  quotedBookingId: string;
  /** The shopper's pickup order P4825, failed by its payment link (FAILED; payment.failed, D-158). */
  failedOrderId: string;
  /** The shopper's pickup order P4826, its link texted and not paid (AWAITING_PAYMENT). */
  awaitingOrderId: string;
  /** The shopper's pickup order P4831 at Corner Store (READY_FOR_PICKUP; order.ready, D-250). */
  pickupOrderId: string;
  /** The shopper's delivery order D4832 at Corner Store, ready with no driver (READY; D-250). */
  noCourierOrderId: string;
  /**
   * A verified customer (+16135550192) living in Toronto, for the PIN notices only (D-158): no
   * other test asks auth-security for a link for them, so a `pin_reset` link is theirs alone.
   */
  noticeUserId: string;
  /**
   * A customer at the VERIFIED step (+16135550193) with a PIN, for the Vault (step 7c): their
   * `vault` links, and the offer after sign-up, which user-service still refuses (step 8).
   */
  vaultUserId: string;
  /** A customer (+16135550194) whose PIN is locked: the Vault stays closed (D-156 item 6). */
  lockedUserId: string;
  /**
   * A second store near the shopper with one listing ("Plantain chips"), for withdrawn.test.ts
   * only: its owner pauses it between the summary and the yes (VENDOR_CLOSED at the yes).
   */
  closingStoreId: string;
  closingLocationId: string;
}

const IMAGE =
  "supabase/postgres:17.12.0.002@sha256:0b64586fb84124b9070525a6528616594a1aa84a75d84cd4c3d43acc8de3ba92";
const here = dirname(fileURLToPath(import.meta.url));
const service = resolve(here, "../..");
const root = resolve(service, "../..");
const hex = (bytes: number) => randomBytes(bytes).toString("hex");
/** A UUIDv7, the contracts' id format (RFC 9562: 48-bit ms time, version 7, variant 10). */
function uuidv7(): string {
  const b = randomBytes(16);
  b.writeUIntBE(Date.now(), 0, 6);
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x70;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}
const LIMIT_MS = 600_000;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, { encoding: "utf8", stdio: "pipe", env, timeout: LIMIT_MS });
}

/**
 * Cancels the PaymentIntents this run made in Stripe's test mode, by those ids only, through
 * order-booking's gate: the test key only (`sk_test_`), the owner's test account and test mode
 * checked before any write, every answer `livemode: false`. The ids are the ones recorded at the
 * gate (`file`) and, in case the recorder missed any, the ones the wallet's own link rows name
 * (`walletIntents`). Without a key the wallet reached no Stripe and nothing is asked. Counts only
 * are printed, never an id or the key. A cancel that fails is reported and never fails the run (as
 * the wallet's own clean-up); an id the wallet made that the gate never recorded fails it (review
 * L1): the recorder is no longer on the wallet's outbound.
 */
async function cancelRunIntents(file: string, walletIntents: () => string[]): Promise<void> {
  const key = stripeTestKey(process.env);
  if (key === undefined) return;
  const recorded = existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
    : [];
  const missed = unrecorded(walletIntents(), recorded);
  const out = await cancelIntents([...recorded, ...missed], stripeOutbound(key));
  process.stdout.write(
    `\n[agent-orchestrator integration] Stripe test PaymentIntents this run made: ${String(out.made)}; ` +
      `cancelled ${String(out.cancelled)}, already closed ${String(out.left)}, failed ${String(out.failed)}\n`,
  );
  if (out.failed > 0) {
    process.stderr.write(
      `[agent-orchestrator integration] ${String(out.failed)} Stripe test PaymentIntent(s) could not be cancelled\n`,
    );
  }
  if (missed.length > 0) {
    throw new Error(
      `${String(missed.length)} Stripe test PaymentIntent(s) the wallet made were never recorded at the ` +
        "Stripe gate: the wallet's outbound in vitest.integration.config.ts must go through recordingIntents",
    );
  }
}

export default function setup(project: TestProject): () => Promise<void> {
  if (spawnSync("docker", ["info"], { stdio: "ignore" }).status !== 0) {
    if (process.env["CI"] !== undefined) throw new Error("Docker is not available in CI");
    project.provide("integration", { skip: "Docker is not available on this machine" });
    return () => Promise.resolve();
  }
  const container = `heydovo-agent-it-${hex(4)}`;
  const work = mkdtempSync(join(tmpdir(), "agent-it-"));
  const counter = join(work, "telnyx-calls");
  writeFileSync(counter, "");
  const stripeIntents = join(work, "stripe-payment-intents");
  writeFileSync(stripeIntents, "");
  // The PaymentIntents the wallet's link rows name, read as the image's superuser before the
  // database goes (set once the database is up).
  let walletIntents = (): string[] => [];
  const cleanup = () => {
    const calls = existsSync(counter)
      ? execFileSync("wc", ["-l", counter], { encoding: "utf8" }).trim().split(/\s+/)[0]
      : "0";
    // The count of real Telnyx inference calls this run made (the brief asks for it).
    process.stdout.write(
      `\n[agent-orchestrator integration] Telnyx inference calls: ${calls ?? "0"}\n`,
    );
    spawnSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    rmSync(work, { recursive: true, force: true });
  };
  try {
    const password = hex(16);
    docker(
      [
        "run",
        "-d",
        "--rm",
        "--name",
        container,
        "-e",
        "POSTGRES_PASSWORD",
        "-p",
        "127.0.0.1::5432",
        IMAGE,
      ],
      { ...process.env, POSTGRES_PASSWORD: password },
    );
    const port = docker(["port", container, "5432/tcp"]).trim().split("\n")[0]?.split(":").pop();
    if (port === undefined || port === "") throw new Error("no port for the test database");

    const bin = join(work, "bin");
    execFileSync("mkdir", ["-p", bin]);
    writeFileSync(
      join(bin, "psql"),
      `#!/bin/sh\nexec docker exec -i -e PGPASSWORD -e PGUSER -e PGDATABASE -e PGSSLMODE ` +
        `-e PGHOST=127.0.0.1 -e PGPORT=5432 ${container} psql "$@"\n`,
    );
    chmodSync(join(bin, "psql"), 0o755);
    const env = {
      ...process.env,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
      PGHOST: "127.0.0.1",
      PGPORT: port,
      PGUSER: "postgres",
      PGDATABASE: "postgres",
      PGPASSWORD: password,
      PGSSLMODE: "disable",
    };
    let ready = 0;
    for (let i = 0; i < 90 && ready < 3; i++) {
      const ok = spawnSync("psql", ["-X", "-q", "-c", "select 1"], { env, stdio: "ignore" });
      ready = ok.status === 0 ? ready + 1 : 0;
      if (ready < 3) execFileSync("sleep", ["2"]);
    }
    if (ready < 3) throw new Error("the test database did not start");

    execFileSync("sh", [join(root, "scripts/db-migrate.sh"), join(root, "infra/db/migrations")], {
      env,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });
    walletIntents = () =>
      execFileSync(
        "psql",
        [
          "-X",
          "-q",
          "-At",
          "-v",
          "ON_ERROR_STOP=1",
          "-c",
          "select payment_intent_id from wallet.payment_links where payment_intent_id is not null",
        ],
        { env: { ...env, PGUSER: "supabase_admin" }, encoding: "utf8", timeout: 60_000 },
      )
        .split("\n")
        .filter((line) => line !== "");
    const pw = {
      messaging: hex(16),
      agent: hex(16),
      catalogue: hex(16),
      vendor: hex(16),
      orders: hex(16),
      users: hex(16),
      auth: hex(16),
      delivery: hex(16),
      wallet: hex(16),
    };
    const appPassword = pw.messaging;
    const seed: Seed = {
      vendorId: uuidv7(),
      locationId: uuidv7(),
      productId: uuidv7(),
      userId: uuidv7(),
      orderId: uuidv7(),
      orderRef: "D4821",
      // 1299 items + 0 tax + 499 delivery + 250 service.
      orderTotalCents: 2048,
      draftId: uuidv7(),
      draftHash: "b".repeat(64),
      readyUserId: uuidv7(),
      shopperId: uuidv7(),
      payerId: uuidv7(),
      tradeId: uuidv7(),
      tradeServiceId: uuidv7(),
      tradeLocationId: uuidv7(),
      bookingId: uuidv7(),
      unpaidBookingId: uuidv7(),
      onTheWayBookingId: uuidv7(),
      startedBookingId: uuidv7(),
      quotedBookingId: uuidv7(),
      failedOrderId: uuidv7(),
      awaitingOrderId: uuidv7(),
      pickupOrderId: uuidv7(),
      noCourierOrderId: uuidv7(),
      noticeUserId: uuidv7(),
      vaultUserId: uuidv7(),
      lockedUserId: uuidv7(),
      closingStoreId: uuidv7(),
      closingLocationId: uuidv7(),
    };
    // Other services' rows, as they would have written them: as the image's superuser (no RLS).
    execFileSync("psql", ["-X", "-q", "-At", "-v", "ON_ERROR_STOP=1"], {
      env: { ...env, PGUSER: "supabase_admin" },
      input: `
        alter role svc_messaging_app password '${pw.messaging}';
        alter role svc_agent_app password '${pw.agent}';
        alter role svc_catalogue_app password '${pw.catalogue}';
        alter role svc_vendor_app password '${pw.vendor}';
        alter role svc_orders_app password '${pw.orders}';
        alter role svc_user_app password '${pw.users}';
        alter role svc_auth_app password '${pw.auth}';
        alter role svc_delivery_app password '${pw.delivery}';
        alter role svc_wallet_app password '${pw.wallet}';
        insert into vendors.vendors (id, kind, legal_name, display_name, status, rating_avg, rating_count)
          values ('${seed.vendorId}', 'product', 'Real Store Inc.', 'Real Store', 'approved', 4.50, 12);
        insert into vendors.vendor_categories (vendor_id, category) values ('${seed.vendorId}', 'groceries');
        insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, geom,
          timezone, pickup_enabled, delivery_enabled, delivery_radius_m, service_area) values
          ('${seed.locationId}', '${seed.vendorId}', '1 Main St', 'Winnipeg', 'MB', 'R3C 1A1',
          'SRID=4326;POINT(-97.1384 49.9041)', 'America/Winnipeg', true, true, 8000, null);
        insert into vendors.vendor_hours (location_id, weekday, opens, closes)
          select '${seed.locationId}', d, '00:00', '23:59:59' from generate_series(0, 6) d;
        insert into catalogue.vendor_signals_cache (vendor_id, kind, status, status_at)
          values ('${seed.vendorId}', 'product', 'approved', now() - interval '1 day');
        insert into catalogue.products (id, vendor_id, location_id, name, category, price_cents,
          tax_category, in_stock) values ('${seed.productId}', '${seed.vendorId}', '${seed.locationId}',
          'Garri (white)', 'groceries', 1299, 'grocery', true);
        insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment,
          status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
          delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province,
          summary_hash, summary_shown_at, payment_plan, hold_id, idempotency_key, correlation_id,
          pickup_address, dropoff, eta_at)
          values ('${seed.orderId}', '${seed.orderRef}', '${seed.userId}', '${seed.vendorId}',
          'Real Store', '${seed.locationId}', 'delivery', 'CONFIRMED', 1299, 0, 0, 0, 499, 0, 250,
          ${String(seed.orderTotalCents)}, 500, 'MB', '${"a".repeat(64)}', now(),
          '{"walletCents": ${String(seed.orderTotalCents)}, "linkCents": 0}', '${uuidv7()}',
          'it-seed-order', '${uuidv7()}',
          '{"line1": "1 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}',
          '{"line1": "100 Test Ave", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 2B2", "country": "CA"}', now() + interval '30 minutes');
        insert into users.users (id, phone_e164, first_name, status, onboarding_step)
          values ('${seed.readyUserId}', '+16135550176', 'Ama', 'pending', 'ADDRESS');
        insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
          values ('${uuidv7()}', '${seed.readyUserId}', '100 Test Ave', 'Winnipeg', 'MB', 'R3C 2B2',
          'SRID=4326;POINT(-97.1384 49.8951)', true);
        insert into vendors.vendors (id, kind, legal_name, display_name, status)
          values ('${seed.tradeId}', 'service', 'Fix-It Ltd', 'Fix-It', 'approved');
        insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at)
          values ('${uuidv7()}', '${seed.tradeId}', date_trunc('hour', now()) + interval '2 days',
          date_trunc('hour', now()) + interval '2 days 2 hours'),
          -- A second free slot, for the booking whose link expires (summary-changed.test.ts).
          ('${uuidv7()}', '${seed.tradeId}', date_trunc('hour', now()) + interval '5 days',
          date_trunc('hour', now()) + interval '5 days 2 hours'),
          -- A third, for the booking whose time another booking takes before the yes (withdrawn.test.ts).
          ('${uuidv7()}', '${seed.tradeId}', date_trunc('hour', now()) + interval '8 days',
          date_trunc('hour', now()) + interval '8 days 2 hours');
        -- A second store near the shopper with one listing, which its owner pauses (withdrawn.test.ts).
        insert into vendors.vendors (id, kind, legal_name, display_name, status, rating_avg, rating_count)
          values ('${seed.closingStoreId}', 'product', 'Corner Store Inc.', 'Corner Store', 'approved', 4.20, 5);
        insert into vendors.vendor_categories (vendor_id, category) values ('${seed.closingStoreId}', 'groceries');
        insert into vendors.vendor_locations (id, vendor_id, line1, line2, city, province, postal_code,
          geom, timezone, pickup_enabled, delivery_enabled, delivery_radius_m, service_area) values
          ('${seed.closingLocationId}', '${seed.closingStoreId}', '9 Main St', 'Unit 4', 'Winnipeg', 'MB', 'R3C 1A9',
          'SRID=4326;POINT(-97.1400 49.9000)', 'America/Winnipeg', true, true, 8000, null);
        insert into vendors.vendor_hours (location_id, weekday, opens, closes)
          select '${seed.closingLocationId}', d, '00:00', '23:59:59' from generate_series(0, 6) d;
        insert into catalogue.vendor_signals_cache (vendor_id, kind, status, status_at)
          values ('${seed.closingStoreId}', 'product', 'approved', now() - interval '1 day');
        insert into catalogue.products (id, vendor_id, location_id, name, category, price_cents,
          tax_category, in_stock) values ('${uuidv7()}', '${seed.closingStoreId}', '${seed.closingLocationId}',
          'Plantain chips', 'groceries', 499, 'grocery', true);
        insert into catalogue.vendor_signals_cache (vendor_id, kind, status, status_at)
          values ('${seed.tradeId}', 'service', 'approved', now());
        insert into catalogue.services_offered (id, vendor_id, category, name, pricing_type,
          hourly_rate_cents, callout_fee_cents, emergency_callout_fee_cents)
          values ('${seed.tradeServiceId}', '${seed.tradeId}', 'plumbing', 'Leak repair', 'hourly',
          9000, 9900, 14900);
        -- What vendor-service needs to offer the trade (D-147 era fix: search_services over real bindings).
        insert into vendors.vendor_categories (vendor_id, category) values ('${seed.tradeId}', 'plumbing');
        insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, geom,
          timezone, pickup_enabled, delivery_enabled, delivery_radius_m, service_area) values
          ('${seed.tradeLocationId}', '${seed.tradeId}', '3 Main St', 'Winnipeg', 'MB', 'R3C 1A3',
          'SRID=4326;POINT(-97.1484 49.8951)', 'America/Winnipeg', false, false, 0,
          'SRID=4326;MULTIPOLYGON(((-97.3 49.8,-97.0 49.8,-97.0 50.0,-97.3 50.0,-97.3 49.8)))');
        insert into vendors.vendor_hours (location_id, weekday, opens, closes)
          select '${seed.tradeLocationId}', d, '00:00', '23:59:59' from generate_series(0, 6) d;
        insert into vendors.vendor_documents (id, vendor_id, kind, r2_key, content_type, size_bytes,
          expires_at, status, reviewed_by, reviewed_at)
          select id, '${seed.tradeId}', kind, 'vendors/${seed.tradeId}/documents/' || id, 'application/pdf',
            1000, (now() + interval '1 year')::date, 'approved', '${uuidv7()}', now()
          from (values ('${uuidv7()}'::uuid, 'insurance_liability'), ('${uuidv7()}'::uuid, 'licence_plumbing')) d(id, kind);
        -- The owner of order D4821, on the number bindings.test.ts texts from (D-135 item 3).
        insert into users.users (id, phone_e164, first_name, status, onboarding_step,
          phone_verified_at, pin_set_at, email_saved_at, verified_at)
          values ('${seed.userId}', '+16135550161', 'Efua', 'active', 'ACTIVE',
          now(), now(), now(), now());
        insert into users.users (id, phone_e164, first_name, status, onboarding_step,
          phone_verified_at, pin_set_at, email_saved_at, verified_at)
          values ('${seed.shopperId}', '+16135550178', 'Kofi', 'active', 'ACTIVE',
          now(), now(), now(), now());
        -- The shopper's PIN at auth-security (a made-up hash in the stored format; nothing here
        -- verifies it): getSpendAllowance answers for them.
        insert into authsec.pins (user_id, pin_hash, pepper_version) values ('${seed.shopperId}',
          '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1);
        insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
          values ('${uuidv7()}', '${seed.shopperId}', '100 Test Ave', 'Winnipeg', 'MB', 'R3C 2B2',
          'SRID=4326;POINT(-97.1384 49.8951)', true);
        -- A verified customer in Toronto (+16135550192), for the PIN notices only (D-158).
        insert into users.users (id, phone_e164, first_name, status, onboarding_step,
          phone_verified_at, pin_set_at, email_saved_at, verified_at)
          values ('${seed.noticeUserId}', '+16135550192', 'Abena', 'active', 'ACTIVE',
          now(), now(), now(), now());
        insert into authsec.pins (user_id, pin_hash, pepper_version) values ('${seed.noticeUserId}',
          '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1);
        insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
          values ('${uuidv7()}', '${seed.noticeUserId}', '1 Front St W', 'Toronto', 'ON', 'M5J 2X5',
          'SRID=4326;POINT(-79.3832 43.6453)', true);
        -- Step 7c: a customer just verified (+16135550193) and one whose PIN is locked (+16135550194).
        insert into users.users (id, phone_e164, first_name, status, onboarding_step,
          phone_verified_at, pin_set_at, email_saved_at, verified_at)
          values ('${seed.vaultUserId}', '+16135550193', 'Kofi', 'active', 'VERIFIED',
          now(), now(), now(), now()),
          ('${seed.lockedUserId}', '+16135550194', 'Esi', 'active', 'ACTIVE',
          now(), now(), now(), now());
        insert into authsec.pins (user_id, pin_hash, pepper_version) values ('${seed.vaultUserId}',
          '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1);
        insert into authsec.pins (user_id, pin_hash, pepper_version, failed_attempts, locked_at)
          values ('${seed.lockedUserId}',
          '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1,
          5, now());
        -- A second verified customer (+16135550191), as the shopper, for summary-changed.test.ts.
        insert into users.users (id, phone_e164, first_name, status, onboarding_step,
          phone_verified_at, pin_set_at, email_saved_at, verified_at)
          values ('${seed.payerId}', '+16135550191', 'Yaw', 'active', 'ACTIVE',
          now(), now(), now(), now());
        insert into authsec.pins (user_id, pin_hash, pepper_version) values ('${seed.payerId}',
          '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1);
        insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
          values ('${uuidv7()}', '${seed.payerId}', '100 Test Ave', 'Winnipeg', 'MB', 'R3C 2B2',
          'SRID=4326;POINT(-97.1384 49.8951)', true);
        insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment,
          status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
          delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province,
          summary_hash, summary_shown_at, payment_plan, idempotency_key, correlation_id,
          pickup_address) values ('${seed.draftId}', 'P4822', '${uuidv7()}', '${seed.vendorId}',
          'Real Store', '${seed.locationId}', 'pickup', 'SUMMARY_SHOWN', 1299, 0, 0, 0, 0, 0, 250,
          1549, 500, 'MB', '${seed.draftHash}', now(), '{"walletCents": 0, "linkCents": 1549}',
          'it-seed-draft', '${uuidv7()}',
          '{"line1": "1 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}');
        insert into orders.order_items (id, order_id, product_id, name_snapshot, qty,
          unit_price_cents, tax_category, tax_cents, position) values ('${uuidv7()}',
          '${seed.draftId}', '${seed.productId}', 'Garri (white)', 1, 1299, 'basic_grocery', 0, 0);
        insert into orders.bookings (id, ref, user_id, vendor_id, vendor_name, service_id,
          service_name, slot_start, slot_end, emergency, address_id, status, callout_fee_cents,
          items_tax_cents, fees_tax_cents, tax_cents, service_fee_cents, total_cents, commission_bps,
          province, summary_hash, summary_shown_at, payment_plan, idempotency_key, correlation_id)
          values ('${seed.bookingId}', 'B4823', '${seed.shopperId}', '${seed.tradeId}', 'Fix-It',
          '${seed.tradeServiceId}', 'Leak repair', now() + interval '3 days',
          now() + interval '3 days 2 hours', false, '${uuidv7()}', 'BOOKED', 9900, 0, 0, 0, 250,
          10150, 800, 'MB', '${"c".repeat(64)}', now() - interval '20 minutes',
          '{"walletCents": 0, "linkCents": 10150}', 'it-seed-booking', '${uuidv7()}'),
          ('${seed.unpaidBookingId}', 'B4824', '${seed.shopperId}', '${seed.tradeId}', 'Fix-It',
          '${seed.tradeServiceId}', 'Leak repair', now() + interval '4 days',
          now() + interval '4 days 2 hours', false, '${uuidv7()}', 'AWAITING_PAYMENT', 9900, 0, 0, 0,
          250, 10150, 800, 'MB', '${"d".repeat(64)}', now() - interval '5 minutes',
          '{"walletCents": 0, "linkCents": 10150}', 'it-seed-booking-unpaid', '${uuidv7()}'),
          -- D-188: the pro on the way (a cancel is late from here), and the work started (none).
          ('${seed.onTheWayBookingId}', 'B4828', '${seed.shopperId}', '${seed.tradeId}', 'Fix-It',
          '${seed.tradeServiceId}', 'Leak repair', now() + interval '30 minutes',
          now() + interval '2 hours 30 minutes', false, '${uuidv7()}', 'ON_THE_WAY', 9900, 0, 0, 0,
          250, 10150, 800, 'MB', '${"e".repeat(64)}', now() - interval '3 days',
          '{"walletCents": 0, "linkCents": 10150}', 'it-seed-booking-otw', '${uuidv7()}'),
          ('${seed.startedBookingId}', 'B4829', '${seed.shopperId}', '${seed.tradeId}', 'Fix-It',
          '${seed.tradeServiceId}', 'Leak repair', now() - interval '30 minutes',
          now() + interval '90 minutes', false, '${uuidv7()}', 'STARTED', 9900, 0, 0, 0,
          250, 10150, 800, 'MB', '${"f".repeat(64)}', now() - interval '3 days',
          '{"walletCents": 0, "linkCents": 10150}', 'it-seed-booking-started', '${uuidv7()}');
        -- D-184: a $180 final price (call-out included, no tax in this seed) waiting for its answer.
        insert into orders.bookings (id, ref, user_id, vendor_id, vendor_name, service_id,
          service_name, slot_start, slot_end, emergency, address_id, status, callout_fee_cents,
          items_tax_cents, fees_tax_cents, tax_cents, service_fee_cents, total_cents, commission_bps,
          province, summary_hash, summary_shown_at, payment_plan, idempotency_key, correlation_id,
          final_amount_cents, final_summary_hash, final_quote_state, final_revision,
          final_extra_cents, final_quote_expires_at, final_tax_cents, final_total_cents)
          values ('${seed.quotedBookingId}', 'B4830', '${seed.shopperId}', '${seed.tradeId}',
          'Fix-It', '${seed.tradeServiceId}', 'Leak repair', now() - interval '2 hours',
          now() - interval '1 minute', false, '${uuidv7()}', 'FINAL_QUOTE_PENDING', 9900, 0, 0, 0,
          250, 10150, 800, 'MB', '${"1".repeat(64)}', now() - interval '3 days',
          '{"walletCents": 0, "linkCents": 10150}', 'it-seed-booking-quoted', '${uuidv7()}',
          18000, '${"2".repeat(64)}', 'pending', 1, 8100, now() + interval '20 hours', 0, 18250);
        insert into orders.order_items (id, order_id, product_id, name_snapshot, qty,
          unit_price_cents, tax_category, tax_cents, position) values ('${uuidv7()}',
          '${seed.orderId}', '${seed.productId}', 'Garri (white)', 1, 1299, 'basic_grocery', 0, 0);
        -- The shopper's two pickup orders paid by link (D-158 item 3): one order-booking failed on
        -- payment.failed, one still waiting for its payment.
        insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment,
          status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
          delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province,
          summary_hash, summary_shown_at, payment_plan, idempotency_key, correlation_id,
          pickup_address) values
          ('${seed.failedOrderId}', 'P4825', '${seed.shopperId}', '${seed.vendorId}', 'Real Store',
          '${seed.locationId}', 'pickup', 'FAILED', 1299, 0, 0, 0, 0, 0, 250, 1549, 500, 'MB',
          '${"e".repeat(64)}', now() - interval '10 minutes', '{"walletCents": 0, "linkCents": 1549}',
          'it-seed-failed', '${uuidv7()}',
          '{"line1": "1 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}'),
          ('${seed.awaitingOrderId}', 'P4826', '${seed.shopperId}', '${seed.vendorId}', 'Real Store',
          '${seed.locationId}', 'pickup', 'AWAITING_PAYMENT', 1299, 0, 0, 0, 0, 0, 250, 1549, 500, 'MB',
          '${"f".repeat(64)}', now() - interval '5 minutes', '{"walletCents": 0, "linkCents": 1549}',
          'it-seed-awaiting', '${uuidv7()}',
          '{"line1": "1 Main St", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A1", "country": "CA"}');
        insert into orders.order_items (id, order_id, product_id, name_snapshot, qty,
          unit_price_cents, tax_category, tax_cents, position) values
          ('${uuidv7()}', '${seed.failedOrderId}', '${seed.productId}', 'Garri (white)', 1, 1299, 'basic_grocery', 0, 0),
          ('${uuidv7()}', '${seed.awaitingOrderId}', '${seed.productId}', 'Garri (white)', 1, 1299, 'basic_grocery', 0, 0);
        -- The shopper's pickup order waiting at Corner Store's counter (D-250).
        insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment,
          status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
          delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province,
          summary_hash, summary_shown_at, payment_plan, hold_id, idempotency_key, correlation_id,
          pickup_address, ready_at, pickup_code_hash) values
          ('${seed.pickupOrderId}', 'P4831', '${seed.shopperId}', '${seed.closingStoreId}',
          'Corner Store', '${seed.closingLocationId}', 'pickup', 'READY_FOR_PICKUP', 1299, 0, 0, 0, 0,
          0, 250, 1549, 500, 'MB', '${"9".repeat(64)}', now() - interval '40 minutes',
          '{"walletCents": 0, "linkCents": 1549}', '${uuidv7()}', 'it-seed-pickup', '${uuidv7()}',
          '{"line1": "9 Main St", "line2": "Unit 4", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A9", "country": "CA"}',
          now(), '${"8".repeat(64)}');
        insert into orders.order_items (id, order_id, product_id, name_snapshot, qty,
          unit_price_cents, tax_category, tax_cents, position) values
          ('${uuidv7()}', '${seed.pickupOrderId}', '${seed.productId}', 'Garri (white)', 1, 1299, 'basic_grocery', 0, 0);
        -- The shopper's delivery order, ready, that no driver takes (D-250).
        insert into orders.orders (id, ref, user_id, vendor_id, vendor_name, location_id, fulfilment,
          status, items_subtotal_cents, items_tax_cents, fees_tax_cents, tax_cents, delivery_fee_cents,
          delivery_fee_tax_cents, service_fee_cents, total_cents, commission_bps, province,
          summary_hash, summary_shown_at, payment_plan, hold_id, idempotency_key, correlation_id,
          pickup_address, dropoff, ready_at) values
          ('${seed.noCourierOrderId}', 'D4832', '${seed.shopperId}', '${seed.closingStoreId}',
          'Corner Store', '${seed.closingLocationId}', 'delivery', 'READY', 1299, 0, 0, 0, 499,
          0, 250, 2048, 500, 'MB', '${"7".repeat(64)}', now() - interval '40 minutes',
          '{"walletCents": 0, "linkCents": 2048}', '${uuidv7()}', 'it-seed-no-courier', '${uuidv7()}',
          '{"line1": "9 Main St", "line2": "Unit 4", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 1A9", "country": "CA"}',
          '{"line1": "100 Test Ave", "city": "Winnipeg", "province": "MB", "postalCode": "R3C 2B2", "country": "CA"}', now());
        insert into orders.order_items (id, order_id, product_id, name_snapshot, qty,
          unit_price_cents, tax_category, tax_cents, position) values
          ('${uuidv7()}', '${seed.noCourierOrderId}', '${seed.productId}', 'Garri (white)', 1, 1299, 'basic_grocery', 0, 0);
      `,
      stdio: "pipe",
      timeout: LIMIT_MS,
    });

    // Each peer's real Worker, bundled as Wrangler deploys it (`--dry-run` uploads nothing; the
    // child gets no Cloudflare or Telnyx credentials).
    const childEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
    for (const name of Object.keys(childEnv)) {
      if (/^(?:CLOUDFLARE_|CF_|TELNYX_)/.test(name)) Reflect.deleteProperty(childEnv, name);
    }
    const bundle = (name: string) => {
      const out = join(work, name);
      execFileSync(
        join(service, "node_modules/.bin/wrangler"),
        [
          "deploy",
          "--dry-run",
          "--outdir",
          out,
          "--config",
          join(root, `services/${name}/wrangler.jsonc`),
        ],
        { cwd: join(root, `services/${name}`), stdio: "pipe", env: childEnv, timeout: LIMIT_MS },
      );
      return join(out, "index.js");
    };
    const gatewayScript = bundle("messaging-gateway");
    const db = (role: string, password: string) =>
      `postgres://${role}:${password}@127.0.0.1:${port}/postgres`;
    const peers = {
      catalogue: {
        db: db("svc_catalogue_app", pw.catalogue),
        script: bundle("catalogue-quotes-service"),
      },
      vendor: { db: db("svc_vendor_app", pw.vendor), script: bundle("vendor-service") },
      orders: { db: db("svc_orders_app", pw.orders), script: bundle("order-booking-service") },
      users: { db: db("svc_user_app", pw.users), script: bundle("user-service") },
      auth: { db: db("svc_auth_app", pw.auth), script: bundle("auth-security-service") },
      delivery: { db: db("svc_delivery_app", pw.delivery), script: bundle("delivery-service") },
      wallet: { db: db("svc_wallet_app", pw.wallet), script: bundle("wallet-payments-service") },
    };

    const keyFile = process.env["TELNYX_STAGING_KEY_FILE"];
    const liveSkip =
      keyFile === undefined || keyFile === ""
        ? "TELNYX_STAGING_KEY_FILE is not set: no live model calls"
        : existsSync(keyFile)
          ? undefined
          : "TELNYX_STAGING_KEY_FILE names no file: no live model calls";

    const uberFile = process.env["UBER_DIRECT_TEST_APP_FILE"];
    const uberSkip =
      uberFile === undefined || uberFile === ""
        ? "UBER_DIRECT_TEST_APP_FILE is not set: no Uber Direct quotes"
        : existsSync(uberFile)
          ? undefined
          : "UBER_DIRECT_TEST_APP_FILE names no file: no Uber Direct quotes";

    project.provide("integration", {
      messagingDb: db("svc_messaging_app", appPassword),
      gatewayScript,
      agentDb: db("svc_agent_app", pw.agent),
      peers,
      seed,
      control: { bin, port, password },
      ...(liveSkip === undefined ? {} : { liveSkip }),
      ...(uberSkip === undefined ? {} : { uberSkip }),
      counter,
      stripeIntents,
    });
  } catch (error) {
    cleanup();
    throw error;
  }
  // The run's test payments first (their file is in `work`), then the database and the files.
  return async () => {
    try {
      await cancelRunIntents(stripeIntents, walletIntents);
    } finally {
      cleanup();
    }
  };
}
