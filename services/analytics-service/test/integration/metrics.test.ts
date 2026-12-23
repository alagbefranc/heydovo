import { env } from "cloudflare:workers";
import { inject, beforeAll, describe, expect, it } from "vitest";

import { asSystem, errorFields } from "../../src/db";
import { uuidv7 } from "../../src/lib/ids";
import { createReports, ORDERS_SQL, REPORT_TIME_ZONE } from "../../src/metrics";
import { pseudonymiserFrom } from "../../src/pseudonym";
import {
  absorbed,
  accepted,
  cancelled,
  completed,
  confirmed,
  connect,
  declined,
  drafted,
  HOUR,
  ids,
  MINUTE,
  overCapCancelled,
  refunded,
  registered,
  sql,
  take,
  updated,
  verified,
  wholeOrder,
  wipe,
} from "./helpers";

const { skip } = inject("integration");

/** Reports read as the Worker's own role, on a clock three weeks after the events. */
const NOW = Date.parse("2027-04-01T12:00:00.000Z");
const reports = createReports({
  connect,
  pseudonymise: pseudonymiserFrom(env as unknown as Record<string, unknown>),
  now: () => NOW,
});

/** Noon in Toronto on a day of March 2027, before the clocks change on the 14th. */
const noon = (day: number) => Date.UTC(2027, 2, day, 17);
const WEEK = { from: "2027-03-01", to: "2027-03-07" };

