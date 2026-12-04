import { SETTINGS_KV_KEY } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { afterAll, describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { refuseEveryWebhook } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import type { CourierDetails, CreateRequest } from "../../src/provider";
import {
  QUOTE_TIMEOUT_MS,
  UBER_API,
  UBER_TOKEN_URL,
  uberDirectAdapter,
} from "../../src/uber-direct";
import type { Integration } from "./global-setup";

/**
 * delivery-service against Uber Direct's test app, for real (D-126): the Worker bundled by
 * Wrangler (DELIVERY_IT) and the service's own handlers, both on a real Postgres as
 * `svc_delivery_app`, every Uber call over the network. Made-up people and two public places in
 * Toronto. Safety (owner, 2026-12-04):
 * - before any delivery is created, the configured customer id must be the test app's;
 * - every delivery answer must say `live_mode: false`, or the delivery is cancelled at once and
 *   the run fails;
 * - the Robo Courier drives each delivery (`test_specifications`, sent only by this file);
 * - every delivery created here is cancelled in `afterAll`, whatever happened.
 * Two deliveries per run, one token per Worker isolate. The courier details (names, phones,
 * items) are what order-booking will pass at step 13; until then the deployed Worker's `book`
 * answers UNAVAILABLE (src/deps.ts), so booking runs through the same handlers with them given.
 */

const setup: Integration = inject("integration");

type Rpc = (input: unknown, meta: unknown) => Promise<unknown>;
const worker = (env as unknown as { DELIVERY_IT: Record<string, Rpc> }).DELIVERY_IT;
const meta = () => ({ correlationId: uuidv7() });

/** CN Tower and the Royal Ontario Museum: public places about 3 km apart. */
const PICKUP = {
  line1: "290 Bremner Blvd",
  city: "Toronto",
  province: "ON",
  postalCode: "M5V 3L9",
  country: "CA",
  point: { lat: 43.6426, lng: -79.3871 },
} as const;
const DROPOFF = {
  line1: "100 Queens Park",
  city: "Toronto",
  province: "ON",
  postalCode: "M5S 2C6",
  country: "CA",
  point: { lat: 43.6677, lng: -79.3948 },
  notes: "Test delivery: main entrance",
} as const;
const DETAILS: CourierDetails = {
  pickupContact: { name: "Test Corner Store", phoneE164: "+14165550101" },
  dropoffContact: { firstName: "Testy", phoneE164: "+14165550102" },
  items: [{ name: "Test groceries", quantity: 2 }],
};

describe.skipIf(setup.skip !== undefined)(
  `Uber Direct test app, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { uber } = setup;
    const created = new Set<string>();
    const requests: { url: string; method: string }[] = [];
    let liveModeSeen = false;

    /**
     * The network as it is, observed: each request is recorded, and each delivery answer is
     * checked for `live_mode: false` before the adapter sees it.
     */
    const observed: typeof fetch = async (input, init) => {
      const request = new Request(input, init);
      requests.push({ url: request.url, method: request.method });
      const response = await fetch(request);
      if (
        request.url.startsWith(`${UBER_API}/v1/customers/`) &&
        request.url.includes("/deliveries")
      ) {
        const body = (await response
          .clone()
          .json()
          .catch(() => undefined)) as { id?: unknown; live_mode?: unknown } | undefined;
        const id = typeof body?.id === "string" ? body.id : undefined;
        if (id !== undefined && response.status === 200) {
          created.add(id);
          if (body?.live_mode !== false) {
            liveModeSeen = true;
            if (!request.url.endsWith("/cancel")) await adapter.cancel(id).catch(() => undefined);
            throw new Error("Uber answered a delivery outside test mode: cancelled, run stopped");
          }
        }
      }
      return response;
    };

    const adapter = uberDirectAdapter({
      clientId: uber.clientId,
      clientSecret: uber.clientSecret,
      customerId: uber.customerId,
      fetch: observed,
      testSpecifications: { robo_courier_specification: { mode: "auto" } },
    });
    const lines: string[] = [];
    const handlers = createHandlers({
      store: postgresStore(hyperdriveConnect(env.HYPERDRIVE)),
      now: () => Date.now(),
      logger: (correlationId) =>
        createLogger({ service: "delivery-service", correlationId, sink: (l) => lines.push(l) }),
      providers: { uber_direct: adapter },
      quoteTimeoutMs: QUOTE_TIMEOUT_MS,
      etaToleranceMin: () => Promise.resolve(15),
      courierDetails: { forOrder: () => Promise.resolve(DETAILS) },
      verifyWebhook: refuseEveryWebhook,
    });

    /** Stops before any delivery unless the customer id is the test app's (no value printed). */
    const assertTestApp = () => {
      if (uber.customerId !== uber.testAppCustomerId) {
        throw new Error("the customer id is not the Uber Direct test app's: nothing created");
      }
    };

    const quoteInput = () => ({
      pickup: PICKUP,
      dropoff: DROPOFF,
      orderValueCents: 2_500,
      readyAt: new Date(Date.now() + 5 * 60_000).toISOString(),
    });

    afterAll(async () => {
      // Every delivery this run created is cancelled, whatever the tests did (one already
      // cancelled may answer a refusal), then checked at Uber; a handful per run at most.
      for (const id of created) await adapter.cancel(id).catch(() => undefined);
      for (const id of created) expect((await adapter.get(id)).status).toBe("cancelled");
      expect(created.size).toBeLessThanOrEqual(2);
      expect(liveModeSeen).toBe(false);
    });

    it("the real Worker quotes through Uber (its own token) and stores the quote", async () => {
      await env.CONFIG_KV.put(SETTINGS_KV_KEY, "{}");
      const out = (await worker["quote"]?.(quoteInput(), meta())) as {
        best: { quoteId: string; provider: string; feeCents: number; expiresAt: string };
      };
      expect(out.best.provider).toBe("uber_direct");
      expect(out.best.feeCents).toBeGreaterThan(0);
      // Uber's own expiry, in the future (quotes last 15 minutes).
      const ttl = Date.parse(out.best.expiresAt) - Date.now();
      expect(ttl).toBeGreaterThan(60_000);
      expect(ttl).toBeLessThanOrEqual(16 * 60_000);
      const row = await postgresStore(hyperdriveConnect(env.HYPERDRIVE)).tx((tx) =>
        tx.quote(out.best.quoteId),
      );
      expect(row?.providerQuoteId).toMatch(/^dqt_/);
    });

    it("token: fetched once and reused for every later call", async () => {
      const before = requests.length;
      await adapter.quote({ ...quoteInput(), readyAt: new Date(Date.now() + 5 * 60_000) });
      await adapter.quote({ ...quoteInput(), readyAt: new Date(Date.now() + 5 * 60_000) });
      const mine = requests.slice(before);
      expect(mine.filter((r) => r.url === UBER_TOKEN_URL)).toHaveLength(1);
      expect(mine.filter((r) => r.url.endsWith("/delivery_quotes"))).toHaveLength(2);
    });

    it("book a quote, read its status at Uber, retry the booking, cancel it", async () => {
      const q = (await handlers.quote(quoteInput(), meta())) as { best: { quoteId: string } };
      const orderId = uuidv7();
      const book = { orderId, quoteId: q.best.quoteId, idempotencyKey: `it-${uuidv7()}` };
      assertTestApp();
      const booked = (await handlers.book(book, meta())) as {
        deliveryId: string;
        status: string;
        feeCents: number;
      };
      expect(booked.status).toBe("created");
      expect(booked.feeCents).toBeGreaterThan(0);
      const row = await postgresStore(hyperdriveConnect(env.HYPERDRIVE)).tx((tx) =>
        tx.delivery(booked.deliveryId),
      );
      const providerId = row?.providerDeliveryId;
      expect(providerId).toBeDefined();
      expect(created.has(providerId ?? "")).toBe(true);

      // Uber's own record of it, through the adapter.
      const atUber = await adapter.get(providerId ?? "");
      expect(atUber.providerDeliveryId).toBe(providerId);
      expect(["created", "assigned"]).toContain(atUber.status);

      // The same key again: the kept answer, and Uber is not asked to create another courier.
      const creates = () =>
        requests.filter((r) => r.method === "POST" && r.url.endsWith("/deliveries")).length;
      const before = creates();
      expect(await handlers.book(book, meta())).toEqual(booked);
      expect(creates()).toBe(before);

      expect(
        await handlers.cancel(
          { deliveryId: booked.deliveryId, idempotencyKey: `it-${uuidv7()}` },
          meta(),
        ),
      ).toEqual({ ok: true });
      expect((await adapter.get(providerId ?? "")).status).toBe("cancelled");
      expect(
        (await handlers.get({ deliveryId: booked.deliveryId }, meta())) as { status: string },
      ).toMatchObject({ status: "cancelled" });
    });

    it("Uber's idempotency key: a create retried with the same delivery id books one courier", async () => {
      const readyAt = new Date(Date.now() + 5 * 60_000);
      const q = await adapter.quote({ ...quoteInput(), readyAt });
      const request: CreateRequest = {
        ...quoteInput(),
        readyAt,
        ...DETAILS,
        providerQuoteId: q.providerQuoteId,
        deliveryId: uuidv7(),
        orderId: uuidv7(),
      };
      assertTestApp();
      const first = await adapter.create(request);
      try {
        const again = await adapter.create(request);
        expect(again.providerDeliveryId).toBe(first.providerDeliveryId);
        expect(created.size).toBe(2);
      } finally {
        // Cancelled at once, before the Robo Courier picks it up (afterAll tries again anyway).
        await adapter.cancel(first.providerDeliveryId);
      }
      expect((await adapter.get(first.providerDeliveryId)).status).toBe("cancelled");
    });

    it.skip("webhooks (skipped: Uber Direct's webhook signing key is not available yet)", () => {
      // The verifier refuses every webhook until the key exists (src/deps.ts).
    });
  },
);
