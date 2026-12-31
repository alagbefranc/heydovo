import { StripeError } from "../src/stripe";
import type {
  HoldStatus,
  LinkIntent,
  RecipientAccount,
  Stripe,
  StripeFailure,
} from "../src/stripe";

/**
 * An in-memory Stripe in test mode's shapes: PaymentIntents with manual capture, refunds, Checkout
 * Sessions, transfers, recipient accounts. Idempotency keys behave as Stripe's: the same key
 * answers the first answer and does nothing again. `failNext` scripts one failure.
 */
interface Pi {
  id: string;
  amount: number;
  captured: number;
  refunded: number;
  status: "requires_capture" | "succeeded" | "canceled";
  /** Stripe's `cancellation_reason`: "automatic" when the authorisation lapsed. */
  cancellationReason?: string;
  customerId: string;
  paymentMethodId: string;
  offSession: boolean;
  metadata: Record<string, string>;
}

/** A 500 Stripe stored for an idempotency key. */
const KEPT_FAILURE = Symbol("kept 500");

export function fakeStripe() {
  let n = 0;
  const next = (prefix: string) => `${prefix}_fake${String(++n).padStart(8, "0")}`;
  const keys = new Map<string, unknown>();
  const intents = new Map<string, Pi>();
  const refunds: {
    id: string;
    pi: string;
    amount: number;
    /** metadata.refund_id, as the wallet sent it. */
    refundId: string | undefined;
    status: "succeeded" | "failed" | "canceled";
  }[] = [];
  const transfers: { id: string; destination: string; amount: number; group: string }[] = [];
  const sessions: {
    id: string;
    amount: number;
    metadata: Record<string, string>;
    successUrl: string;
    cancelUrl: string;
    expired?: boolean;
  }[] = [];
  const accounts: { id: string; contactEmail: string }[] = [];
  /** Every onboarding link made: a new one each time, as at Stripe (they open once). */
  const accountLinks: { accountId: string; url: string }[] = [];
  /** How long each onboarding call was given, in order. */
  const onboardingTimeouts: { method: string; timeoutMs: number | undefined }[] = [];
  /** What Stripe says of a recipient account a test put here; any other is not found. */
  const recipients = new Map<string, RecipientAccount>();
  /** Every recipient account read, in order. */
  const recipientReads: { accountId: string; timeoutMs: number | undefined }[] = [];
  const evidence: { disputeId: string; evidence: Record<string, string> }[] = [];
  /** Methods whose next call does its work at Stripe and then answers as a timeout. */
  const lostAnswers: string[] = [];
  /** Methods whose next call fails with a 500 that Stripe keeps for its key (24 hours). */
  const keptFailures: string[] = [];
  const deletedCustomers: string[] = [];
  const detached: string[] = [];
  /** Every SetupIntent asked for, with what it carries (D-156 item 12: the setup's start). */
  const setups: { customerId: string; userId: string; setupBeganAt: string }[] = [];
  const paymentMethods = new Map<
    string,
    {
      customerId: string | undefined;
      brand: string;
      last4: string;
      expMonth: number;
      expYear: number;
    }
  >();
  const failures: { method: string; failure: StripeFailure; code?: string }[] = [];
  const answers: { method: string; status: HoldStatus }[] = [];
  const calls: string[] = [];
  const sessionParams = new Map<string, string>();
  let expireAuthorisations = false;
  /**
   * Link PaymentIntents on our pay page (D-152) a test put at Stripe (`putLinkIntent`), as Stripe
   * has them: read, cancelled and refunded. Any other link PaymentIntent call is refused, as before
   * (they run for real in test/integration).
   */
  const linkIntents = new Map<string, LinkIntent>();
  /** Stripe's `cancellation_reason` of a link PaymentIntent (LinkIntent does not carry it). */
  const linkCancellations = new Map<string, string>();
  /** Every link PaymentIntent read, by id, in order. */
  const linkReads: string[] = [];

  const failIfScripted = (method: string) => {
    calls.push(method);
    const i = failures.findIndex((f) => f.method === method);
    if (i >= 0) {
      const [f] = failures.splice(i, 1);
      if (f !== undefined) throw new StripeError(f.failure, f.code);
    }
  };
  const captureAmounts = new Map<string, number>();
  const once = <T>(key: string | undefined, work: () => T, method?: string): Promise<T> =>
    Promise.resolve().then(() => {
      if (key !== undefined && keys.has(key)) {
        const stored = keys.get(key);
        // As at Stripe: a 500 kept for a key is answered again for every request with that key.
        if (stored === KEPT_FAILURE) throw new StripeError("unavailable");
        return stored as T;
      }
      const kept = method === undefined ? -1 : keptFailures.indexOf(method);
      if (kept >= 0) {
        keptFailures.splice(kept, 1);
        if (key !== undefined) keys.set(key, KEPT_FAILURE);
        throw new StripeError("unavailable");
      }
      const out = work();
      if (key !== undefined) keys.set(key, out);
      const lost = method === undefined ? -1 : lostAnswers.indexOf(method);
      if (lost >= 0) {
        lostAnswers.splice(lost, 1);
        throw new StripeError("unavailable");
      }
      return out;
    });

  const stripe: Stripe = {
    createCustomer: ({ idempotencyKey }) => {
      failIfScripted("createCustomer");
      return once(idempotencyKey, () => ({ id: next("cus") }));
    },
    deleteCustomer: (id) =>
      Promise.resolve().then(() => {
        failIfScripted("deleteCustomer");
        if (deletedCustomers.includes(id)) throw new StripeError("invalid", "resource_missing");
        deletedCustomers.push(id);
      }),
    createSetupIntent: ({ customerId, metadata, idempotencyKey }) => {
      failIfScripted("createSetupIntent");
      return once(idempotencyKey, () => {
        setups.push({ customerId, ...metadata });
        return { id: next("seti"), clientSecret: `${next("seti")}_secret_fake` };
      });
    },
    getPaymentMethod: (id) =>
      Promise.resolve().then(() => {
        failIfScripted("getPaymentMethod");
        const pm = paymentMethods.get(id);
        if (pm === undefined) throw new StripeError("invalid", "resource_missing");
        return { id, ...pm };
      }),
    detachPaymentMethod: (id, idempotencyKey) => {
      failIfScripted("detachPaymentMethod");
      return once(
        idempotencyKey,
        () => {
          const pm = paymentMethods.get(id);
          // As at Stripe: a payment method attached to no customer cannot be detached (a 400).
          if (pm !== undefined && pm.customerId === undefined) throw new StripeError("invalid");
          detached.push(id);
          // A detached payment method belongs to no customer any more.
          if (pm !== undefined) paymentMethods.set(id, { ...pm, customerId: undefined });
        },
        "detachPaymentMethod",
      );
    },
    async createPaymentIntent(input) {
      failIfScripted("createPaymentIntent");
      return once(input.idempotencyKey, () => {
        const scripted = answers.findIndex((a) => a.method === "createPaymentIntent");
        const status: HoldStatus =
          scripted >= 0
            ? (answers.splice(scripted, 1)[0]?.status ?? "other")
            : input.capture === "manual"
              ? "requires_capture"
              : "succeeded";
        const id = next("pi");
        intents.set(id, {
          id,
          amount: input.amountCents,
          captured: status === "succeeded" ? input.amountCents : 0,
          refunded: 0,
          status: status === "succeeded" ? "succeeded" : "requires_capture",
          customerId: input.customerId,
          paymentMethodId: input.paymentMethodId,
          offSession: input.offSession,
          metadata: { ...input.metadata },
        });
        return { id, status, chargeId: next("ch") };
      });
    },
    async capturePaymentIntent({ id, amountCents, idempotencyKey }) {
      failIfScripted("capturePaymentIntent");
      // As at Stripe: a key used again with other parameters is refused (400, idempotency_error),
      // never answered from the first request.
      const firstAmount = captureAmounts.get(idempotencyKey);
      if (firstAmount !== undefined && firstAmount !== amountCents) {
        throw new StripeError("invalid", "idempotency_error");
      }
      captureAmounts.set(idempotencyKey, amountCents);
      return once(idempotencyKey, () => {
        const pi = intents.get(id);
        if (pi?.status === "requires_capture" && expireAuthorisations) {
          pi.status = "canceled";
          pi.cancellationReason = "automatic";
        }
        if (pi?.status !== "requires_capture") {
          throw new StripeError("invalid", "payment_intent_unexpected_state");
        }
        if (amountCents > pi.amount) throw new StripeError("invalid", "amount_too_large");
        pi.captured = amountCents;
        pi.status = "succeeded";
        return { status: "succeeded" as const, chargeId: next("ch") };
      });
    },
    async cancelPaymentIntent(id, key) {
      failIfScripted("cancelPaymentIntent");
      await once(key, () => {
        const link = linkIntents.get(id);
        if (link !== undefined) {
          // As at Stripe: only a PaymentIntent not yet paid or cancelled can be cancelled.
          if (link.status === "canceled" || link.status === "succeeded")
            throw new StripeError("invalid", "payment_intent_unexpected_state");
          link.status = "canceled";
          link.amountCapturableCents = 0;
          return true;
        }
        const pi = intents.get(id);
        if (pi === undefined) throw new StripeError("invalid", "resource_missing");
        // As at Stripe: a PaymentIntent already cancelled (a lapse included) or captured cannot be
        // cancelled (400, `payment_intent_unexpected_state`).
        if (pi.status === "canceled" || pi.status === "succeeded")
          throw new StripeError("invalid", "payment_intent_unexpected_state");
        pi.status = "canceled";
        return true;
      });
    },
    getPaymentIntent: (id) =>
      Promise.resolve().then(() => {
        failIfScripted("getPaymentIntent");
        const link = linkIntents.get(id);
        if (link !== undefined)
          return {
            status: link.status,
            amountReceivedCents: link.amountReceivedCents,
            cancellationReason: linkCancellations.get(id),
          };
        const pi = intents.get(id);
        if (pi === undefined) throw new StripeError("invalid", "resource_missing");
        return {
          status: pi.status,
          amountReceivedCents: pi.captured,
          cancellationReason: pi.cancellationReason,
        };
      }),
    createRefund: ({ paymentIntentId, amountCents, idempotencyKey, refundId }) => {
      failIfScripted("createRefund");
      return once(
        idempotencyKey,
        () => {
          const made = () => {
            const r = {
              id: next("re"),
              pi: paymentIntentId,
              amount: amountCents,
              refundId,
              status: "succeeded" as const,
            };
            refunds.push(r);
            return { id: r.id };
          };
          const link = linkIntents.get(paymentIntentId);
          if (link !== undefined) {
            // As at Stripe: a refund changes the charge, never the PaymentIntent's `succeeded`.
            if (link.amountRefundedCents + amountCents > link.amountReceivedCents)
              throw new StripeError("invalid", "charge_already_refunded");
            link.amountRefundedCents += amountCents;
            return made();
          }
          const pi = intents.get(paymentIntentId);
          if (pi === undefined) throw new StripeError("invalid", "resource_missing");
          if (pi.refunded + amountCents > pi.captured)
            throw new StripeError("invalid", "charge_already_refunded");
          pi.refunded += amountCents;
          return made();
        },
        "createRefund",
      );
    },
    refundsOn: (paymentIntentId) =>
      Promise.resolve().then(() => {
        failIfScripted("refundsOn");
        // As at Stripe: the newest first, the failed and cancelled ones among them.
        return refunds
          .filter((r) => r.pi === paymentIntentId)
          .reverse()
          .map((r) => ({
            id: r.id,
            refundId: r.refundId,
            amountCents: r.amount,
            status: r.status,
          }));
      }),
    createCheckoutSession: (input) => {
      failIfScripted("createCheckoutSession");
      // As Stripe: a key used again with other parameters is refused (idempotency_error).
      const params = JSON.stringify({ ...input, idempotencyKey: undefined });
      const first = sessionParams.get(input.idempotencyKey);
      if (first !== undefined && first !== params)
        return Promise.reject(new StripeError("invalid", "idempotency_error"));
      sessionParams.set(input.idempotencyKey, params);
      return once(input.idempotencyKey, () => {
        const id = next("cs_test");
        sessions.push({
          id,
          amount: input.amountCents,
          metadata: { ...input.metadata },
          successUrl: input.successUrl,
          cancelUrl: input.cancelUrl,
        });
        return { id, url: `https://checkout.stripe.com/c/pay/${id}`, expiresAt: input.expiresAt };
      });
    },
    createTransfer: (input) => {
      failIfScripted("createTransfer");
      return once(
        input.idempotencyKey,
        () => {
          const t = {
            id: next("tr"),
            destination: input.destination,
            amount: input.amountCents,
            group: input.transferGroup,
          };
          transfers.push(t);
          return { id: t.id };
        },
        "createTransfer",
      );
    },
    transferInGroup: (group) =>
      Promise.resolve().then(() => {
        failIfScripted("transferInGroup");
        const t = transfers.find((x) => x.group === group);
        return t === undefined ? undefined : { id: t.id, amountCents: t.amount };
      }),
    // Links on our pay page (D-152) are made only against Stripe's test mode (test/integration);
    // a test may put one at Stripe to be read (`putLinkIntent`), any other is unreachable.
    createLinkIntent: () => Promise.reject(new StripeError("unavailable")),
    readLinkIntent: (id) =>
      Promise.resolve().then(() => {
        failIfScripted("readLinkIntent");
        linkReads.push(id);
        const link = linkIntents.get(id);
        if (link === undefined) throw new StripeError("unavailable");
        return { ...link };
      }),
    expireCheckoutSession: (id) =>
      Promise.resolve().then(() => {
        failIfScripted("expireCheckoutSession");
        const session = sessions.find((x) => x.id === id);
        if (session === undefined) throw new StripeError("invalid", "resource_missing");
        session.expired = true;
      }),
    createRecipientAccount: ({ contactEmail, idempotencyKey, timeoutMs }) => {
      onboardingTimeouts.push({ method: "createRecipientAccount", timeoutMs });
      failIfScripted("createRecipientAccount");
      return once(
        idempotencyKey,
        () => {
          const id = next("acct");
          accounts.push({ id, contactEmail });
          return { id };
        },
        "createRecipientAccount",
      );
    },
    createAccountLink: ({ accountId, timeoutMs }) =>
      Promise.resolve().then(() => {
        onboardingTimeouts.push({ method: "createAccountLink", timeoutMs });
        failIfScripted("createAccountLink");
        const url = `https://connect.stripe.com/setup/e/${accountId}/${String(accountLinks.length + 1)}`;
        accountLinks.push({ accountId, url });
        return { url, expiresAt: Date.now() + 300_000 };
      }),
    getRecipientAccount: ({ accountId, timeoutMs }) =>
      Promise.resolve().then(() => {
        recipientReads.push({ accountId, timeoutMs });
        failIfScripted("getRecipientAccount");
        const account = recipients.get(accountId);
        if (account === undefined) throw new StripeError("invalid", "not_found");
        return account;
      }),
    async stageDisputeEvidence({ disputeId, evidence: e, idempotencyKey }) {
      failIfScripted("stageDisputeEvidence");
      await once(idempotencyKey, () => {
        evidence.push({ disputeId, evidence: e });
        return true;
      });
    },
  };

  /** Simulates a link payment arriving: a succeeded PaymentIntent the Checkout Session made. */
  const paidIntent = (amount: number, metadata: Record<string, string>): string => {
    const id = next("pi");
    intents.set(id, {
      id,
      amount,
      captured: amount,
      refunded: 0,
      status: "succeeded",
      customerId: "",
      paymentMethodId: "",
      offSession: false,
      metadata,
    });
    return id;
  };

  return {
    stripe,
    intents,
    refunds,
    transfers,
    sessions,
    accounts,
    accountLinks,
    onboardingTimeouts,
    recipients,
    recipientReads,
    evidence,
    deletedCustomers,
    detached,
    setups,
    paymentMethods,
    calls,
    paidIntent,
    linkIntents,
    linkReads,
    /** A link PaymentIntent as Stripe has it now (D-152): what `readLinkIntent` answers for it. */
    putLinkIntent(intent: LinkIntent) {
      linkIntents.set(intent.id, { ...intent });
    },
    failNext(method: string, failure: StripeFailure, code?: string) {
      failures.push({ method, failure, ...(code === undefined ? {} : { code }) });
    },
    /** Stripe answers again: no failure scripted before is left. */
    clearFailures() {
      failures.length = 0;
    },
    answerNext(method: string, status: HoldStatus) {
      answers.push({ method, status });
    },
    expireAuthorisations(on = true) {
      expireAuthorisations = on;
    },
    /**
     * Stripe lets one authorisation lapse now (about 7 days after it was made): the PaymentIntent,
     * a PIN hold's or a link's, is `canceled` with `cancellation_reason: automatic`.
     */
    lapse(id: string) {
      const link = linkIntents.get(id);
      if (link !== undefined) {
        link.status = "canceled";
        link.amountCapturableCents = 0;
        linkCancellations.set(id, "automatic");
        return;
      }
      const pi = intents.get(id);
      if (pi === undefined) throw new Error("no such PaymentIntent");
      pi.status = "canceled";
      pi.cancellationReason = "automatic";
    },
    /**
     * The bank refuses a refund Stripe already made, or it is cancelled: the money is back with us,
     * not with the customer, and the refund stays in Stripe's list with that status.
     */
    undoRefund(id: string, status: "failed" | "canceled") {
      const r = refunds.find((x) => x.id === id);
      if (r === undefined) throw new Error("no such refund");
      r.status = status;
      const link = linkIntents.get(r.pi);
      if (link !== undefined) link.amountRefundedCents -= r.amount;
      const pi = intents.get(r.pi);
      if (pi !== undefined) pi.refunded -= r.amount;
    },
    /** A refund made in Stripe's dashboard: no id of ours on it. */
    dashboardRefund(paymentIntentId: string, amount: number) {
      const pi = intents.get(paymentIntentId);
      if (pi === undefined) throw new Error("no such PaymentIntent");
      pi.refunded += amount;
      refunds.push({
        id: next("re"),
        pi: paymentIntentId,
        amount,
        refundId: undefined,
        status: "succeeded",
      });
    },
    /** The next call of `method` happens at Stripe, but its answer is lost (a timeout). */
    loseNextAnswer(method: string) {
      lostAnswers.push(method);
    },
    /** The next call of `method` fails with a 500 that Stripe keeps for its key (24 hours). */
    failNextAndKeep(method: string) {
      keptFailures.push(method);
    },
    /** Stripe keeps an idempotency key for 24 hours: past that, a key is new again. */
    forgetKeys() {
      keys.clear();
    },
  };
}

export type FakeStripe = ReturnType<typeof fakeStripe>;
