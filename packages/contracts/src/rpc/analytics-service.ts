import { z } from "zod";

import { RefType, StaffActor } from "../common/domain";
import type { StaffRole } from "../common/domain";
import { Bps, IsoDate, Period, Uuid } from "../common/primitives";
import { defineMethods } from "./define";
import { RefundReasonKind } from "./wallet-payments-service";

/**
 * analytics-service: the reports behind the admin portal's charts, read by admin-service. Totals
 * over a period of at most 366 days that starts at most 24 months back; days, weeks (from Monday)
 * and months are cut in the time zone the answer names. No answer has an id, a name or a contact.
 * A total can still be about one order or one person when the period holds only one (a day with
 * one sale): the staff who read reports may see orders anyway, so no smallest count is asked for.
 * Each number's definition and limits: services/analytics-service/CLAUDE.md, "Reports" and "Not
 * computed".
 *
 * No report answers yet from what analytics-service receives since 2026-12-23 (an order's final
 * amounts and times, bookings, disputes): the commission, the net delivery subsidy, the sales after
 * changes, the bookings, the disputes rate and the on-time rate come as added fields or methods
 * once the services send and store it.
 */

/**
 * The staff who read reports: owner, finance and ops; support does not (the owner, 2026-12-23,
 * docs/AUTH.md §7). admin-service answers support FORBIDDEN at its own door; the actor below
 * refuses it here as well.
 */
export const REPORT_STAFF_ROLES = ["owner", "finance", "ops"] as const satisfies StaffRole[];
export const ReportStaffActor = StaffActor.extend({ role: z.enum(REPORT_STAFF_ROLES) }).meta({
  id: "ReportStaffActor",
});

/**
 * What a report counts from is kept 25 months (the owner, 2026-12-23), so one starts at most 24
 * months back: every day it covers is still whole.
 */
export const REPORT_MAX_MONTHS_BACK = 24;
export const REPORT_MAX_DAYS = 366;

const DAY_MS = 86_400_000;
/** At most `REPORT_MAX_DAYS`, the first and the last counted. */
export const ReportPeriod = Period.refine(
  ({ from, to }) => (Date.parse(to) - Date.parse(from)) / DAY_MS + 1 <= REPORT_MAX_DAYS,
  { message: `at most ${String(REPORT_MAX_DAYS)} days`, path: ["to"] },
).meta({ id: "ReportPeriod" });

const Count = z.int().min(0);
/** A total over many orders: `Cents` stops at the most one amount may be. */
const TotalCents = z.int().min(0);
/** Null when there is nothing to divide by, which is not a rate of 0. */
const Rate = Bps.nullable();
/** Null when nothing was timed. */
const Seconds = z.int().min(0).nullable();

export const ReportBucket = z.enum(["day", "week", "month"]).meta({ id: "ReportBucket" });

const OverCapOutcome = z.enum(["absorbed", "cancelled"]);
const OverCapCause = z.enum(["no_reply", "payment_not_completed", "below_ask_minimum"]);

/** A step of signing up and first ordering, in order. */
export const OnboardingReportStep = z
  .enum([
    "registered",
    "named",
    "address_saved",
    "verified",
    "summary_shown",
    "order_confirmed",
    "order_completed",
  ])
  .meta({ id: "OnboardingReportStep" });

const orderCounts = {
  confirmed: Count,
  completed: Count,
  /** Completed orders whose amounts never arrived: not in the money below. */
  withoutAmounts: Count,
  /** Pre-tax items of completed orders, as confirmed: later refunds and replacements are not in it. */
  gmvCents: TotalCents,
  serviceFeeCents: TotalCents,
};

const callers = ["admin-service"] as const;
const errors = ["VALIDATION_FAILED"] as const;
const input = z.strictObject({ actor: ReportStaffActor, period: ReportPeriod });
const note =
  "Owner, finance and ops only (the owner, 2026-12-23): support's actor is refused. So is a period over 366 days, and by the service one that starts more than 24 months back (what it counts from is kept 25 months).";

