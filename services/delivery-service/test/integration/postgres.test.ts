import { postgresOutbox } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresDb, postgresStore } from "../../src/db";
import type { Deps } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { POLL_LIMIT } from "../../src/poll";
import { ProviderRefusal } from "../../src/provider";
import { INBOX_BINDINGS, publishAndReport } from "../../src/publisher";
import { COURIER, fakeProvider, key, meta, MINUTE, QUOTE_INPUT } from "../helpers";
import type { BookOut, QuoteOut } from "../helpers";
import type { PostgresOnly } from "./global-setup";

/**
 * What rests on Postgres itself (row locks, the clock's precision, one courier per order), run as
 * `svc_delivery_app` on the repository's migrations: the poll's turns, a webhook that lands before
 * its booking is recorded, one booking key sent twice, a courier booked for a freed order, and the
 * outbox's age. The courier is the unit tests' fake (Uber itself: uber-direct.test.ts), so this
 * needs Docker only.
 */

const database: PostgresOnly = inject("postgres");

describe.skipIf(database.skip !== undefined)(
  `delivery-service on a real Postgres${database.skip === undefined ? "" : ` (skipped: ${database.skip})`}`,
  () => {
    if (database.skip !== undefined) return;
    const connect = hyperdriveConnect(env.HYPERDRIVE);
    const store = postgresStore(connect);
    const lines: string[] = [];
    const logger = (correlationId: string) =>
      createLogger({ service: "delivery-service", correlationId, sink: (l) => lines.push(l) });
    let clock = Date.now();
    let uber = fakeProvider();

    /** The handlers as staging runs them (the poll on), on a clock this file moves. */
    const handlers = () => {
      const deps: Deps = {
        store,
        now: () => clock,
        logger,
        providers: { uber_direct: uber.provider },
        quoteTimeoutMs: 1_000,
        etaToleranceMin: () => Promise.resolve(15),
        verifyWebhook: () => Promise.resolve(true),
        pollDeliveries: true,
      };
      return createHandlers(deps);
    };
    let h = handlers();

    beforeEach(() => {
      lines.length = 0;
      uber = fakeProvider();
      uber.control.quote = () =>
        Promise.resolve({
          providerQuoteId: `dqt_${uuidv7()}`,
          feeCents: 799,
          etaAt: new Date(clock + 45 * MINUTE),
          expiresAt: new Date(clock + 15 * MINUTE),
        });
      h = handlers();
    });

    afterEach(() => {
      // The next test's poll no longer looks at this one's deliveries (its window is 6 hours).
      clock += 7 * 60 * MINUTE;
    });

    const at = (providerDeliveryId: string, status: "created" | "assigned" = "created") => ({
      providerDeliveryId,
      status,
      feeCents: 812,
    });
    const quoted = async () => {
      const q = (await h.quote({ ...QUOTE_INPUT }, meta())) as QuoteOut;
      return {
        orderId: uuidv7(),
        quoteId: q.best.quoteId,
        idempotencyKey: key(),
        courier: COURIER,
      };
    };
    const book = async (providerDeliveryId: string) => {
      uber.control.create = at(providerDeliveryId);
      const input = await quoted();
      return { input, out: (await h.book(input, meta())) as BookOut };
    };
    const webhook = async (id: string, orderId: string) =>
      (
        await h.webhook(
          new Request("https://delivery.test/webhooks/uber-direct", {
            method: "POST",
            body: JSON.stringify({
              kind: "event.delivery_status",
              id: `evt_${uuidv7()}`,
              delivery_id: id,
              status: "pickup",
              created: new Date(clock).toISOString(),
              data: { external_id: orderId },
            }),
          }),
          uuidv7(),
        )
      ).status;

    it("the poll: every delivery has its turn before any has a second, two runs at once included", async () => {
      const run = uuidv7();
      const all: string[] = [];
      for (let i = 0; i < POLL_LIMIT + 3; i += 1) {
        all.push(`del_${run}_${String(i)}`);
        await book(all.at(-1) ?? "");
        clock += 1;
      }
      uber.control.get = () => Promise.resolve(at(uber.calls.get.at(-1) ?? ""));
      clock += MINUTE;
      // Overlapping runs (a slow Uber): nearly the same list, yet no delivery is asked by both.
      await Promise.all([h.runMinutely(uuidv7()), h.runMinutely(uuidv7())]);
      expect(new Set(uber.calls.get).size).toBe(uber.calls.get.length);
      expect(uber.calls.get).toEqual(expect.arrayContaining(all.slice(0, POLL_LIMIT)));
      clock += MINUTE;
      await h.runMinutely(uuidv7());
      expect([...new Set(uber.calls.get)].sort()).toEqual([...all].sort());
    });

    it("a webhook landing before its booking is recorded: 503, then applied; of no order of ours: 200", async () => {
      const id = `del_${uuidv7()}`;
      const input = await quoted();
      let early: number | undefined;
      uber.control.create = async () => {
        early = await webhook(id, input.orderId);
        return at(id);
      };
      const out = (await h.book(input, meta())) as BookOut;
      expect(early).toBe(503);
      expect(await webhook(id, input.orderId)).toBe(200);
      expect(await h.get({ deliveryId: out.deliveryId }, meta())).toMatchObject({
        status: "assigned",
      });
      expect(await webhook(`del_${uuidv7()}`, uuidv7())).toBe(200);
      expect(await webhook(`del_${uuidv7()}`, input.orderId)).toBe(200);
      const reasons = lines.flatMap((l) => {
        const reason = (JSON.parse(l) as { reason?: string }).reason;
        return reason === undefined ? [] : [reason];
      });
      expect(reasons).toEqual(["booking", "not_ours", "other_delivery"]);
    });

    /** Uber as it books: one courier per idempotency key (our delivery id). */
    const uberBooks = () => {
      const couriers = new Map<string, ReturnType<typeof at>>();
      const create = () => {
        const deliveryId = uber.calls.create.at(-1)?.deliveryId ?? "";
        const known = couriers.get(deliveryId) ?? at(`del_${uuidv7()}`);
        couriers.set(deliveryId, known);
        return Promise.resolve(known);
      };
      return { couriers, create };
    };
    const gate = () => {
      let open: () => void = () => undefined;
      const opened = new Promise<void>((resolve) => (open = resolve));
      return {
        open: () => {
          open();
        },
        opened,
      };
    };

    it("one key sent twice, the first refused, the second's answer lost: the retry finds the same courier", async () => {
      const input = await quoted();
      const { couriers, create } = uberBooks();
      const [secondAsks, firstIsOver] = [gate(), gate()];
      let second: Promise<unknown> | undefined;
      uber.control.create = async () => {
        if (uber.calls.create.length === 1) {
          second = h.book(input, meta());
          second.catch(() => undefined);
          await secondAsks.opened;
          throw new ProviderRefusal("not_sent");
        }
        await create();
        secondAsks.open();
        await firstIsOver.opened;
        throw new Error("timeout");
      };
      await expect(h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      firstIsOver.open();
      await expect(second).rejects.toMatchObject({ code: "UNAVAILABLE" });
      uber.control.create = create;
      const out = (await h.book(input, meta())) as BookOut;
      expect(couriers.size).toBe(1);
      const row = await store.tx((tx) => tx.deliveryForOrder(input.orderId));
      expect(row).toMatchObject({
        id: out.deliveryId,
        providerDeliveryId: [...couriers.values()][0]?.providerDeliveryId,
      });
    });

    it("a retry waits for the row's lock: freed by the other connection meanwhile, it books afresh", async () => {
      const input = await quoted();
      uber.control.create = new Error("timeout");
      await expect(h.book(input, meta())).rejects.toMatchObject({ code: "UNAVAILABLE" });
      const reserved = await store.tx((tx) => tx.deliveryForOrder(input.orderId));
      const { couriers, create } = uberBooks();
      uber.control.create = create;
      // The other connection holds the row, freed but not committed.
      const [held, commit] = [gate(), gate()];
      const freeing = store.tx(async (tx) => {
        const row = await tx.delivery(reserved?.id ?? "", true);
        if (row === undefined) throw new Error("no row");
        row.status = "refused";
        await tx.saveDelivery(row);
        held.open();
        await commit.opened;
      }, "write");
      await held.opened;
      const retry = h.book(input, meta());
      retry.catch(() => undefined);
      await new Promise((r) => setTimeout(r, 500));
      expect(couriers.size).toBe(0);
      commit.open();
      await freeing;
      const out = (await retry) as BookOut;
      expect(out.deliveryId).not.toBe(reserved?.id);
      expect(couriers.size).toBe(1);
    });

    it("a courier booked for an order freed by hand is cancelled, and the order can be booked again", async () => {
      const input = await quoted();
      const [orphan, next] = [`del_${uuidv7()}`, `del_${uuidv7()}`];
      uber.control.create = async () => {
        await store.tx(async (tx) => {
          const row = await tx.deliveryForOrder(input.orderId);
          if (row !== undefined) await tx.saveDelivery({ ...row, status: "refused" });
        }, "write");
        return at(orphan);
      };
      await expect(h.book(input, meta())).rejects.toMatchObject({ code: "CONFLICT" });
      expect(uber.calls.cancel).toEqual([orphan]);
      uber.control.create = at(next);
      const out = (await h.book(input, meta())) as BookOut;
      const row = await store.tx((tx) => tx.deliveryForOrder(input.orderId));
      expect(row).toMatchObject({ id: out.deliveryId, providerDeliveryId: next });
    });

    it("the outbox: a run says how long its oldest event has waited, until its queues take them all", async () => {
      await book(`del_${uuidv7()}`);
      const db = postgresDb(connect);
      const last = () => JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
      await publishAndReport(db, {}, logger(uuidv7()));
      expect(last()).toMatchObject({ message: "outbox_publish_failed", level: "warn" });
      expect(last()["oldestMs"]).toBeGreaterThanOrEqual(0);
      const age = await db.transaction((tx) => postgresOutbox("delivery").oldestPendingAgeMs(tx));
      expect(age).toBeGreaterThanOrEqual(0);
      const queue = { send: () => Promise.resolve() };
      const bindings = Object.fromEntries(Object.values(INBOX_BINDINGS).map((n) => [n, queue]));
      // What the first run could not send waits a moment before its next try.
      for (let i = 0; i < 40 && last()["oldestMs"] !== null; i += 1) {
        await new Promise((r) => setTimeout(r, 500));
        await publishAndReport(db, bindings, logger(uuidv7()));
      }
      expect(last()).toMatchObject({ message: "outbox_published", oldestMs: null });
    });
  },
);