describe.skipIf(skip !== undefined)(`the reports ${skip ?? ""}`, () => {
  const ada = uuidv7();
  const bo = uuidv7();
  const cy = uuidv7();
  const dee = uuidv7();
  const fast = uuidv7();
  const slow = uuidv7();

  beforeAll(async () => {
    await wipe();
    const adaFirst = ids({ userId: ada, vendorId: fast });
    const adaSecond = ids({ userId: ada, vendorId: slow });
    const boFirst = ids({ userId: bo, vendorId: fast });
    const boDeclined = ids({ userId: bo, vendorId: slow });
    const cyLapsed = ids({ userId: cy, vendorId: slow });
    const cyWithdrawn = ids({ userId: cy, vendorId: slow });
    const cyWaiting = ids({ userId: cy, vendorId: fast });
    const cyDraft = ids({ userId: cy, vendorId: fast });
    await take([
      // Ada: every step, two orders on two days, one refunded in part.
      registered(ada, noon(1)),
      updated(ada, ["firstName"], noon(1) + MINUTE),
      updated(ada, ["addresses"], noon(1) + 2 * MINUTE),
      verified(ada, noon(1) + 10 * MINUTE),
      ...wholeOrder(adaFirst, noon(1) + 58 * MINUTE, 3000),
      ...wholeOrder(adaSecond, noon(3), 1001),
      refunded(adaFirst, noon(2), 400),
      refunded(adaFirst, noon(2) + HOUR, 100, { reasonKind: "goodwill" }),
      // Bo: no name given; first order a day later; then a declined one.
      registered(bo, noon(2)),
      updated(bo, ["addresses"], noon(2) + MINUTE),
      verified(bo, noon(2) + 5 * MINUTE),
      ...wholeOrder(boFirst, noon(3) - 2 * MINUTE, 2000),
      absorbed(boFirst, noon(3) + 20 * MINUTE, 700),
      drafted(boDeclined, noon(4)),
      confirmed(boDeclined, noon(4) + 4 * MINUTE),
      declined(boDeclined, noon(4) + 6 * MINUTE),
      cancelled(boDeclined, noon(4) + 6 * MINUTE, "system"),
      // Cy: verified, never completed an order.
      registered(cy, noon(3)),
      updated(cy, ["firstName", "addresses"], noon(3) + MINUTE),
      verified(cy, noon(3) + 5 * MINUTE),
      drafted(cyLapsed, noon(5)),
      confirmed(cyLapsed, noon(5) + 6 * MINUTE),
      cancelled(cyLapsed, noon(5) + 16 * MINUTE, "system"),
      drafted(cyWithdrawn, noon(5) + HOUR),
      confirmed(cyWithdrawn, noon(5) + HOUR + 2 * MINUTE),
      cancelled(cyWithdrawn, noon(5) + HOUR + 3 * MINUTE, "user"),
      drafted(cyWaiting, noon(6)),
      confirmed(cyWaiting, noon(6) + 2 * MINUTE),
      drafted(cyDraft, noon(7)),
      // Dee only wrote once.
      registered(dee, noon(4)),
      // Another week, for nobody's report but the boundary's.
      ...wholeOrder(ids({ userId: ada, vendorId: fast }), noon(9), 9000),
      refunded(ids(), noon(9), 50, { refType: "booking" }),
      overCapCancelled(ids(), noon(9), 1900),
    ]);
  });

  it("counts orders and money per day, with the days that had none", async () => {
    const report = await reports.orders(WEEK, "day");
    expect(report.timeZone).toBe("America/Toronto");
    expect(report.buckets.map((b) => [b.start, b.confirmed, b.completed, b.gmvCents])).toEqual([
      ["2027-03-01", 1, 1, 3000],
      ["2027-03-02", 0, 0, 0],
      ["2027-03-03", 2, 2, 3001],
      ["2027-03-04", 1, 0, 0],
      ["2027-03-05", 2, 0, 0],
      ["2027-03-06", 1, 0, 0],
      ["2027-03-07", 0, 0, 0],
    ]);
    expect(report.totals).toEqual({
      confirmed: 7,
      completed: 3,
      withoutAmounts: 0,
      gmvCents: 6001,
      serviceFeeCents: 750,
      // 6001 / 3 = 2000.33…
      averageOrderCents: 2000,
    });
  });

  it("adds up weeks from Monday and months, only the days asked for", async () => {
    const weeks = await reports.orders({ from: "2027-03-03", to: "2027-03-10" }, "week");
    expect(weeks.buckets.map((b) => [b.start, b.confirmed, b.gmvCents])).toEqual([
      ["2027-03-01", 6, 3001],
      ["2027-03-08", 1, 9000],
    ]);
    const months = await reports.orders({ from: "2027-02-01", to: "2027-03-31" }, "month");
    expect(months.buckets.map((b) => [b.start, b.completed, b.gmvCents])).toEqual([
      ["2027-02-01", 0, 0],
      ["2027-03-01", 4, 15_001],
    ]);
  });

  it("counts customers who completed an order, and those who came back", async () => {
    expect(await reports.customers(WEEK)).toEqual({
      customers: 2,
      repeatCustomers: 1,
      repeatRateBps: 5000,
      ordersWithoutPerson: 0,
    });
  });

  it("follows the people who registered through each step, and where they stopped", async () => {
    const report = await reports.onboarding(WEEK);
    expect(report.steps).toEqual([
      { step: "registered", reached: 4, dropped: 0 },
      { step: "named", reached: 2, dropped: 2 },
      { step: "address_saved", reached: 3, dropped: 0 },
      { step: "verified", reached: 3, dropped: 0 },
      { step: "summary_shown", reached: 3, dropped: 0 },
      { step: "order_confirmed", reached: 3, dropped: 0 },
      { step: "order_completed", reached: 2, dropped: 1 },
    ]);
    // Ada 1 h, Bo 24 h, Cy 48 h 6 min.
    expect(report.timeToFirstOrder.medianSeconds).toBe(86_400);
    expect(report.timeToFirstOrder.p90Seconds).toBe(86_400 + Math.round(0.8 * 86_760));
  });

  it("times a first summary to its confirmation", async () => {
    expect(await reports.confirmations(WEEK)).toEqual({
      summaries: 8,
      confirmed: 7,
      confirmedRateBps: 8750,
      medianSeconds: 120,
      p90Seconds: 288,
    });
  });

  it("rates how vendors answered, counting only orders they had the chance to answer", async () => {
    expect(await reports.vendorAnswers(WEEK)).toEqual({
      asked: 7,
      accepted: 3,
      declined: 1,
      lapsed: 1,
      withdrawn: 1,
      waiting: 1,
      acceptRateBps: 6000,
      medianAcceptSeconds: 180,
    });
  });

  it("rates one vendor, and answers nothing for one it never saw", async () => {
    expect(await reports.vendorAnswers(WEEK, slow)).toMatchObject({
      asked: 4,
      accepted: 1,
      declined: 1,
      lapsed: 1,
      withdrawn: 1,
      acceptRateBps: 3333,
    });
    expect(await reports.vendorAnswers(WEEK, uuidv7())).toEqual({
      asked: 0,
      accepted: 0,
      declined: 0,
      lapsed: 0,
      withdrawn: 0,
      waiting: 0,
      acceptRateBps: null,
      medianAcceptSeconds: null,
    });
    // Asking about an unknown vendor stores nothing of it.
    expect(
      await sql("select count(*)::int as n from analytics.pseudonyms where kind = 'vendor'"),
    ).toEqual([{ n: 2 }]);
  });

  it("adds up refunds by reason, and the share of completed orders that had one", async () => {
    expect(await reports.refunds(WEEK)).toEqual({
      byReason: [
        { refType: "order", reasonKind: "goodwill", refunds: 1, amountCents: 100 },
        { refType: "order", reasonKind: "item_issue", refunds: 1, amountCents: 400 },
      ],
      completedOrders: 3,
      refundedOrders: 1,
      refundRateBps: 3333,
    });
  });

  it("adds up the orders over the absorb cap by what happened", async () => {
    expect(await reports.overCap({ from: "2027-03-01", to: "2027-03-31" })).toEqual([
      { outcome: "absorbed", cause: "no_reply", orders: 1, riseCents: 700 },
      { outcome: "cancelled", cause: "payment_not_completed", orders: 1, riseCents: 1900 },
    ]);
  });

  it("has no rate, average or median of nothing", async () => {
    const empty = { from: "2027-01-01", to: "2027-01-02" };
    expect((await reports.orders(empty, "day")).totals).toEqual({
      confirmed: 0,
      completed: 0,
      withoutAmounts: 0,
      gmvCents: 0,
      serviceFeeCents: 0,
      averageOrderCents: null,
    });
    expect(await reports.customers(empty)).toMatchObject({ customers: 0, repeatRateBps: null });
    expect((await reports.onboarding(empty)).timeToFirstOrder).toEqual({
      medianSeconds: null,
      p90Seconds: null,
    });
    expect(await reports.confirmations(empty)).toMatchObject({ confirmedRateBps: null });
    expect(await reports.refunds(empty)).toEqual({
      byReason: [],
      completedOrders: 0,
      refundedOrders: 0,
      refundRateBps: null,
    });
    expect(await reports.overCap(empty)).toEqual([]);
  });

  it("says so when a completed order's amounts have not arrived, and leaves it out of the average", async () => {
    const known = ids();
    const unknown = ids();
    const at = Date.parse("2027-02-10T17:00:00.000Z");
    await take([
      confirmed(known, at, 1000),
      accepted(known, at + MINUTE),
      completed(known, at + HOUR),
      completed(unknown, at + HOUR),
    ]);
    expect((await reports.orders({ from: "2027-02-10", to: "2027-02-10" }, "day")).totals).toEqual({
      confirmed: 1,
      completed: 2,
      withoutAmounts: 1,
      gmvCents: 1000,
      serviceFeeCents: 250,
      averageOrderCents: 1000,
    });
  });

  it("cuts days at midnight in Toronto, in winter and after the clocks change", async () => {
    // 23:30 and 00:30 local, on both sides of midnight: UTC-5 in January, UTC-4 in late March.
    const late = [Date.UTC(2027, 0, 21, 4, 30), Date.UTC(2027, 2, 21, 3, 30)];
    await take(late.flatMap((at) => [confirmed(ids(), at), confirmed(ids(), at + HOUR)]));
    for (const [from, to] of [
      ["2027-01-20", "2027-01-21"],
      ["2027-03-20", "2027-03-21"],
    ] as const) {
      const { buckets } = await reports.orders({ from, to }, "day");
      expect(buckets.map((b) => [b.start, b.confirmed])).toEqual([
        [from, 1],
        [to, 1],
      ]);
    }
  });

  it.each([
    ["the wrong way round", { from: "2027-03-02", to: "2027-03-01" }],
    ["not dates", { from: "yesterday", to: "today" }],
    ["longer than a year and a day", { from: "2026-01-01", to: "2027-03-01" }],
    ["older than the reports go back", { from: "2025-03-31", to: "2025-04-30" }],
  ])("refuses a period %s", async (_what, period) => {
    await expect(reports.customers(period)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it.each(["hour", "year", "", undefined, "day' or 'week"])(
    "refuses to cut a period by anything but day, week or month: %s",
    async (bucket) => {
      await expect(reports.orders(WEEK, bucket as never)).rejects.toMatchObject({
        code: "VALIDATION_FAILED",
      });
    },
  );

  it("stops a report on the server, not only here, when it takes too long", async () => {
    const error: unknown = await asSystem(connect, (db) =>
      db.query("select pg_sleep(20) as endless_report", []),
    ).catch((e: unknown) => e);
    // query_canceled: Postgres itself gave up, before this side did.
    expect(errorFields(error)).toMatchObject({ sqlState: "57014" });
    expect(
      await sql(`select 1 from pg_stat_activity where state = 'active'
        and query like '%endless_report%' and pid <> pg_backend_pid()`),
    ).toEqual([]);
  });

  it("finds a day's orders by index, not by reading them all", async () => {
    await sql(`insert into analytics.orders (order_id, last_at, confirmed_at, completed_at)
      select gen_random_uuid(), t, t, t from (
        select timestamptz '2025-01-01' + n * interval '10 minutes' as t
        from generate_series(1, 20000) n) x`);
    await sql("analyze analytics.orders");
    const plan = await asSystem(connect, async (db) =>
      JSON.stringify(
        (
          await db.query(`explain ${ORDERS_SQL}`, [
            "2025-02-01",
            "2025-02-01",
            REPORT_TIME_ZONE,
            "day",
          ])
        ).rows,
      ),
    );
    expect(plan).toContain("orders_confirmed");
    expect(plan).toContain("orders_completed");
    expect(plan).not.toContain("Seq Scan on orders");
    await wipe();
  });
});
