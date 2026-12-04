import type { Envelope } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { hyperdriveConnect, postgresStore, withActor } from "../../src/db";
import { boundClients } from "../../src/index";
import type { OrderRow, Store } from "../../src/store";
import {
  ADDRESS_ID,
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  must,
  PALM,
  pinVerified,
  preparing,
  refusal,
  setup,
  staff,
  STAFF_A,
  STAFF_B,
} from "../helpers";
import type { DraftOut } from "../helpers";

/**
 * The order flows end to end on the real store (Postgres through Hyperdrive as svc_orders_app),
 * calling the merged services as their real Workers on this Worker's bindings: auth-security-service
 * (the spend allowance and the PIN link), vendor-service (the store, seeded by
 * test/bindings/seed.sql) and delivery-service. Stand-ins, each for a reason:
 * - wallet-payments-service and catalogue-quotes-service: not built yet (steps 12 and 11), so their
 *   calls are test/helpers.ts fakes, and the wallet's calls are what these tests read back;
 * - user-service: it has no entrypoint for this service yet (a user-service change and an
 *   allow-list row, the owner's), so listAddresses is a fake;
 * - the events other services send (`pin.verified`, the courier's) are built here, as their
 *   producers would send them (no queue consumer is bound yet).
 * Uber Direct only in its sandbox, with the Test app's TEST_UBER_DIRECT_* keys; without them the delivery flow is
 * skipped and says so (the real delivery-service then quotes nothing).
 */
const SANDBOX = (env as unknown as Record<string, unknown>)["UBER_SANDBOX"] === "1";
const SYSTEM = { kind: "system" } as const;

function real() {
  const t = setup();
  const connect = hyperdriveConnect(env.HYPERDRIVE);
  const store = postgresStore(connect);
  (t.deps as { store: Store }).store = store;
  Object.assign(t.deps.clients, boundClients(env));
  return {
    ...t,
    row: async (id: string): Promise<OrderRow> =>
      must(await store.tx(SYSTEM, (tx) => tx.order(id))),
    statuses: async (id: string) =>
      (await store.tx(SYSTEM, (tx) => tx.statusEvents("order", id))).map((e) => e.to),
    /** This order's events in the outbox, oldest first. */
    outbox: (id: string, type?: string) =>
      withActor(connect, SYSTEM, async (db) =>
        (
          await db.query(
            `select envelope from orders.outbox where envelope->'data'->>'orderId' = $1
             and ($2::text is null or type = $2) order by id`,
            [id, type ?? null],
          )
        ).rows.map((r) => (r as { envelope: Envelope }).envelope),
      ),
    sql: (text: string, values: unknown[]) =>
      withActor(connect, SYSTEM, async (db) => (await db.query(text, values)).rows),
  };
}
type R = ReturnType<typeof real>;

const accept = (t: R, ref: string) =>
  t.h.accept({ ref, actor: staff(), idempotencyKey: key("accept") }, meta());

const SWEEP = "00000000-0000-7000-8000-000000000099";
const allDone = (row: OrderRow) => row.settlements.every((s) => s.done === true);