export const analyticsServiceMethods = defineMethods("analytics-service", {
  getOrderReport: {
    kind: "read",
    callers,
    input: input.extend({ bucket: ReportBucket }),
    output: z.object({
      /** The IANA time zone the days are cut in. */
      timeZone: z.string().min(1).max(64),
      /** One per day, week or month of the period, empty ones included. */
      buckets: z.array(z.object({ start: IsoDate, ...orderCounts })).max(REPORT_MAX_DAYS),
      totals: z.object({ ...orderCounts, averageOrderCents: TotalCents.nullable() }),
    }),
    errors,
    shape: "designed",
    note: `${note} Money as confirmed, and the revenue is the service fee only: the commission and the amounts after changes are on order.completed (finalAmounts) once order-booking-service sends them, and no report answers them yet.`,
  },

  getCustomerReport: {
    kind: "read",
    callers,
    input,
    output: z.object({
      /** People who completed an order in the period, and those who completed more than one in it. */
      customers: Count,
      repeatCustomers: Count,
      repeatRateBps: Rate,
      /** Completed orders of people since erased (§22): counted as orders, not as customers. */
      ordersWithoutPerson: Count,
    }),
    errors,
    shape: "designed",
    note,
  },

  getOnboardingReport: {
    kind: "read",
    callers,
    input,
    output: z.object({
      /** The people who registered in the period; `dropped` reached the step before, not this one. */
      steps: z
        .array(z.object({ step: OnboardingReportStep, reached: Count, dropped: Count }))
        .max(7),
      /** From registration to the first confirmed order. */
      timeToFirstOrder: z.object({ medianSeconds: Seconds, p90Seconds: Seconds }),
    }),
    errors,
    shape: "designed",
    note,
  },

  getConfirmationReport: {
    kind: "read",
    callers,
    input,
    output: z.object({
      /** Orders whose first summary was shown in the period. */
      summaries: Count,
      confirmed: Count,
      confirmedRateBps: Rate,
      medianSeconds: Seconds,
      p90Seconds: Seconds,
    }),
    errors,
    shape: "designed",
    note: `${note} Counts from the first summary, not from the customer's request, which no event marks.`,
  },

  getVendorAnswerReport: {
    kind: "read",
    callers,
    /** `vendorId`: one vendor's answers; left out, every vendor's together. */
    input: input.extend({ vendorId: Uuid.optional() }),
    output: z.object({
      asked: Count,
      accepted: Count,
      declined: Count,
      /** Cancelled by the system with no answer. */
      lapsed: Count,
      /** Cancelled by the customer or staff before an answer: not in the rate. */
      withdrawn: Count,
      waiting: Count,
      acceptRateBps: Rate,
      medianAcceptSeconds: Seconds,
    }),
    errors,
    shape: "designed",
    note,
  },

  getRefundReport: {
    kind: "read",
    callers,
    input,
    output: z.object({
      /** Refunds issued in the period. */
      byReason: z
        .array(
          z.object({
            refType: RefType,
            reasonKind: RefundReasonKind,
            refunds: Count,
            amountCents: TotalCents,
          }),
        )
        .max(RefType.options.length * RefundReasonKind.options.length),
      /** Orders completed in the period, and those of them with a refund, up to now. */
      completedOrders: Count,
      refundedOrders: Count,
      refundRateBps: Rate,
    }),
    errors,
    shape: "designed",
    note: `${note} Money given back before a charge (a released hold) is no refund and not here.`,
  },

  getOverCapReport: {
    kind: "read",
    callers,
    input,
    output: z.object({
      /** Orders over the absorb cap (§19) that the platform absorbed or cancelled itself. */
      outcomes: z
        .array(
          z.object({
            outcome: OverCapOutcome,
            cause: OverCapCause,
            orders: Count,
            /** The whole rise of the courier's fee over the fee shown. */
            riseCents: TotalCents,
          }),
        )
        .max(OverCapOutcome.options.length * OverCapCause.options.length),
    }),
    errors,
    shape: "designed",
    note: `${note} Not every order over the cap (one where the customer paid the extra, chose pickup or cancelled is not seen), and not the net delivery subsidy: order.completed gives it (finalAmounts) once order-booking-service sends them, and no report answers it yet.`,
  },
});
