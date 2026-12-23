import { Period } from "@heydovo/contracts";
import { z } from "zod";

import { asSystem, findSubject } from "./db";
import type { Connect, Queryable } from "./db";
import { refuse } from "./refuse";
import type { Pseudonymise } from "./pseudonym";

/**
 * The reports (services/analytics-service/CLAUDE.md, "Reports": each number's definition and its
 * limits). Read from the facts when asked, never kept as running totals, so an event that arrives
 * late lands in the day it happened. No caller yet: admin-service's read methods wait for a
 * contract. Nothing here returns a row about one person or one order, nor any id.
 *
 * Every day, week and month is cut at midnight in `REPORT_TIME_ZONE`, this constant alone; weeks
 * start on Monday. The first and last week or month count only the days asked for.
 */
export const REPORT_TIME_ZONE = "America/Toronto";

/**
 * How far back a report may start. A fact is kept a month longer than that after the last event
 * about its order or person (src/jobs.ts), so nothing a report counts by has been deleted yet.
 */
export const REPORT_MONTHS = 24;
/** A year and a day: a month against the same month of the year before still fits. */
const MAX_DAYS = 366;

const Bucket = z.enum(["day", "week", "month"]);
export type Bucket = z.output<typeof Bucket>;

/** `column` falls on one of the local days $1 to $2, in the time zone $3. */
const within = (column: string) => `${column} >= ($1::date)::timestamp at time zone $3
  and ${column} < ($2::date + 1)::timestamp at time zone $3`;

export const ORDERS_SQL = `with buckets as (
  select generate_series(date_trunc($4::text, ($1::date)::timestamp), ($2::date)::timestamp,
  ('1 ' || $4::text)::interval) as start),
  confirmed as (select date_trunc($4::text, o.confirmed_at at time zone $3) as start,
  count(*) as confirmed from analytics.orders o where ${within("o.confirmed_at")} group by 1),
  completed as (select date_trunc($4::text, o.completed_at at time zone $3) as start,
  count(*) as completed, count(*) filter (where o.items_cents is null) as without_amounts,
  sum(o.items_cents) as gmv_cents, sum(o.service_fee_cents) as service_fee_cents
  from analytics.orders o where ${within("o.completed_at")} group by 1)
  select to_char(b.start, 'YYYY-MM-DD') as start, coalesce(n.confirmed, 0) as confirmed,
  coalesce(c.completed, 0) as completed, coalesce(c.without_amounts, 0) as without_amounts,
  coalesce(c.gmv_cents, 0) as gmv_cents, coalesce(c.service_fee_cents, 0) as service_fee_cents
  from buckets b left join confirmed n using (start) left join completed c using (start)
  order by b.start`;

export const CUSTOMERS_SQL = `select count(*) filter (where c.person_id is not null) as customers,
  count(*) filter (where c.person_id is not null and c.orders > 1) as repeat_customers,
  coalesce(sum(c.orders) filter (where c.person_id is null), 0) as orders_without_person
  from (select o.person_id, count(*) as orders from analytics.orders o
  where ${within("o.completed_at")} group by o.person_id) c`;

export const ONBOARDING_SQL = `select count(*) as registered,
  count(p.named_at) as named,
  count(p.address_at) as address_saved,
  count(p.verified_at) as verified,
  count(f.drafted_at) as summary_shown,
  count(f.confirmed_at) as order_confirmed,
  count(f.completed_at) as order_completed,
  count(*) filter (where p.named_at is null) as named_dropped,
  count(p.named_at) filter (where p.address_at is null) as address_saved_dropped,
  count(p.address_at) filter (where p.verified_at is null) as verified_dropped,
  count(p.verified_at) filter (where f.drafted_at is null) as summary_shown_dropped,
  count(f.drafted_at) filter (where f.confirmed_at is null) as order_confirmed_dropped,
  count(f.confirmed_at) filter (where f.completed_at is null) as order_completed_dropped,
  round(percentile_cont(0.5) within group (
  order by extract(epoch from f.confirmed_at - p.registered_at))) as median_seconds,
  round(percentile_cont(0.9) within group (
  order by extract(epoch from f.confirmed_at - p.registered_at))) as p90_seconds
  from analytics.people p left join lateral (select min(o.drafted_at) as drafted_at,
  min(o.confirmed_at) as confirmed_at, min(o.completed_at) as completed_at
  from analytics.orders o where o.person_id = p.person_id) f on true
  where ${within("p.registered_at")}`;