describe("pickup, from the summary to the hand-over (real store, auth and vendor Workers)", () => {
  it("summary, PIN link, confirmed, accepted, ready, collected and charged once", async () => {
    const t = real();
    const d = await draft(t, { fulfilment: "pickup" });
    // Priced against vendor-service's own store (seed.sql): approved, pickup on.
    expect(d).toMatchObject({
      status: "SUMMARY_SHOWN",
      paymentPlan: { walletCents: d.totals.totalCents, linkCents: 0 },
    });
    const link = (await t.h.requestConfirmation(
      { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
      meta(),
    )) as { pinLinkUrl: string };
    // A real PIN link from auth-security-service (its OrderBookingApi), after its allowance check.
    expect(link.pinLinkUrl).toMatch(/^https:\/\/heydovo\.test\/l\/[A-Za-z0-9_-]+$/);
    await pinVerified(t, d.draftId, d.totals.totalCents, d.summaryHash);
    await accept(t, d.ref);
    await t.h.markReady({ ref: d.ref, actor: staff(), idempotencyKey: key("ready") }, meta());

    // The pickup code leaves only in `order.ready`; it is stored nowhere else, never logged.
    const [ready] = await t.outbox(d.draftId, "order.ready");
    const code = must((ready?.data as { pickupCode?: string }).pickupCode);
    expect(code).toMatch(/^[A-Z2-9]{6}$/);
    const stored = [
      await t.row(d.draftId),
      (await t.outbox(d.draftId)).filter((e) => e.type !== "order.ready"),
      await t.statuses(d.draftId),
      await t.sql("select response from orders.idempotency", []),
    ];
    expect(JSON.stringify(stored)).not.toContain(code);
    expect(t.lines.join("\n")).not.toContain(code);

    await t.h.verifyPickupCode(
      { ref: d.ref, pickupCode: code, actor: staff(STAFF_B, "sms"), idempotencyKey: key() },
      meta(),
    );
    const done = await t.row(d.draftId);
    expect(done.status).toBe("COMPLETED");
    expect(done.pickupCodeHash).toBeUndefined();
    expect(allDone(done)).toBe(true);
    expect(await t.statuses(d.draftId)).toEqual([
      "DRAFT",
      "SUMMARY_SHOWN",
      "AWAITING_PAYMENT",
      "CONFIRMED",
      "ACCEPTED",
      "PREPARING",
      "READY_FOR_PICKUP",
      "COLLECTED",
      "COMPLETED",
    ]);
    // Stand-in (wallet not built): the one charge, with its splits.
    const captures = t.calls(t.fakes.wallet, "capture");
    expect(captures).toHaveLength(1);
    expect(captures[0]).toMatchObject({
      holdId: done.holdId,
      splits: {
        itemsSubtotalCents: 1997,
        commissionBps: 500,
        commissionCents: 100,
        serviceFeeCents: 250,
        deliveryFeeShownCents: 0,
      },
    });
    expect(await t.outbox(d.draftId, "order.collected")).toHaveLength(1);
    expect(await t.outbox(d.draftId, "order.completed")).toHaveLength(1);
    // Single use.
    const again = await refusal(
      t.h.verifyPickupCode(
        { ref: d.ref, pickupCode: code, actor: staff(), idempotencyKey: key() },
        meta(),
      ),
    );
    expect(again.code).toBe("INVALID_TRANSITION");
  });
});

describe("nobody accepts in time (§5)", () => {
  it("a reply after the accept timeout auto-cancels, says so, and releases everything", async () => {
    const t = real();
    const d = await confirmed(t, { fulfilment: "pickup" });
    t.advance(11 * MINUTE);
    const late = await refusal(
      t.h.accept({ ref: d.ref, actor: staff(STAFF_A, "sms"), idempotencyKey: key() }, meta()),
    );
    expect(late.code).toBe("INVALID_TRANSITION");
    expect(late.details).toMatchObject({ current: "AUTO_CANCELLED" });
    const row = await t.row(d.draftId);
    expect(row.status).toBe("AUTO_CANCELLED");
    expect(allDone(row)).toBe(true);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ holdId: row.holdId, amountCents: d.totals.totalCents }),
    ]);
    const [cancelled] = await t.outbox(d.draftId, "order.cancelled");
    expect(cancelled?.data).toMatchObject({ by: "system", refundCents: d.totals.totalCents });
  });

  it("the sweep auto-cancels the order nobody accepted, and expires a summary after 30 minutes (not at 29)", async () => {
    const t = real();
    const d = await confirmed(t, { fulfilment: "pickup" });
    const shown = await draft(t, { fulfilment: "pickup" });
    t.advance(11 * MINUTE);
    await t.h.runDue(SWEEP);
    const cancelled = await t.row(d.draftId);
    expect(cancelled.status).toBe("AUTO_CANCELLED");
    expect(allDone(cancelled)).toBe(true);
    expect((await t.row(shown.draftId)).status).toBe("SUMMARY_SHOWN");
    t.advance(18 * MINUTE);
    await t.h.runDue(SWEEP);
    expect((await t.row(shown.draftId)).status).toBe("SUMMARY_SHOWN");
    t.advance(2 * MINUTE);
    await t.h.runDue(SWEEP);
    expect((await t.row(shown.draftId)).status).toBe("EXPIRED");
  });
});

describe("a changed draft (§4)", () => {
  it("re-priced with fewer items: a new summary, the dropped line kept as removed", async () => {
    const t = real();
    const d = await draft(t, { fulfilment: "pickup" });
    const next = (await t.h.updateDraft(
      { draftId: d.draftId, items: [{ productId: PALM, qty: 1 }], idempotencyKey: key("u") },
      meta(),
    )) as DraftOut;
    expect(next).toMatchObject({ draftId: d.draftId, totals: { itemsSubtotalCents: 899 } });
    expect(next.summaryHash).not.toBe(d.summaryHash);
    expect((await t.row(d.draftId)).lines).toHaveLength(1);
    const lines = await t.sql(
      "select status from orders.order_items where order_id = $1 order by position",
      [d.draftId],
    );
    expect(lines).toEqual([{ status: "ok" }, { status: "removed" }]);
    const old = await refusal(
      t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("c") },
        meta(),
      ),
    );
    expect(old.code).toBe("SUMMARY_CHANGED");
    expect(
      await t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: next.summaryHash, idempotencyKey: key("c") },
        meta(),
      ),
    ).toMatchObject({ status: "AWAITING_PAYMENT", paymentPlan: { walletCents: 899 + 280 } });
  });
});

