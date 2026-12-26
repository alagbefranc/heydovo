import type { walletPaymentsMethods } from "../../../src/rpc/wallet-payments-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

const key = sample.idempotencyKey;
const link = {
  url: "https://heydovo.com/l/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
  expiresAt: sample.later,
};
const period = { from: "2026-11-16", to: "2026-11-22" };
/** The one-time pass of a PIN on the Vault page (D-156): 43 base64url characters. */
const vaultPass = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC";
const card = { cardId: id(22), brand: "visa", last4: "4242", expMonth: 8, expYear: 2028 };
const visa = { ...card, isDefault: true };
const mastercard = {
  cardId: id(23),
  brand: "mastercard",
  last4: "5100",
  expMonth: 11,
  expYear: 2027,
};
const holdInput = {
  userId: sample.userId,
  refType: "order",
  refId: sample.orderId,
  amountCents: 3564,
  approvalId: sample.approvalId,
  idempotencyKey: key,
} as const;
const splits = {
  vendorId: sample.vendorId,
  itemsSubtotalCents: 2547,
  vendorCollectedTaxCents: 0,
  platformRemittedItemsTaxCents: 0,
  commissionBps: 500,
  commissionCents: 127,
  serviceFeeCents: 250,
  feesTaxCents: 117,
  deliveryFeeShownCents: 650,
  deliveryBookedFeeCents: 720,
  deliveryProvider: "uber_direct",
};
const refund = {
  refType: "order",
  refId: sample.orderId,
  amountCents: 749,
  reasonKind: "substitution_refused",
  reason: "Customer refused the substitute",
  idempotencyKey: key,
} as const;
const chargebackCase = {
  caseId: id(23),
  userId: sample.userId,
  refType: "topup",
  refId: id(24),
  amountCents: 5000,
  reservedCents: 5000,
  status: "open",
  evidenceDueAt: sample.later,
  openedAt: sample.time,
} as const;

