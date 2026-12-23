import { env } from "cloudflare:workers";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { SYSTEM } from "../../src/deps";
import { ACCOUNT, chargeLines, refundLines } from "../../src/ledger";
import type { Line } from "../../src/ledger";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";
import { homeWeek } from "../helpers";
import { seedDb } from "./support";

/**
 * A store's reads of its own money, for real (D-126; the owner, 2026-12-23): the wallet as Wrangler
 * bundles it, called at its VendorPortalApi door as api-gateway calls it, reading Postgres as
 * `svc_wallet_app` under RLS, and asking vendor-service's real Worker (as `svc_vendor_app`) for the
 * store's timezone over the real VENDOR_SERVICE binding. The stores and their locations are seeded
 * as the test-only superuser; the sales and payouts through the wallet's own store. No Stripe.
 */

const setup: Integration = inject("integration");

if (setup.skip !== undefined) {
  describe("a store's reads of its own money", () => {
    it.skip(`not run: ${setup.skip}`, () => undefined);
  });
}

type Method = "getVendorEarnings" | "getVendorStatement" | "listVendorPayouts";
type Role = "owner" | "manager" | "staff";

describe.skipIf(setup.skip !== undefined)("a store's reads of its own money", () => {
  if (setup.skip !== undefined) return;
  const bindings = env as unknown as {
    HYPERDRIVE: Hyperdrive;
    WALLET_PORTAL: Record<Method, (input: unknown, meta: unknown) => Promise<unknown>>;
  };
  const store = postgresStore(hyperdriveConnect(bindings.HYPERDRIVE));
  let db: Awaited<ReturnType<typeof seedDb>>;

  /** A store, its locations from the oldest, each in its own timezone. */
  async function makeStore(status: string, timezones: string[]): Promise<string> {
    const vendorId = uuidv7();
    await db.query(
      `insert into vendors.vendors (id, kind, legal_name, display_name, status, status_reason, closed_at)
       values ($1, 'product', 'Days Inc.', 'Days', $2::text, 'test', case when $2::text = 'closed' then now() end)`,
      [vendorId, status],
    );
    // Written newest first: only `created_at` says which is the first.
    for (const [i, timezone] of [...timezones.entries()].reverse()) {
      await db.query(
        `insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code,
           timezone, created_at)
         values ($1, $2, '1 Main St', 'Toronto', 'ON', 'M5V 2T6', $3, now() + $4 * interval '1 day')`,
        [uuidv7(), vendorId, timezone, i],
      );
    }
    return vendorId;
  }

  /** A charged sale of the store, as `capture` leaves its hold. */
  async function sale(
    vendorId: string,
    at: string,
    subtotalCents: number,
    chargedCents = subtotalCents,
  ) {
    const hold = {
      id: uuidv7(),
      userId: uuidv7(),
      refType: "order" as const,
      refId: uuidv7(),
      part: "order" as const,
      kind: "card" as const,
      heldCents: chargedCents,
      amountCents: chargedCents,
      pointsUsed: 0,
      savedCardId: uuidv7(),
      stripePaymentIntentId: `pi_it${uuidv7().replaceAll("-", "")}`,
      status: "held" as const,
      capturedCents: 0,
      refundedCents: 0,
      pointsReturned: 0,
      pointsEarned: 0,
      pointsClawedBack: 0,
      itemsSubtotalCents: 0,
      vendorTaxCents: 0,
      commissionCents: 0,
      createdAt: new Date(at),
    };
    await store.tx(
      SYSTEM,
      async (tx) => {
        await tx.insertHold(hold);
        await tx.saveHold({
          ...hold,
          status: "captured",
          vendorId,
          capturedCents: chargedCents,
          itemsSubtotalCents: subtotalCents,
          commissionCents: subtotalCents / 20,
          capturedAt: new Date(at),
        });
      },
      "write",
    );
    return hold;
  }

  /**
   * An order of 5182 (4000 of items, so 3800 for the store) and its refunds, with the ledger lines
   * src/ledger.ts makes for each, posted as `capture` and `refund` post them.
   */
  async function refundedSale(
    vendorId: string,
    at: string,
    refunds: { at: string; reason: "customer_cancelled" | "vendor_declined"; cents: number }[],
  ) {
    const hold = await sale(vendorId, at, 4000, 5182);
    const ref = { refType: hold.refType, refId: hold.refId };
    const charged = chargeLines(
      {
        vendorId,
        itemsSubtotalCents: 4000,
        vendorCollectedTaxCents: 0,
        platformRemittedItemsTaxCents: 0,
        commissionBps: 500,
        commissionCents: 200,
        serviceFeeCents: 250,
        feesTaxCents: 133,
        deliveryFeeShownCents: 799,
        deliveryBookedFeeCents: 799,
        deliveryProvider: "uber_direct",
      },
      { source: ACCOUNT.stripeClearing, pointsCents: 0 },
    );
    await store.tx(
      SYSTEM,
      async (tx) => {
        await tx.post({
          id: uuidv7(),
          kind: "charge",
          ...ref,
          entryKey: `charge:${hold.id}`,
          lines: charged,
          createdAt: new Date(at),
        });
        const reversedBefore: Line[] = [];
        let refundedBefore = 0;
        for (const r of refunds) {
          const id = uuidv7();
          const createdAt = new Date(r.at);
          const lines = refundLines(charged, {
            reason: r.reason,
            refundedBefore,
            refundCents: r.cents,
            chargedCents: 5182,
            reversedBefore,
          });
          await tx.post({
            id: uuidv7(),
            kind: "refund",
            ...ref,
            entryKey: `refund:${id}`,
            lines,
            createdAt,
          });
          await tx.insertRefund({
            id,
            holdId: hold.id,
            userId: hold.userId,
            ...ref,
            reasonKind: r.reason,
            amountCents: r.cents,
            pointsReturned: 0,
            createdAt,
          });
          reversedBefore.push(...lines);
          refundedBefore += r.cents;
        }
      },
      "write",
    );
  }

  async function payout(vendorId: string, amountCents: number) {
    await store.tx(
      SYSTEM,
      async (tx) => {
        const row = {
          id: uuidv7(),
          vendorId,
          periodFrom: "2026-11-23",
          periodTo: "2026-11-29",
          amountCents,
          status: "pending" as const,
          createdAt: new Date("2026-11-30T12:00:00.000Z"),
        };
        await tx.insertPayout(row);
        await tx.savePayout({
          ...row,
          status: "sent",
          transferId: "tr_itDays0001",
          sentAt: new Date("2026-11-30T12:00:00.000Z"),
        });
      },
      "write",
    );
  }

  const actor = (vendorId: string, role: Role, vendorStatus: string) => ({
    kind: "vendor",
    id: uuidv7(),
    vendorId,
    role,
    locationIds: [],
    vendorStatus,
    via: "portal",
  });
  /** The answer, or the refusal's code. */
  const ask = (method: Method, input: Record<string, unknown>) =>
    bindings.WALLET_PORTAL[method](input, { correlationId: uuidv7() }).catch(
      (error: unknown) => (error as { code?: string }).code ?? String(error),
    );
  const statement = (
    vendorId: string,
    from: string,
    to: string,
    format: "json" | "csv" = "json",
    status = "approved",
  ) =>
    ask("getVendorStatement", {
      actor: actor(vendorId, "owner", status),
      period: { from, to },
      format,
    });
  const earnings = (vendorId: string, from: string, to: string, role: Role = "owner") =>
    ask("getVendorEarnings", {
      actor: actor(vendorId, role, "approved"),
      period: { from, to },
    });

  beforeAll(async () => {
    db = await seedDb(setup.seedDb);
  });
  afterAll(async () => {
    await db.end();
  });

  it("the month ends at midnight in the store's own zone: the same instants, two stores, two months", async () => {
    const toronto = await makeStore("approved", ["America/Toronto"]);
    const halifax = await makeStore("approved", ["America/Halifax"]);
    for (const vendorId of [toronto, halifax]) {
      // 23:30 on 30 November in Toronto; 00:30 on 1 December in Halifax; 1 December in UTC.
      await sale(vendorId, "2026-12-01T04:30:00.000Z", 4000);
    }
    const november = ["2026-11-01", "2026-11-30"] as const;
    const december = ["2026-12-01", "2026-12-31"] as const;
    for (const [vendorId, timezone, inNovember, inDecember] of [
      [toronto, "America/Toronto", 4000, 0],
      [halifax, "America/Halifax", 0, 4000],
    ] as const) {
      for (const [[from, to], salesCents] of [
        [november, inNovember],
        [december, inDecember],
      ] as const) {
        const label = `${timezone} ${from}`;
        expect(await earnings(vendorId, from, to), label).toMatchObject({ timezone, salesCents });
        expect(await statement(vendorId, from, to), label).toMatchObject({
          timezone,
          lines: [{ period: { from, to }, salesCents, commissionCents: salesCents / 20 }],
        });
        const csv = (await statement(vendorId, from, to, "csv")) as {
          timezone: string;
          csv: string;
        };
        expect(csv.timezone, label).toBe(timezone);
        expect(csv.csv.split("\r\n")[1], label).toContain(`"${String(salesCents)}"`);
      }
    }
  });

  it("both days the clocks change, to the millisecond (23 and 25 hours)", async () => {
    const vendorId = await makeStore("approved", ["America/Toronto"]);
    for (const [start, end] of [
      ["2026-03-08T05:00:00.000Z", "2026-03-09T03:59:59.999Z"],
      ["2026-11-01T04:00:00.000Z", "2026-11-02T04:59:59.999Z"],
    ] as const) {
      await sale(vendorId, new Date(Date.parse(start) - 1).toISOString(), 1000);
      await sale(vendorId, start, 2000);
      await sale(vendorId, end, 4000);
      await sale(vendorId, new Date(Date.parse(end) + 1).toISOString(), 8000);
    }
    for (const date of ["2026-03-08", "2026-11-01"]) {
      expect(await earnings(vendorId, date, date), date).toMatchObject({ salesCents: 6000 });
    }
    for (const [date, salesCents] of [
      ["2026-03-07", 1000],
      ["2026-03-09", 8000],
      ["2026-10-31", 1000],
      ["2026-11-02", 8000],
    ] as const) {
      expect(await earnings(vendorId, date, date), date).toMatchObject({ salesCents });
    }
  });

  it("locations in two zones: the whole store is cut in its first location's", async () => {
    const vendorId = await makeStore("approved", ["America/Halifax", "America/Toronto"]);
    // 1 December in Halifax, still 30 November in Toronto.
    await sale(vendorId, "2026-12-01T04:30:00.000Z", 4000);
    expect(await earnings(vendorId, "2026-12-01", "2026-12-01")).toMatchObject({
      timezone: "America/Halifax",
      salesCents: 4000,
    });
    const { from, to } = homeWeek("America/Halifax", Date.now());
    expect(await earnings(vendorId, from, to, "manager")).toMatchObject({
      timezone: "America/Halifax",
    });
  });

  it("each role on each method, for an approved, a paused and a closed store (D-047)", async () => {
    const period = { from: "2026-11-01", to: "2026-11-30" };
    for (const status of ["approved", "paused", "closed"]) {
      const vendorId = await makeStore(status, ["America/Toronto"]);
      await sale(vendorId, "2026-11-15T17:00:00.000Z", 4000);
      await sale(vendorId, new Date().toISOString(), 2000);
      await payout(vendorId, 3800);
      const thisWeek = homeWeek("America/Toronto", Date.now());
      const read = async (role: Role) => {
        const a = actor(vendorId, role, status);
        return [
          await ask("getVendorEarnings", { actor: a, period }),
          await ask("getVendorStatement", { actor: a, period, format: "json" }),
          await ask("listVendorPayouts", { actor: a, period }),
          await ask("getVendorEarnings", { actor: a, period: thisWeek }),
        ];
      };
      const [own, month, payouts, ownWeek] = await read("owner");
      expect(own, status).toMatchObject({ salesCents: 4000, paidCents: 3800 });
      expect(month, status).toMatchObject({ totalPaidCents: 3800, lines: [{ salesCents: 4000 }] });
      expect(payouts, status).toMatchObject({ items: [{ amountCents: 3800, status: "sent" }] });

      // A manager reads the week on Home; never a month, by any of the three methods.
      const refused = await read("manager");
      const week = refused.pop();
      expect(week, status).toMatchObject({ salesCents: 2000, commissionCents: 100 });
      expect(ownWeek, status).toMatchObject({ salesCents: 2000, commissionCents: 100 });
      expect(week, status).not.toHaveProperty("paidCents");
      expect(refused, status).toEqual(["FORBIDDEN", "FORBIDDEN", "FORBIDDEN"]);

      expect(await read("staff"), status).toEqual(Array(4).fill("FORBIDDEN"));

      // The database says the same, whatever the code asks: a manager's payouts are none.
      for (const [role, rows] of [
        ["owner", 1],
        ["manager", 0],
      ] as const) {
        const seen = await store.tx({ kind: "vendor", vendorId, role, status }, (tx) =>
          tx.payouts(vendorId, {}, undefined, 50),
        );
        expect(seen, `${role} of a store ${status}`).toHaveLength(rows);
      }
    }
  });

  it("refunds are what the ledger took off the store, in the month they were made there (the owner, 2026-12-23)", async () => {
    for (const status of ["approved", "paused", "closed"]) {
      const vendorId = await makeStore(status, ["America/Toronto"]);
      await refundedSale(vendorId, "2026-11-15T17:00:00.000Z", [
        // 23:30 on 30 November in Toronto: half of the order, so half of the store's 3800.
        { at: "2026-12-01T04:30:00.000Z", reason: "customer_cancelled", cents: 2591 },
        // 00:30 on 1 December there: the store's fault, but only 1900 is left of its share.
        { at: "2026-12-01T05:30:00.000Z", reason: "vendor_declined", cents: 2591 },
      ]);
      // Another store's refund is never this one's.
      await refundedSale(
        await makeStore("approved", ["America/Toronto"]),
        "2026-11-15T17:00:00.000Z",
        [{ at: "2026-11-16T17:00:00.000Z", reason: "vendor_declined", cents: 500 }],
      );
      for (const [from, to, salesCents, refundsCents] of [
        ["2026-11-01", "2026-11-30", 4000, 1900],
        ["2026-12-01", "2026-12-31", 0, 1900],
      ] as const) {
        const label = `${status} ${from}`;
        expect(await statement(vendorId, from, to, "json", status), label).toMatchObject({
          lines: [{ salesCents, refundsCents }],
        });
        expect(await statement(vendorId, from, to, "csv", status), label).toMatchObject({
          csv: expect.stringContaining(`"${String(refundsCents)}"`) as string,
        });
        expect(
          await ask("getVendorEarnings", {
            actor: actor(vendorId, "owner", status),
            period: { from, to },
          }),
          label,
        ).toMatchObject({ salesCents, refundsCents });
      }
      // The same figure on a manager's Home, for a refund made this week.
      const now = new Date().toISOString();
      await refundedSale(vendorId, now, [{ at: now, reason: "customer_cancelled", cents: 2591 }]);
      expect(
        await ask("getVendorEarnings", {
          actor: actor(vendorId, "manager", status),
          period: homeWeek("America/Toronto", Date.now()),
        }),
        `${status} manager`,
      ).toMatchObject({ salesCents: 4000, refundsCents: 1900 });
    }
  });

  it("no zone from vendor-service (a store with no location): UNAVAILABLE, never UTC's figures; payouts still answer", async () => {
    const vendorId = await makeStore("approved", []);
    await sale(vendorId, "2026-11-15T17:00:00.000Z", 4000);
    await payout(vendorId, 3800);
    expect(await earnings(vendorId, "2026-11-01", "2026-11-30")).toBe("UNAVAILABLE");
    expect(await statement(vendorId, "2026-11-01", "2026-11-30")).toBe("UNAVAILABLE");
    expect(
      await ask("listVendorPayouts", { actor: actor(vendorId, "owner", "approved") }),
    ).toMatchObject({ items: [{ amountCents: 3800 }] });
  });

  it("a timezone sent by a page is refused", async () => {
    const vendorId = await makeStore("approved", ["America/Toronto"]);
    expect(
      await ask("getVendorEarnings", {
        actor: actor(vendorId, "owner", "approved"),
        period: { from: "2026-11-01", to: "2026-11-30" },
        timezone: "America/Vancouver",
      }),
    ).toBe("VALIDATION_FAILED");
  });
});
