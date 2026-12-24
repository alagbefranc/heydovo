import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import { orderBookingEvents, privacyEvents } from "@heydovo/contracts";

import { hyperdriveConnect, postgresStore, withActor } from "../../src/db";
import { pickupStoreContact, vaultFrom } from "../../src/deps";
import worker, { boundClients } from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { routes } from "../../src/publisher";
import { ADDRESS_ID, LOCATION, PALM, PLANTAIN, USER, VENDOR } from "../helpers";
import { at, order } from "../pg/rows";

/**
 * This Worker's own wiring with its real bindings (vitest.bindings.config.ts): the Postgres store
 * through Hyperdrive, and delivery-service's real Worker through the DELIVERY service binding.
 */
const meta = () => ({ correlationId: uuidv7() });
const SANDBOX = (env as unknown as Record<string, unknown>)["UBER_SANDBOX"] === "1";

describe("delivery-service through the service binding (its real Worker)", () => {
  it("answers through the contract: an unknown delivery is NOT_FOUND from its database", async () => {
    await expect(
      boundClients(env).delivery.cancel(
        { deliveryId: uuidv7(), idempotencyKey: `t-${uuidv7()}` },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("booking an unknown quote is NOT_FOUND", async () => {
    await expect(
      boundClients(env).delivery.book(
        { orderId: uuidv7(), quoteId: uuidv7(), idempotencyKey: `t-${uuidv7()}` },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  // Made-up stops at Toronto public places (Union Station, Nathan Phillips Square).
  const HOME = {
    line1: "100 Queen St W",
    city: "Toronto",
    province: "ON" as const,
    postalCode: "M5H 2N2",
    country: "CA" as const,
  };
  const quote = () =>
    boundClients(env).delivery.quote(
      {
        pickup: { ...HOME, line1: "65 Front St W", postalCode: "M5J 1E6" },
        dropoff: HOME,
        orderValueCents: 3197,
        readyAt: new Date(Date.now() + 15 * 60_000).toISOString(),
      },
      meta(),
    );

  it.skipIf(SANDBOX)(
    "without Uber Direct sandbox keys a quote is refused with the contract's code, never made up",
    async () => {
      const refused = await quote().then(
        () => undefined,
        (error: unknown) => (error as { code?: string }).code,
      );
      expect(["UNAVAILABLE", "NO_COVERAGE"]).toContain(refused);
    },
  );

  // Skipped unless the Uber Test app's TEST_UBER_DIRECT_* keys are in the environment (scripts/test-pg.sh).
  it.skipIf(!SANDBOX)("a live quote from Uber Direct's sandbox", async () => {
    const answer = await quote();
    expect(answer.best.provider).toBe("uber_direct");
  });
});

/**
 * The cron's clock, pinned: a day after the test/pg suite's clock (test/helpers.ts START,
 * 2026-12-03T12:00Z), so every order it and this test leave in the shared database is inside its
 * 6-day hold deadline (src/deadline.ts) whatever the day the suite runs. On the real clock, from
 * 2026-12-09 12:00 UTC the cron would also end those leftovers at their deadline, through the real
 * wallet and delivery Workers.
 */
const CRON_AT = "2026-12-04T12:00:00.000Z";

describe("the minute cron on the real store (through Hyperdrive)", () => {
  it("expires a stale summary and auto-cancels an order nobody accepted", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(CRON_AT));
    try {
      await staleAndLate();
    } finally {
      vi.useRealTimers();
    }
  });

  async function staleAndLate() {
    const store = postgresStore(hyperdriveConnect(env.HYPERDRIVE));
    const system = { kind: "system" } as const;
    const stale = order({
      status: "SUMMARY_SHOWN",
      summaryShownAt: at("2001-01-01T00:00:00.000Z"),
    });
    const late = order({
      status: "CONFIRMED",
      holdId: uuidv7(),
      acceptDeadline: at("2001-01-01T00:10:00.000Z"),
    });
    // Refused before this cron, and staff not told yet: it is told first, and holds back the next.
    const earlier = order({
      status: "CANCELLED",
      settlements: [
        {
          ...{ key: `${uuidv7()}:cancel`, kind: "release", holdId: uuidv7() },
          ...{ refused: true, since: "2001-01-01T00:00:00.000Z" },
        },
      ],
    });
    expect(Date.now()).toBe(Date.parse(CRON_AT));
    await store.tx(
      system,
      async (tx) => {
        await tx.insertOrder(stale);
        await tx.insertOrder(late);
        await tx.insertOrder(earlier);
      },
      "write",
    );
    // Staff's ten minutes between two records (the lease, on the database's clock) are over.
    const tenMinutesLater = () =>
      withActor(
        hyperdriveConnect(env.HYPERDRIVE),
        system,
        (db) => db.query(`delete from orders.idempotency where method = 'mintLeaseAlert'`, []),
        "write",
      );
    await tenMinutesLater();
    const controller = { cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => undefined };
    await worker.scheduled(controller, env);
    const after = await store.tx(system, async (tx) => [
      await tx.order(stale.id),
      await tx.order(late.id),
    ]);
    expect(after[0]?.status).toBe("EXPIRED");
    expect(after[1]?.status).toBe("AUTO_CANCELLED");
    // The release is decided in the same transaction and taken through the real wallet Worker,
    // which never made this hold: refused for good (NOT_FOUND), marked so, never retried.
    const [step] = after[1]?.settlements ?? [];
    expect(step).toMatchObject({ kind: "release", holdId: late.holdId, refused: true });
    expect(step?.done).toBeUndefined();
    // Staff told through the Worker's own OPS_KV, one record of a kind every ten minutes: the first
    // cron told of the earlier one (another test file's may be counted with it), so the next says
    // nothing until the ten minutes are over.
    const settled = (id: string) =>
      store.tx(system, async (tx) => (await tx.order(id))?.settlements);
    const records = async () => {
      const { keys } = await env.OPS_KV.list({ prefix: "alert:order-booking-service:" });
      const all = await Promise.all(
        keys.map(async ({ name, expiration }) => ({
          ...{ name, expiration },
          record: await env.OPS_KV.get<Record<string, unknown>>(name, "json"),
        })),
      );
      return all.filter(({ record }) => record?.["kind"] === "settlement_refused");
    };
    expect(await settled(earlier.id)).toMatchObject([{ refused: true, done: true }]);
    expect(await records()).toMatchObject([{ record: { refId: earlier.id, step: "release" } }]);
    await worker.scheduled(controller, env);
    expect(await records()).toHaveLength(1);
    expect((await settled(late.id))?.[0]?.done).toBeUndefined();
    await tenMinutesLater();
    await worker.scheduled(controller, env);
    expect(await settled(late.id)).toMatchObject([{ kind: "release", refused: true, done: true }]);
    const told = await records();
    expect(told).toHaveLength(2);
    for (const { name, expiration, record } of told) {
      expect(name).toMatch(/^alert:order-booking-service:[0-9a-f-]{36}$/);
      expect(expiration).toBeGreaterThan(0);
      expect(Object.keys(record ?? {}).sort()).toEqual(
        ["at", "count", "kind", "refId", "refType", "source", "step"].sort(),
      );
      expect(record).toMatchObject({ source: "order-booking-service", at: CRON_AT });
    }
    // Then the outbox: the auto-cancel's order.cancelled went to its consumers' inboxes.
    const left = await withActor(
      hyperdriveConnect(env.HYPERDRIVE),
      system,
      async (db) =>
        (
          await db.query(
            `select type from orders.outbox where envelope->'data'->>'orderId' = $1 and type = $2`,
            [late.id, "order.cancelled"],
          )
        ).rows,
    );
    expect(left).toEqual([]);
  }

  it("routes every event this service publishes to each consumer's inbox the contract names (wrangler.jsonc)", () => {
    const routed = routes(env as unknown as Record<string, unknown>);
    for (const [type, def] of Object.entries({ ...orderBookingEvents, ...privacyEvents })) {
      if (!(def.producers as readonly string[]).includes("order-booking-service")) continue;
      expect(routed[type], type).toHaveLength(def.consumers.length);
    }
  });
});

describe("user-service and vendor-service through their OrderBookingApi (their real Workers)", () => {
  it("user-service answers only the order's one address, and the courier's contact", async () => {
    const { users } = boundClients(env);
    await expect(
      users.getDeliveryAddress({ userId: USER, addressId: ADDRESS_ID }, meta()),
    ).resolves.toMatchObject({ line1: "100 Queen St W", point: { lat: 43.6534, lng: -79.3841 } });
    await expect(
      users.getDeliveryAddress({ userId: USER, addressId: uuidv7() }, meta()),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(users.getCourierContact({ userId: USER }, meta())).resolves.toMatchObject({
      phoneE164: "+14165550102",
    });
  });

  it("the store's name and public phone, only for the order's own vendor", async () => {
    const contact = pickupStoreContact(boundClients(env).vendors);
    await expect(contact(VENDOR, LOCATION, uuidv7())).resolves.toEqual({
      storeName: "Mama's Kitchen",
      storePhone: "+14165550101",
    });
    await expect(contact(uuidv7(), LOCATION, uuidv7())).resolves.toBeUndefined();
  });
});

describe("catalogue-quotes-service through its OrderBookingApi (its real Worker)", () => {
  it("live price and stock from its database; an unknown id is left out", async () => {
    const { items } = await boundClients(env).catalogue.getProducts(
      { ids: [PALM, PLANTAIN, uuidv7()] },
      meta(),
    );
    expect(items).toHaveLength(2);
    // The query has no order: compare without it.
    expect(items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          productId: PALM,
          vendorId: VENDOR,
          locationId: LOCATION,
          priceCents: 899,
          taxCategory: "grocery",
          inStock: true,
          active: true,
        }),
        expect.objectContaining({
          productId: PLANTAIN,
          priceCents: 199,
          taxCategory: "prepared_food",
        }),
      ]),
    );
  });
});

describe("the Vault's default card through the real wallet Worker (D-156 step 6)", () => {
  const walletDb = (text: string, values: unknown[]) =>
    withActor(
      hyperdriveConnect((env as unknown as Record<string, unknown>)["WALLET_DB"] as Hyperdrive),
      { kind: "system" },
      async (db) => (await db.query(text, values)).rows,
      "write",
    );
  /** A made-up customer with two saved cards, the second the default, as the wallet's webhook saves them. */
  async function customerWithCards(): Promise<{ userId: string; defaultCard: string }> {
    const userId = uuidv7();
    const tail = userId.replaceAll("-", "").slice(-16);
    await walletDb("insert into wallet.customers (user_id, stripe_customer_id) values ($1, $2)", [
      userId,
      `cus_test${tail}`,
    ]);
    const cards = [
      { id: uuidv7(), pm: `pm_testa${tail}`, brand: "visa", last4: "4242", isDefault: false },
      { id: uuidv7(), pm: `pm_testb${tail}`, brand: "amex", last4: "0005", isDefault: true },
    ];
    for (const c of cards) {
      await walletDb(
        `insert into wallet.saved_cards (id, user_id, payment_method_id, brand, last4, exp_month,
           exp_year, is_default) values ($1, $2, $3, $4, $5, 12, 2030, $6)`,
        [c.id, userId, c.pm, c.brand, c.last4, c.isDefault],
      );
    }
    return { userId, defaultCard: cards[1]?.id ?? "" };
  }

  it("a customer's default card: its Vault id, Stripe's brand word and the last 4 (never Stripe's id)", async () => {
    const { userId, defaultCard } = await customerWithCards();
    const card = await vaultFrom("true", boundClients(env).wallet).defaultCard(userId, uuidv7());
    expect(card).toEqual({ cardId: defaultCard, brand: "amex", last4: "0005" });
  });

  it("no saved card: none (the plan is then a payment link)", async () => {
    expect(
      await vaultFrom("true", boundClients(env).wallet).defaultCard(uuidv7(), uuidv7()),
    ).toBeUndefined();
  });

  it("off: the wallet is never asked", async () => {
    const { userId } = await customerWithCards();
    expect(
      await vaultFrom("false", boundClients(env).wallet).defaultCard(userId, uuidv7()),
    ).toBeUndefined();
  });
});