export const CONFIRMATIONS_SQL = `select count(*) as summaries, count(o.confirmed_at) as confirmed,
  round(percentile_cont(0.5) within group (
  order by extract(epoch from o.confirmed_at - o.drafted_at))) as median_seconds,
  round(percentile_cont(0.9) within group (
  order by extract(epoch from o.confirmed_at - o.drafted_at))) as p90_seconds
  from analytics.orders o where ${within("o.drafted_at")}`;

export const VENDOR_ANSWERS_SQL = `select count(*) as asked,
  count(*) filter (where a.answer = 'accepted') as accepted,
  count(*) filter (where a.answer = 'declined') as declined,
  count(*) filter (where a.answer = 'lapsed') as lapsed,
  count(*) filter (where a.answer = 'withdrawn') as withdrawn,
  count(*) filter (where a.answer = 'waiting') as waiting,
  round(percentile_cont(0.5) within group (order by a.seconds)) as median_accept_seconds
  from (select extract(epoch from o.accepted_at - o.confirmed_at) as seconds,
  case when o.accepted_at is not null then 'accepted'
  when o.declined_at is not null or o.cancelled_by = 'vendor' then 'declined'
  when o.cancelled_by = 'system' then 'lapsed'
  when o.cancelled_by is not null then 'withdrawn'
  else 'waiting' end as answer
  from analytics.orders o where ${within("o.confirmed_at")}
  and ($4::uuid is null or o.vendor_id = $4::uuid)) a`;

export const REFUNDS_SQL = `select r.ref_type, r.reason_kind, count(*) as refunds,
  sum(r.amount_cents) as amount_cents from analytics.refunds r where ${within("r.issued_at")}
  group by r.ref_type, r.reason_kind order by r.ref_type, r.reason_kind`;

export const REFUNDED_ORDERS_SQL = `select count(*) as completed, count(*) filter (where exists (
  select 1 from analytics.refunds r where r.order_id = o.order_id)) as refunded
  from analytics.orders o where ${within("o.completed_at")}`;

export const OVER_CAP_SQL = `select c.outcome, c.cause, count(*) as orders,
  sum(c.rise_cents) as rise_cents from analytics.over_cap c where ${within("c.occurred_at")}
  group by c.outcome, c.cause order by c.outcome, c.cause`;

/** Counts and sums arrive as text (bigint, numeric); a sum past 2^53 is refused, never rounded. */
const N = z.coerce.number().int().min(0);
/** The median or percentile of nothing is null. */
const Seconds = z.number().int().nullable();

const OrdersRow = z.object({
  start: z.string(),
  confirmed: N,
  completed: N,
  without_amounts: N,
  gmv_cents: N,
  service_fee_cents: N,
});
const CustomersRow = z.object({ customers: N, repeat_customers: N, orders_without_person: N });
const OnboardingRow = z.object({
  registered: N,
  named: N,
  address_saved: N,
  verified: N,
  summary_shown: N,
  order_confirmed: N,
  order_completed: N,
  named_dropped: N,
  address_saved_dropped: N,
  verified_dropped: N,
  summary_shown_dropped: N,
  order_confirmed_dropped: N,
  order_completed_dropped: N,
  median_seconds: Seconds,
  p90_seconds: Seconds,
});
const ConfirmationsRow = z.object({
  summaries: N,
  confirmed: N,
  median_seconds: Seconds,
  p90_seconds: Seconds,
});
const VendorAnswersRow = z.object({
  asked: N,
  accepted: N,
  declined: N,
  lapsed: N,
  withdrawn: N,
  waiting: N,
  median_accept_seconds: Seconds,
});
const RefundsRow = z.object({
  ref_type: z.enum(["order", "booking"]),
  reason_kind: z.string(),
  refunds: N,
  amount_cents: N,
});
const RefundedOrdersRow = z.object({ completed: N, refunded: N });
const OverCapRow = z.object({
  outcome: z.enum(["absorbed", "cancelled"]),
  cause: z.string(),
  orders: N,
  rise_cents: N,
});

/** `part` of `whole` as an integer, rounded half up; null when there is nothing to divide by. */
const ratio = (part: number, whole: number): number | null =>
  whole === 0 ? null : Math.floor((2 * part + whole) / (2 * whole));