export const walletPaymentsRpcFixtures: RpcFixtures<typeof walletPaymentsMethods> = {
  getBalance: {
    input: {
      valid: [{ userId: sample.userId }],
      invalid: [{}, { userId: "me" }, { phoneE164: sample.phone }],
    },
    output: {
      valid: [{ balanceCents: 6000, availableCents: 2436 }],
      invalid: [{ balanceCents: 60.0001, availableCents: 0 }, { balanceCents: 6000 }],
    },
  },
  createTopUpLink: {
    input: {
      valid: [{ userId: sample.userId, amountCents: 5000, idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, amountCents: 0, idempotencyKey: key },
        { userId: sample.userId, amountCents: 5000 },
        { linkToken: sample.linkToken, amountCents: 5000, idempotencyKey: key },
      ],
    },
    output: {
      valid: [link],
      invalid: [{ ...link, url: "http://heydovo.com/l/x" }, { url: link.url }],
    },
  },
  hold: {
    input: {
      valid: [
        { ...holdInput, part: "delivery_extra" },
        { ...holdInput, refType: "booking", refId: sample.bookingId, part: "final_extra" },
        holdInput,
        { ...holdInput, refType: "booking", refId: sample.bookingId },
        { ...holdInput, savedCardId: id(21), pointsUsed: 3 },
        { ...holdInput, pointsUsed: 0 },
      ],
      invalid: [
        { ...holdInput, part: "tip" },
        { ...holdInput, part: "final_extra" },
        { ...holdInput, pointsUsed: 4 },
        { ...holdInput, pointsUsed: -1 },
        { ...holdInput, pointsUsed: 1.5 },
        { ...holdInput, savedCardId: "pm_123456" },
        { ...holdInput, approvalId: undefined },
        { ...holdInput, approvalId: "not-an-approval" },
        { ...holdInput, amountCents: 0 },
        { ...holdInput, amountCents: 35.64 },
        { ...holdInput, idempotencyKey: undefined },
        { ...holdInput, summaryHash: sample.summaryHash },
      ],
    },
    output: { valid: [{ holdId: id(20) }], invalid: [{}, { holdId: "hold-1" }] },
  },
  capture: {
    input: {
      valid: [
        { holdId: id(20), splits, idempotencyKey: key },
        {
          holdId: id(20),
          splits: {
            ...splits,
            deliveryBookedFeeCents: undefined,
            deliveryProvider: undefined,
            deliveryFeeShownCents: 0,
          },
          idempotencyKey: key,
        },
      ],
      invalid: [
        { holdId: id(20), splits },
        { holdId: id(20), splits: { ...splits, commissionCents: -1 }, idempotencyKey: key },
        { holdId: id(20), splits: { ...splits, tipCents: 100 }, idempotencyKey: key },
        { holdId: id(20), idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ holdId: id(20), capturedCents: 3564 }],
      invalid: [{ holdId: id(20) }, { holdId: id(20), capturedCents: -1 }],
    },
  },
  release: {
    input: {
      valid: [
        { holdId: id(20), idempotencyKey: key },
        { holdId: id(20), amountCents: 1000, idempotencyKey: key },
      ],
      invalid: [
        { holdId: id(20) },
        { holdId: id(20), amountCents: 0, idempotencyKey: key },
        { idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ holdId: id(20), releasedCents: 3564 }],
      invalid: [{ releasedCents: 3564 }, { holdId: id(20), releasedCents: "all" }],
    },
  },
  createPaymentLink: {
    input: {
      valid: [
        {
          userId: sample.userId,
          refType: "order",
          refId: sample.orderId,
          amountCents: 2710,
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          refType: "order",
          refId: sample.orderId,
          amountCents: 2710,
          summaryHash: sample.summaryHash,
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          refType: "booking",
          refId: sample.bookingId,
          amountCents: 12000,
          summaryHash: sample.summaryHash,
          slotEndsAt: "2026-12-12T18:00:00.000Z",
          idempotencyKey: key,
        },
      ],
      invalid: [
        { userId: sample.userId, refType: "order", refId: sample.orderId, amountCents: 2710 },
        {
          userId: sample.userId,
          refType: "booking",
          refId: sample.bookingId,
          amountCents: 12000,
          slotEndsAt: "next Friday 6pm",
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          refType: "order",
          refId: sample.orderId,
          amountCents: 2710,
          slotEndsAt: "2026-12-12T18:00:00.000Z",
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          refType: "order",
          refId: sample.orderId,
          amountCents: 2710,
          summaryHash: "not-a-hash",
          idempotencyKey: key,
        },
        {
          userId: sample.userId,
          refType: "gift",
          refId: sample.orderId,
          amountCents: 2710,
          idempotencyKey: key,
        },
      ],
    },
    output: { valid: [link], invalid: [{ ...link, expiresAt: "in 30 minutes" }, {}] },
  },
  refund: {
    input: {
      valid: [
        refund,
        {
          ...refund,
          reasonKind: "item_issue",
          itemId: id(30),
          evidenceKeys: ["orders/D4821/missing.jpg"],
        },
        { ...refund, reasonKind: "over_cap_cancel" },
        { ...refund, reasonKind: "no_courier" },
        { ...refund, reasonKind: "no_courier_pickup" },
        { ...refund, reasonKind: "goodwill", approvalIds: [sample.approvalId] },
        {
          ...refund,
          reasonKind: "dispute_outcome",
          approvalIds: [sample.approvalId, "Yk3Jq8sVb2Lk9XwYt5RzPa"],
        },
      ],
      invalid: [
        { ...refund, reasonKind: "goodwill" },
        { ...refund, reasonKind: "dispute_outcome", approvalIds: [] },
        { ...refund, reasonKind: "other" },
        { ...refund, reasonKind: "item_issue", itemId: id(30) },
        { ...refund, reasonKind: "item_issue", evidenceKeys: ["a.jpg"] },
        { ...refund, approvalIds: [sample.approvalId] },
        { ...refund, reasonKind: "no_courier", approvalIds: [sample.approvalId] },
        { ...refund, reasonKind: "no_courier_pickup", approvalIds: [sample.approvalId] },
        { ...refund, amountCents: 0 },
        { ...refund, idempotencyKey: undefined },
        { ...refund, destination: "card" },
        {
          ...refund,
          reasonKind: "goodwill",
          approvalIds: [sample.approvalId, sample.approvalId, sample.approvalId],
        },
      ],
    },
    output: {
      valid: [{ refundId: id(22), refundedCents: 749, destination: "wallet" }],
      invalid: [
        { refundId: id(22), refundedCents: 749, destination: "bank" },
        { refundId: id(22) },
      ],
    },
  },
  compensateVendor: {
    input: {
      valid: [
        {
          refType: "order",
          refId: sample.orderId,
          vendorId: sample.vendorId,
          amountCents: 2547,
          reasonKind: "over_cap_cancel",
          idempotencyKey: key,
        },
        {
          refType: "order",
          refId: sample.orderId,
          vendorId: sample.vendorId,
          amountCents: 2547,
          reasonKind: "no_courier",
          idempotencyKey: key,
        },
      ],
      invalid: [
        {
          refType: "order",
          refId: sample.orderId,
          vendorId: sample.vendorId,
          amountCents: 2547,
          reasonKind: "goodwill",
          idempotencyKey: key,
        },
        {
          refType: "order",
          refId: sample.orderId,
          vendorId: sample.vendorId,
          amountCents: 0,
          reasonKind: "over_cap_cancel",
          idempotencyKey: key,
        },
        {
          refType: "order",
          refId: sample.orderId,
          vendorId: sample.vendorId,
          amountCents: 2547,
          reasonKind: "over_cap_cancel",
        },
      ],
    },
    output: {
      valid: [{ compensationId: id(25), amountCents: 2547 }],
      invalid: [{ compensationId: id(25) }, { compensationId: id(25), amountCents: -1 }],
    },
  },
  getLedger: {
    input: {
      valid: [{ filter: {} }, { filter: { userId: sample.userId, period }, page: { limit: 50 } }],
      invalid: [{}, { filter: { account: "user_wallet" } }, { filter: {}, page: { limit: 1000 } }],
    },
    output: {
      valid: [
        {
          items: [
            {
              transactionId: id(40),
              kind: "hold",
              account: `user_wallet:${sample.userId}`,
              amountCents: -3564,
              refType: "order",
              refId: sample.orderId,
              createdAt: sample.time,
            },
          ],
        },
        { items: [], nextCursor: "c2" },
      ],
      invalid: [
        {
          items: [
            {
              transactionId: id(40),
              kind: "hold",
              account: "x",
              amountCents: 35.64,
              createdAt: sample.time,
            },
          ],
        },
        {},
      ],
    },
  },
  runPayouts: {
    input: {
      valid: [{ period, idempotencyKey: key }],
      invalid: [
        { period },
        { period: { from: "2026-11-22", to: "2026-11-16" }, idempotencyKey: key },
      ],
    },
    output: { valid: [{ workflowId: "payouts-2026-11-22" }], invalid: [{}, { workflowId: "" }] },
  },
  createConnectOnboardingLink: {
    input: {
      valid: [{ actor: sample.portalActor, twoFactorAt: sample.time, idempotencyKey: key }],
      invalid: [
        { vendorId: sample.vendorId, twoFactorAt: sample.time, idempotencyKey: key },
        { vendorJwt: sample.sessionJwt, twoFactorAt: sample.time, idempotencyKey: key },
        { actor: sample.portalActor, idempotencyKey: key },
        { actor: sample.portalActor, twoFactorAt: sample.time },
        { actor: sample.staffActor, twoFactorAt: sample.time, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ url: "https://connect.stripe.com/setup/s/abc", expiresAt: sample.later }],
      invalid: [{ url: "connect.stripe.com" }, {}],
    },
  },
  getPayoutSetup: {
    input: {
      valid: [{ actor: sample.portalActor }],
      invalid: [
        {},
        { vendorId: sample.vendorId },
        { actor: sample.staffActor },
        { actor: sample.portalActor, vendorId: sample.vendorId },
        { actor: sample.portalActor, accountId: "acct_12345678" },
      ],
    },
    output: {
      valid: [
        { state: "not_started" },
        { state: "action_needed", dueBy: sample.later },
        { state: "action_needed" },
        { state: "in_review" },
        { state: "ready" },
        { state: "blocked" },
        { state: "unknown" },
      ],
      invalid: [{}, { state: "active" }, { state: "action_needed", dueBy: "2027-01-31" }],
    },
  },
  closeWallet: {
    input: {
      valid: [
        { userId: sample.userId, idempotencyKey: key },
        { userId: sample.userId, approvalIds: [sample.approvalId], idempotencyKey: key },
      ],
      invalid: [
        {
          userId: sample.userId,
          proof: { kind: "link", linkToken: sample.linkToken },
          idempotencyKey: key,
        },
        { userId: sample.userId, linkToken: sample.linkToken, idempotencyKey: key },
        { userId: sample.userId, approvalIds: [], idempotencyKey: key },
        { userId: sample.userId },
      ],
    },
    output: {
      valid: [
        { refundedCents: 1500, remainderCents: 0 },
        { refundedCents: 0, remainderCents: 1500 },
      ],
      invalid: [{ refundedCents: 1500 }, { refundedCents: 15.5, remainderCents: 0 }],
    },
  },
  getVendorStatement: {
    input: {
      valid: [
        { actor: sample.portalActor, period, format: "json" },
        { actor: sample.portalActor, period, format: "csv" },
      ],
      invalid: [
        { actor: sample.portalActor, period, format: "json", timezone: "America/Toronto" },
        { vendorJwt: sample.sessionJwt, period, format: "json" },
        { actor: sample.portalActor, period, format: "pdf" },
        { actor: sample.portalActor, format: "csv" },
        { vendorId: sample.vendorId, period, format: "json" },
      ],
    },
    output: {
      valid: [
        {
          format: "json",
          lines: [
            {
              period,
              salesCents: 241860,
              commissionCents: 12093,
              refundsCents: 1498,
              taxCollectedCents: 0,
              paidCents: 228269,
              status: "paid",
            },
          ],
          totalPaidCents: 228269,
        },
        { format: "csv", filename: "statement-2026-11-16.csv", csv: "week,sales\n" },
        { format: "json", timezone: "America/Toronto", lines: [], totalPaidCents: 0 },
        {
          format: "csv",
          timezone: "America/Halifax",
          filename: "statement-2026-11-16.csv",
          csv: "week,sales\n",
        },
      ],
      invalid: [
        { format: "pdf", url: "https://x.example/s.pdf" },
        { format: "json", lines: [{ period, salesCents: -1 }], totalPaidCents: 0 },
        { format: "json", timezone: "UTC-5", lines: [], totalPaidCents: 0 },
        { format: "csv" },
      ],
    },
  },
  getCheckoutUrl: {
    input: {
      valid: [
        { userId: sample.userId, refType: "order", refId: sample.orderId, idempotencyKey: key },
      ],
      invalid: [
        { linkToken: sample.linkToken },
        { userId: sample.userId, refType: "order", refId: sample.orderId },
        { userId: sample.userId, refType: "topup", refId: sample.orderId, idempotencyKey: key },
        { refType: "order", refId: sample.orderId, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ url: "https://checkout.stripe.com/c/pay/cs_test_abc", expiresAt: sample.later }],
      invalid: [{ url: "javascript:alert(1)", expiresAt: sample.later }, {}],
    },
  },
  getPaymentSession: {
    input: {
      valid: [{ userId: sample.userId, refType: "order", refId: sample.orderId }],
      invalid: [
        { linkToken: sample.linkToken },
        { refType: "order", refId: sample.orderId },
        { userId: sample.userId, refType: "topup", refId: sample.orderId },
        { userId: sample.userId, refType: "order", refId: "D4821" },
      ],
    },
    output: {
      valid: [
        {
          clientSecret: "pi_000_secret_000",
          amountCents: 2710,
          expiresAt: sample.later,
        },
      ],
      invalid: [
        { clientSecret: "seti_123_secret_abc", amountCents: 2710, expiresAt: sample.later },
        { clientSecret: "pi_123", amountCents: 2710, expiresAt: sample.later },
        { clientSecret: "sk_test_123", amountCents: 2710, expiresAt: sample.later },
        {
          clientSecret: `pi_1_secret_${"a".repeat(200)}`,
          amountCents: 2710,
          expiresAt: sample.later,
        },
        { clientSecret: "pi_000_secret_000", amountCents: 0, expiresAt: sample.later },
        {},
      ],
    },
  },
  listVendorPayouts: {
    input: {
      valid: [
        { actor: sample.portalActor },
        { actor: sample.portalActor, status: ["sent"], period, page: { limit: 50, cursor: "c2" } },
      ],
      invalid: [
        { vendorId: sample.vendorId },
        { actor: sample.portalActor, page: { limit: 51 } },
        { actor: sample.portalActor, status: ["lost"] },
        { actor: { ...sample.portalActor, vendorId: undefined } },
      ],
    },
    output: {
      valid: [
        {
          items: [
            { payoutId: id(21), period, amountCents: 228269, status: "sent", sentAt: sample.time },
          ],
        },
        { items: [], nextCursor: "c3" },
      ],
      invalid: [{ items: [{ payoutId: id(21), period, amountCents: -1, status: "sent" }] }, {}],
    },
  },
  getVendorEarnings: {
    input: {
      valid: [{ actor: sample.portalActor, period }],
      invalid: [
        { actor: sample.portalActor },
        { vendorId: sample.vendorId, period },
        { actor: sample.vendorActor, period, extra: 1 },
        { actor: sample.portalActor, period, timezone: "America/Toronto" },
      ],
    },
    output: {
      valid: [
        {
          period,
          salesCents: 241860,
          commissionCents: 12093,
          refundsCents: 1498,
          taxCollectedCents: 0,
          paidCents: 228269,
          heldCents: 61280,
          inDisputeCents: 2247,
        },
        {
          period,
          salesCents: 0,
          commissionCents: 0,
          refundsCents: 0,
          taxCollectedCents: 0,
          paidCents: 0,
          heldCents: 0,
          inDisputeCents: 0,
          nextPayout: { amountCents: 128449, expectedOn: "2026-12-02" },
        },
        // A manager: the zone the days were cut in, and nothing of the payouts.
        {
          period,
          timezone: "America/Toronto",
          salesCents: 241860,
          commissionCents: 12093,
          refundsCents: 1498,
          taxCollectedCents: 0,
          heldCents: 61280,
          inDisputeCents: 2247,
        },
      ],
      invalid: [
        { period, salesCents: 1 },
        {
          period,
          timezone: 300,
          salesCents: 0,
          commissionCents: 0,
          refundsCents: 0,
          taxCollectedCents: 0,
          heldCents: 0,
          inDisputeCents: 0,
        },
        {
          period,
          salesCents: -1,
          commissionCents: 0,
          refundsCents: 0,
          taxCollectedCents: 0,
          paidCents: 0,
          heldCents: 0,
          inDisputeCents: 0,
        },
      ],
    },
  },
  getChargebackCase: {
    input: { valid: [{ caseId: id(23) }], invalid: [{}, { caseId: "case-1" }] },
    output: {
      valid: [chargebackCase, { ...chargebackCase, status: "won" }],
      invalid: [
        { ...chargebackCase, status: "pending" },
        { ...chargebackCase, evidenceDueAt: undefined },
      ],
    },
  },
  submitChargebackEvidence: {
    input: {
      valid: [
        {
          caseId: id(23),
          evidenceKeys: ["chargebacks/23/summary.pdf"],
          approvalIds: [sample.approvalId],
          idempotencyKey: key,
        },
      ],
      invalid: [
        { caseId: id(23), evidenceKeys: [], approvalIds: [sample.approvalId], idempotencyKey: key },
        { caseId: id(23), evidenceKeys: ["a.pdf"], approvalIds: [], idempotencyKey: key },
        { caseId: id(23), evidenceKeys: ["a.pdf"], idempotencyKey: key },
        { caseId: id(23), evidenceKeys: ["a.pdf"], approvalIds: [sample.approvalId] },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  createVaultLink: {
    input: {
      valid: [{ userId: sample.userId, idempotencyKey: key }],
      invalid: [
        { userId: sample.userId },
        { idempotencyKey: key },
        { userId: sample.userId, amountCents: 5000, idempotencyKey: key },
        { token: sample.linkToken, idempotencyKey: key },
      ],
    },
    output: {
      valid: [link],
      invalid: [{ ...link, url: "http://heydovo.com/l/x" }, { url: link.url }],
    },
  },
  getVault: {
    input: {
      valid: [{ userId: sample.userId, vaultPass }],
      invalid: [
        { userId: sample.userId },
        { vaultPass },
        { userId: sample.userId, vaultPass, idempotencyKey: key },
        { userId: sample.userId, vaultPass: "short" },
        { userId: sample.userId, vaultPass, token: sample.linkToken },
      ],
    },
    output: {
      valid: [
        {
          cards: [visa, { ...mastercard, isDefault: false }],
          points: { balance: 7, arriving: [{ points: 2, arrivesAt: sample.later }] },
        },
        { cards: [], points: { balance: -1, arriving: [] } },
      ],
      invalid: [
        { cards: [visa, { ...mastercard, isDefault: true }], points: { balance: 0, arriving: [] } },
        { cards: [{ ...visa, last4: "42" }], points: { balance: 0, arriving: [] } },
        { cards: [{ ...visa, expMonth: 13 }], points: { balance: 0, arriving: [] } },
        { cards: [visa], points: { balance: 1.5, arriving: [] } },
        { cards: [visa] },
      ],
    },
  },
  startCardSetup: {
    input: {
      valid: [{ userId: sample.userId, vaultPass }],
      invalid: [
        { userId: sample.userId, vaultPass, idempotencyKey: key },
        { userId: sample.userId },
        { userId: sample.userId, vaultPass, cardNumber: "4242424242424242" },
      ],
    },
    output: {
      valid: [{ clientSecret: "seti_000_secret_000" }],
      invalid: [{ clientSecret: "pi_000_secret_000" }, { clientSecret: "seti_000" }, {}],
    },
  },
  setDefaultCard: {
    input: {
      valid: [{ userId: sample.userId, cardId: id(22), vaultPass, idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, cardId: id(22), idempotencyKey: key },
        { userId: sample.userId, vaultPass, idempotencyKey: key },
        { userId: sample.userId, cardId: "pm_123", vaultPass, idempotencyKey: key },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  removeCard: {
    input: {
      valid: [{ userId: sample.userId, cardId: id(22), vaultPass, idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, cardId: id(22), vaultPass },
        { userId: sample.userId, vaultPass, idempotencyKey: key },
        { userId: sample.userId, cardId: id(22), idempotencyKey: key },
      ],
    },
    output: { valid: [{ ok: true }], invalid: [{ ok: false }, {}] },
  },
  listCards: {
    input: {
      valid: [{ userId: sample.userId }],
      invalid: [{}, { userId: sample.userId, vaultPass }, { token: sample.linkToken }],
    },
    output: {
      valid: [
        { cards: [{ cardId: id(22), brand: "visa", last4: "4242", isDefault: true }] },
        { cards: [] },
      ],
      invalid: [
        { cards: [{ cardId: id(22), brand: "visa", last4: "4242", isDefault: "yes" }] },
        { cards: [{ cardId: id(22), brand: "", last4: "4242", isDefault: true }] },
        {
          cards: [
            { cardId: id(22), brand: "visa", last4: "4242", isDefault: true },
            { cardId: id(23), brand: "mastercard", last4: "4444", isDefault: true },
          ],
        },
        {},
      ],
    },
  },
  getDefaultCard: {
    input: {
      valid: [{ userId: sample.userId }],
      invalid: [{}, { userId: "D4821" }, { userId: sample.userId, cardId: id(22) }],
    },
    output: {
      valid: [
        { card: { cardId: card.cardId, brand: card.brand, last4: card.last4 } },
        { card: null },
      ],
      invalid: [
        {},
        { card: { cardId: card.cardId, brand: card.brand, last4: "424" } },
        { card: { cardId: "pm_1Abc", brand: card.brand, last4: card.last4 } },
      ],
    },
  },
};
