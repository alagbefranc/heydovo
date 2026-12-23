import type { z } from "zod";

import type { analyticsServiceMethods } from "../../../src/rpc/analytics-service";
import { sample } from "../sample";
import type { RpcFixtures } from "../types";

const actor = { ...sample.staffActor, role: "finance" as const };
const period = { from: "2026-11-01", to: "2026-11-30" };
const report = { actor, period };
/** What every report refuses: no staff member, support, no period, one that ends before it starts or is too long. */
const badReport = [
  {},
  { actor },
  { period },
  { actor: sample.portalActor, period },
  { actor: { ...actor, role: "support" }, period },
  { actor, period: { from: "2025-11-29", to: "2026-11-30" } },
  { actor, period: { from: "2026-11-30", to: "2026-11-01" } },
  { actor, period: { from: "last month", to: "2026-11-30" } },
];
const counts = {
  confirmed: 42,
  completed: 38,
  withoutAmounts: 1,
  // Over what one amount may be (`Cents`): a total has no such limit.
  gmvCents: 1_250_000_000,
  serviceFeeCents: 9500,
};
const none = {
  confirmed: 0,
  completed: 0,
  withoutAmounts: 0,
  gmvCents: 0,
  serviceFeeCents: 0,
};
const orderReport = {
  timeZone: "America/Toronto",
  buckets: [
    { start: "2026-11-02", ...counts },
    { start: "2026-11-09", ...none },
  ],
  totals: { ...counts, averageOrderCents: 32_894_736 },
};
const customers = {
  customers: 30,
  repeatCustomers: 6,
  repeatRateBps: 2000,
  ordersWithoutPerson: 2,
};
const confirmation = {
  summaries: 60,
  confirmed: 42,
  confirmedRateBps: 7000,
  medianSeconds: 95,
  p90Seconds: 600,
};
const answers = {
  asked: 42,
  accepted: 38,
  declined: 2,
  lapsed: 1,
  withdrawn: 1,
  waiting: 0,
  acceptRateBps: 9268,
  medianAcceptSeconds: 120,
};
const refunds: z.input<(typeof analyticsServiceMethods)["getRefundReport"]["output"]> = {
  byReason: [
    { refType: "order", reasonKind: "item_issue", refunds: 3, amountCents: 2247 },
    { refType: "booking", reasonKind: "goodwill", refunds: 1, amountCents: 2000 },
  ],
  completedOrders: 38,
  refundedOrders: 3,
  refundRateBps: 789,
};

export const analyticsServiceRpcFixtures: RpcFixtures<typeof analyticsServiceMethods> = {
  getOrderReport: {
    input: {
      valid: [
        { ...report, bucket: "week" },
        { ...report, bucket: "day" },
        { ...report, bucket: "month" },
      ],
      invalid: [...badReport, report, { ...report, bucket: "hour" }],
    },
    output: {
      valid: [
        orderReport,
        // A period with no order at all: nothing to average.
        {
          ...orderReport,
          buckets: [{ start: "2026-11-01", ...none }],
          totals: { ...none, averageOrderCents: null },
        },
      ],
      invalid: [
        { ...orderReport, timeZone: "" },
        { ...orderReport, totals: { ...orderReport.totals, gmvCents: 12.5 } },
        { ...orderReport, buckets: [{ start: "week 45", ...counts }] },
        {
          ...orderReport,
          buckets: Array.from({ length: 367 }, () => ({ start: "2026-11-01", ...none })),
        },
      ],
    },
  },
  getCustomerReport: {
    input: { valid: [report], invalid: [...badReport, { ...report, userId: sample.userId }] },
    output: {
      valid: [
        customers,
        { customers: 0, repeatCustomers: 0, repeatRateBps: null, ordersWithoutPerson: 0 },
      ],
      invalid: [
        { ...customers, repeatRateBps: 10_001 },
        { ...customers, customers: -1 },
        { ...customers, repeatRateBps: undefined },
      ],
    },
  },
  getOnboardingReport: {
    input: { valid: [report], invalid: badReport },
    output: {
      valid: [
        {
          steps: [
            { step: "registered", reached: 100, dropped: 0 },
            { step: "named", reached: 90, dropped: 10 },
            { step: "order_completed", reached: 20, dropped: 5 },
          ],
          timeToFirstOrder: { medianSeconds: 5400, p90Seconds: 86_400 },
        },
        { steps: [], timeToFirstOrder: { medianSeconds: null, p90Seconds: null } },
      ],
      invalid: [
        {
          steps: [{ step: "pin_set", reached: 1, dropped: 0 }],
          timeToFirstOrder: { medianSeconds: null, p90Seconds: null },
        },
        { steps: [] },
      ],
    },
  },
  getConfirmationReport: {
    input: { valid: [report], invalid: badReport },
    output: {
      valid: [
        confirmation,
        {
          summaries: 0,
          confirmed: 0,
          confirmedRateBps: null,
          medianSeconds: null,
          p90Seconds: null,
        },
      ],
      invalid: [
        { ...confirmation, medianSeconds: -1 },
        { ...confirmation, summaries: undefined },
      ],
    },
  },
  getVendorAnswerReport: {
    input: {
      valid: [report, { ...report, vendorId: sample.vendorId }],
      invalid: [...badReport, { ...report, vendorId: "mamas-market" }],
    },
    output: {
      valid: [answers, { ...answers, acceptRateBps: null, medianAcceptSeconds: null }],
      invalid: [
        { ...answers, waiting: undefined },
        { ...answers, acceptRateBps: 92.68 },
      ],
    },
  },
  getRefundReport: {
    input: { valid: [report], invalid: badReport },
    output: {
      valid: [
        refunds,
        { byReason: [], completedOrders: 0, refundedOrders: 0, refundRateBps: null },
      ],
      invalid: [
        { ...refunds, byReason: [{ ...refunds.byReason[0], reasonKind: "mood" }] },
        { ...refunds, byReason: [{ ...refunds.byReason[0], refType: "topup" }] },
        { ...refunds, refundRateBps: undefined },
      ],
    },
  },
  getOverCapReport: {
    input: { valid: [report], invalid: badReport },
    output: {
      valid: [
        {
          outcomes: [
            { outcome: "absorbed", cause: "below_ask_minimum", orders: 2, riseCents: 1180 },
            { outcome: "cancelled", cause: "no_reply", orders: 1, riseCents: 1850 },
          ],
        },
        { outcomes: [] },
      ],
      invalid: [
        { outcomes: [{ outcome: "paid", cause: "no_reply", orders: 1, riseCents: 140 }] },
        { outcomes: [{ outcome: "absorbed", orders: 1, riseCents: 140 }] },
        {},
      ],
    },
  },
};