const bps = (part: number, whole: number): number | null => ratio(part * 10_000, whole);

type Days = z.output<typeof Period>;

export interface ReportDeps {
  connect: Connect;
  pseudonymise: Pseudonymise;
  now: () => number;
}

/** The first day a report may start on: `REPORT_MONTHS` before today, both in the report's zone. */
export function earliestDay(now: number): string {
  // en-CA writes a date as YYYY-MM-DD.
  const today = new Intl.DateTimeFormat("en-CA", { timeZone: REPORT_TIME_ZONE }).format(now);
  const day = new Date(`${today}T00:00:00Z`);
  day.setUTCMonth(day.getUTCMonth() - REPORT_MONTHS);
  return day.toISOString().slice(0, 10);
}

export function createReports({ connect, pseudonymise, now }: ReportDeps) {
  function checked(input: unknown): Days {
    const period = Period.safeParse(input);
    if (!period.success) throw refuse("VALIDATION_FAILED");
    const { from, to } = period.data;
    const days = (Date.parse(to) - Date.parse(from)) / 86_400_000 + 1;
    if (days > MAX_DAYS || from < earliestDay(now())) throw refuse("VALIDATION_FAILED");
    return period.data;
  }

  /** The statement's rows for the period, each checked against `row`. */
  async function read<Row extends z.ZodType>(
    db: Queryable,
    sql: string,
    row: Row,
    { from, to }: Days,
    ...more: unknown[]
  ): Promise<z.output<Row>[]> {
    const { rows } = await db.query(sql, [from, to, REPORT_TIME_ZONE, ...more]);
    return rows.map((r) => row.parse(r));
  }

  /** The one row of a statement that only counts. */
  async function readOne<Row extends z.ZodType>(
    ...args: Parameters<typeof read<Row>>
  ): Promise<z.output<Row>> {
    const [row] = await read(...args);
    if (row === undefined) throw new Error("a count without a row");
    return row;
  }

  return {
    /**
     * Orders confirmed and completed, GMV (the pre-tax items of completed orders, as confirmed),
     * the service fees on them, and the average order.
     */
    async orders(input: unknown, by: Bucket) {
      const period = checked(input);
      const bucket = Bucket.safeParse(by);
      if (!bucket.success) throw refuse("VALIDATION_FAILED");
      const rows = await asSystem(connect, (db) =>
        read(db, ORDERS_SQL, OrdersRow, period, bucket.data),
      );
      const buckets = rows.map((r) => ({
        start: r.start,
        confirmed: r.confirmed,
        completed: r.completed,
        withoutAmounts: r.without_amounts,
        gmvCents: r.gmv_cents,
        serviceFeeCents: r.service_fee_cents,
      }));
      const sum = (key: Exclude<keyof (typeof buckets)[number], "start">) =>
        buckets.reduce((total, b) => total + b[key], 0);
      const totals = {
        confirmed: sum("confirmed"),
        completed: sum("completed"),
        withoutAmounts: sum("withoutAmounts"),
        gmvCents: sum("gmvCents"),
        serviceFeeCents: sum("serviceFeeCents"),
      };
      return {
        timeZone: REPORT_TIME_ZONE,
        buckets,
        totals: {
          ...totals,
          averageOrderCents: ratio(totals.gmvCents, totals.completed - totals.withoutAmounts),
        },
      };
    },

    /** People who completed an order in the period, and those who completed more than one in it. */
    async customers(input: unknown) {
      const period = checked(input);
      const r = await asSystem(connect, (db) => readOne(db, CUSTOMERS_SQL, CustomersRow, period));
      return {
        customers: r.customers,
        repeatCustomers: r.repeat_customers,
        repeatRateBps: bps(r.repeat_customers, r.customers),
        ordersWithoutPerson: r.orders_without_person,
      };
    },

    /**
     * The people who registered in the period: how many reached each step, up to now, and how many
     * reached the step before it but not this one; and the time to their first confirmed order.
     */
    async onboarding(input: unknown) {
      const period = checked(input);
      const r = await asSystem(connect, (db) => readOne(db, ONBOARDING_SQL, OnboardingRow, period));
      return {
        steps: [
          { step: "registered" as const, reached: r.registered, dropped: 0 },
          { step: "named" as const, reached: r.named, dropped: r.named_dropped },
          {
            step: "address_saved" as const,
            reached: r.address_saved,
            dropped: r.address_saved_dropped,
          },
          { step: "verified" as const, reached: r.verified, dropped: r.verified_dropped },
          {
            step: "summary_shown" as const,
            reached: r.summary_shown,
            dropped: r.summary_shown_dropped,
          },
          {
            step: "order_confirmed" as const,
            reached: r.order_confirmed,
            dropped: r.order_confirmed_dropped,
          },
          {
            step: "order_completed" as const,
            reached: r.order_completed,
            dropped: r.order_completed_dropped,
          },
        ],
        timeToFirstOrder: { medianSeconds: r.median_seconds, p90Seconds: r.p90_seconds },
      };
    },

    /** Orders whose first summary was shown in the period: how many were confirmed, how fast. */
    async confirmations(input: unknown) {
      const period = checked(input);
      const r = await asSystem(connect, (db) =>
        readOne(db, CONFIRMATIONS_SQL, ConfirmationsRow, period),
      );
      return {
        summaries: r.summaries,
        confirmed: r.confirmed,
        confirmedRateBps: bps(r.confirmed, r.summaries),
        medianSeconds: r.median_seconds,
        p90Seconds: r.p90_seconds,
      };
    },

    /**
     * How vendors answered the orders confirmed in the period, all of them or one. The rate leaves
     * out orders withdrawn before an answer and those still waiting: neither is the vendor's.
     * `lapsed` is every order the system cancelled before an answer. Most ran past the time to
     * answer, but the event gives no fixed reason, so one cancelled by the system for something
     * else (a failed hold, say) is in it, and in the rate, too.
     */
    async vendorAnswers(input: unknown, vendorId?: string) {
      const period = checked(input);
      const names = vendorId === undefined ? undefined : await pseudonymise("vendor", vendorId);
      const r = await asSystem(connect, async (db) => {
        const vendor = names === undefined ? null : await findSubject(db, names);
        // A vendor never seen here has no orders: its own null must not read as "all of them".
        if (vendor === undefined) return undefined;
        return readOne(db, VENDOR_ANSWERS_SQL, VendorAnswersRow, period, vendor);
      });
      const asked = r?.asked ?? 0;
      const accepted = r?.accepted ?? 0;
      const declined = r?.declined ?? 0;
      const lapsed = r?.lapsed ?? 0;
      return {
        asked,
        accepted,
        declined,
        lapsed,
        withdrawn: r?.withdrawn ?? 0,
        waiting: r?.waiting ?? 0,
        acceptRateBps: bps(accepted, accepted + declined + lapsed),
        medianAcceptSeconds: r?.median_accept_seconds ?? null,
      };
    },

    /**
     * Refunds issued in the period by reason (orders and bookings), and the share of the orders
     * completed in it that had a refund, up to now. A refund that arrives after its person was
     * erased is in neither.
     */
    async refunds(input: unknown) {
      const period = checked(input);
      return asSystem(connect, async (db) => {
        const rows = await read(db, REFUNDS_SQL, RefundsRow, period);
        const orders = await readOne(db, REFUNDED_ORDERS_SQL, RefundedOrdersRow, period);
        return {
          byReason: rows.map((r) => ({
            refType: r.ref_type,
            reasonKind: r.reason_kind,
            refunds: r.refunds,
            amountCents: r.amount_cents,
          })),
          completedOrders: orders.completed,
          refundedOrders: orders.refunded,
          refundRateBps: bps(orders.refunded, orders.completed),
        };
      });
    },

    /**
     * Orders whose courier cost more than the absorb cap (§19) that the platform absorbed or
     * cancelled itself, with the whole rise. Not every order over the cap: one where the customer
     * paid the extra, switched to pickup or cancelled sends this service no event. Not the net
     * delivery subsidy either, which no event it gets can give (CLAUDE.md, "Not computed").
     */
    async overCap(input: unknown) {
      const period = checked(input);
      const rows = await asSystem(connect, (db) => read(db, OVER_CAP_SQL, OverCapRow, period));
      return rows.map((r) => ({
        outcome: r.outcome,
        cause: r.cause,
        orders: r.orders,
        riseCents: r.rise_cents,
      }));
    },
  };
}