describe("cancellations (§12)", () => {
  const cancel = (t: R, refId: string, by: string, confirm: boolean) =>
    t.h.cancel(
      { refId, by, reason: "changed my mind", confirm, idempotencyKey: key() },
      meta(),
    ) as Promise<{ cancelled: boolean; refundCents: number; keptCents: number }>;

  it("the customer, before the vendor accepts: the whole hold released", async () => {
    const t = real();
    const d = await confirmed(t, { fulfilment: "pickup" });
    const total = d.totals.totalCents;
    expect(await cancel(t, d.draftId, "user", false)).toEqual({
      cancelled: false,
      refundCents: total,
      keptCents: 0,
    });
    expect((await t.row(d.draftId)).status).toBe("CONFIRMED");
    expect(await cancel(t, d.draftId, "user", true)).toMatchObject({
      cancelled: true,
      refundCents: total,
    });
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(allDone(row)).toBe(true);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ holdId: row.holdId, amountCents: total }),
    ]);
    const [event] = await t.outbox(d.draftId, "order.cancelled");
    expect(event?.data).toMatchObject({ by: "user", refundCents: total });
  });

  it("staff, after the vendor accepted: the rest released, the prepared part charged", async () => {
    const t = real();
    const d = await preparing(t, { fulfilment: "pickup" });
    const out = await cancel(t, d.draftId, "staff", true);
    expect(out.cancelled).toBe(true);
    expect(out.keptCents).toBeGreaterThan(0);
    expect(out.refundCents + out.keptCents).toBe(d.totals.totalCents);
    const row = await t.row(d.draftId);
    expect(row.status).toBe("CANCELLED");
    expect(allDone(row)).toBe(true);
    expect(t.calls(t.fakes.wallet, "release")).toEqual([
      expect.objectContaining({ holdId: row.holdId, amountCents: out.refundCents }),
    ]);
    expect(t.calls(t.fakes.wallet, "capture")).toEqual([
      expect.objectContaining({ holdId: row.holdId }),
    ]);
    const [event] = await t.outbox(d.draftId, "order.cancelled");
    expect(event?.data).toMatchObject({ by: "staff", refundCents: out.refundCents });
  });
});

// Skipped unless the Uber Direct Test app's keys are given (vitest.bindings.config.ts checks the
// customer id is the Test app's before any request): the real delivery-service then has no provider.
describe.skipIf(!SANDBOX)(
  "delivery, quoted by Uber Direct's sandbox (real delivery Worker)",
  () => {
    it("a live sandbox quote prices the summary; at ready the courier waits for delivery-service's booking", async () => {
      const t = real();
      // A made-up drop-off at a Toronto public place (Nathan Phillips Square); the store is at
      // Union Station (seed.sql). user-service has no entrypoint for this service: a stand-in.
      (t.deps.clients as { users: unknown }).users = {
        listAddresses: () =>
          Promise.resolve({
            items: [
              {
                addressId: ADDRESS_ID,
                address: {
                  line1: "100 Queen St W",
                  city: "Toronto",
                  province: "ON",
                  postalCode: "M5H 2N2",
                  country: "CA",
                },
                isDefault: true,
              },
            ],
          }),
      };
      const d = await preparing(t, { fulfilment: "delivery" });
      expect(d.totals.deliveryFeeCents).toBeGreaterThan(0);
      const quoted = await t.row(d.draftId);
      expect(quoted.quoteId).toBeDefined();
      await t.h.markReady(
        { ref: d.ref, actor: staff(STAFF_A, "link"), idempotencyKey: key("ready") },
        meta(),
      );
      // delivery-service cannot book yet (the courier's details, docs/PENDING.md "Delivery"): no
      // courier is created at Uber, and the order waits for the sweep to book it.
      const waiting = await t.row(d.draftId);
      expect(waiting.status).toBe("READY");
      expect(waiting.courierPending).toBe(true);
      expect(waiting.deliveryId).toBeUndefined();
      // Nothing was created, so nothing is left to cancel; the order itself is cancelled by staff.
      await t.h.cancel(
        {
          refId: d.draftId,
          by: "staff",
          reason: "test done",
          confirm: true,
          idempotencyKey: key(),
        },
        meta(),
      );
      expect((await t.row(d.draftId)).status).toBe("CANCELLED");
    });
  },
);
