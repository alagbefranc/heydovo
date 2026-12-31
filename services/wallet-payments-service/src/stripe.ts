import { z } from "zod";

/**
 * Stripe, through plain fetch (no SDK; docs/overnight/step-12-decisions.md). Everything the wallet
 * asks of Stripe goes through the `Stripe` port below; src/stripe-fetch.ts is the real adapter and
 * test/fake-stripe.ts the in-memory one. Every write carries an Idempotency-Key derived from the
 * caller's own key, so a retry can never charge, refund or transfer twice (golden rule 9).
 * Only Stripe's references are kept: never a card number (docs/SECURITY.md, Payments).
 */

export type StripeFailure =
  /** The bank declined the card (or insufficient funds): a customer-facing refusal. */
  | "card_declined"
  /** The bank asks for 3-D Secure, which needs the customer on our page (step 14). */
  | "authentication_required"
  /** The object does not exist or is not in a state for this (an expired authorisation). */
  | "invalid"
  /** Stripe could not be reached, timed out, or answered 5xx / 429: the outcome may be unknown. */
  | "unavailable";

export class StripeError extends Error {
  readonly failure: StripeFailure;
  /** Stripe's own short code (`card_declined`, `resource_missing`), never its message. */
  readonly stripeCode: string | undefined;

  constructor(failure: StripeFailure, stripeCode?: string) {
    super(`stripe ${failure}`);
    this.name = "StripeError";
    this.failure = failure;
    this.stripeCode = stripeCode;
  }
}

/** Metadata Stripe keeps on the PaymentIntent or Checkout Session: ids only, never personal data. */
export interface PaymentMetadata {
  purpose: "order_hold" | "order_link" | "order_charge";
  holdId: string;
  userId: string;
  refType: string;
  refId: string;
  part: string;
}

/** The SetupIntent metadata's purpose for a card the Vault page adds (D-156; src/webhook.ts). */
export const VAULT_SETUP_PURPOSE = "vault_card";

export type HoldStatus = "requires_capture" | "succeeded" | "requires_action" | "other";

export interface Stripe {
  createCustomer(input: { userId: string; idempotencyKey: string }): Promise<{ id: string }>;
  deleteCustomer(customerId: string): Promise<void>;
  /**
   * A SetupIntent for the Vault page (D-156): its metadata names the user and when the setup
   * began, which come back in Stripe's signed `setup_intent.succeeded` (D-156 item 12).
   */
  createSetupIntent(input: {
    customerId: string;
    metadata: { userId: string; setupBeganAt: string };
    idempotencyKey: string;
  }): Promise<{ id: string; clientSecret: string }>;
  getPaymentMethod(id: string): Promise<{
    id: string;
    customerId: string | undefined;
    brand: string;
    last4: string;
    expMonth: number;
    expYear: number;
  }>;
  detachPaymentMethod(id: string, idempotencyKey: string): Promise<void>;
  /**
   * A PaymentIntent on the platform's account, confirmed at once with the saved card: a hold
   * (`capture: "manual"`) after the PIN, or an off-session charge (`capture: "automatic"`,
   * `offSession: true`) at a trades job's end under the booking's agreement (D-089 item 3).
   */
  createPaymentIntent(input: {
    amountCents: number;
    customerId: string;
    paymentMethodId: string;
    capture: "manual" | "automatic";
    offSession: boolean;
    metadata: PaymentMetadata;
    transferGroup: string;
    idempotencyKey: string;
  }): Promise<{ id: string; status: HoldStatus; chargeId: string | undefined }>;
  capturePaymentIntent(input: {
    id: string;
    amountCents: number;
    idempotencyKey: string;
  }): Promise<{ status: HoldStatus; chargeId: string | undefined }>;
  cancelPaymentIntent(id: string, idempotencyKey: string): Promise<void>;
  /**
   * A PaymentIntent's state, read when a capture is refused: was it already captured (and for how
   * much), or cancelled, and why (`automatic`: the authorisation lapsed).
   */
  getPaymentIntent(id: string): Promise<{
    status: string;
    amountReceivedCents: number;
    cancellationReason: string | undefined;
  }>;
  createRefund(input: {
    paymentIntentId: string;
    amountCents: number;
    idempotencyKey: string;
    refundId: string;
  }): Promise<{ id: string }>;
  /**
   * Every refund Stripe has for a payment, the failed and cancelled ones included: asked before
   * one is sent, since Stripe forgets an idempotency key after 24 hours (D-243). All of them or a
   * StripeError, never a part of the list.
   */
  refundsOn(paymentIntentId: string): Promise<StripeRefund[]>;
  /**
   * A payment link's PaymentIntent (D-152), left unconfirmed for the pay page's Payment Element:
   * CAD, cards only (Apple and Google Pay ride on card), no customer, `capture: "manual"` (an
   * authorisation captured at fulfilment) or `"automatic"` (a trades booking charged at once).
   */
  createLinkIntent(input: {
    amountCents: number;
    capture: "manual" | "automatic";
    metadata: PaymentMetadata;
    transferGroup: string;
    idempotencyKey: string;
  }): Promise<{ id: string }>;
  /**
   * A link PaymentIntent as Stripe has it now: what the webhook checks before an order is
   * confirmed, and the client secret the pay page needs (never stored or logged). `authorisedAt`:
   * when its latest charge was made (ms), if any.
   */
  readLinkIntent(id: string): Promise<LinkIntent>;
  /** A Checkout Session (pay by link, D-076), paid at once (no manual capture), CAD. */
  createCheckoutSession(input: {
    amountCents: number;
    metadata: PaymentMetadata;
    expiresAt: number;
    successUrl: string;
    cancelUrl: string;
    transferGroup: string;
    idempotencyKey: string;
  }): Promise<{ id: string; url: string; expiresAt: number }>;
  /** Closes an open Checkout Session so it can no longer be paid (a link replaced by a new amount). */
  expireCheckoutSession(id: string): Promise<void>;
  createTransfer(input: {
    destination: string;
    amountCents: number;
    transferGroup: string;
    idempotencyKey: string;
    payoutId: string;
  }): Promise<{ id: string }>;
  /**
   * The transfer already made for a payout, if any (its `transfer_group` names the payout): asked
   * before a payout is retried, since Stripe forgets an idempotency key after 24 hours.
   */
  transferInGroup(transferGroup: string): Promise<{ id: string; amountCents: number } | undefined>;
  /**
   * Accounts v2, recipient configuration, Express dashboard (the recommended setup, PENDING). The
   * platform carries the account's losses and Stripe's fees (the owner, 2026-12-04); Stripe needs
   * the owner's contact email for that. `timeoutMs` instead of the usual 10 seconds.
   */
  createRecipientAccount(input: {
    vendorId: string;
    contactEmail: string;
    idempotencyKey: string;
    timeoutMs?: number | undefined;
  }): Promise<{ id: string }>;
  /**
   * An onboarding link for a recipient account: a new one each time (it opens once and ends within
   * minutes), so it carries no idempotency key. Only on Stripe's own hosts.
   */
  createAccountLink(input: {
    accountId: string;
    refreshUrl: string;
    returnUrl: string;
    timeoutMs?: number | undefined;
  }): Promise<{ url: string; expiresAt: number }>;
  /** A recipient account as Stripe has it now (D-256). Nothing personal is taken from the answer. */
  getRecipientAccount(input: {
    accountId: string;
    timeoutMs?: number | undefined;
  }): Promise<RecipientAccount>;
  /**
   * Stages evidence on a dispute without submitting it (`submit=false`): Stripe takes evidence
   * once, so staff attach the files and submit in Stripe's dashboard (docs/overnight decision 16).
   */
  stageDisputeEvidence(input: {
    disputeId: string;
    evidence: Record<string, string>;
    idempotencyKey: string;
  }): Promise<void>;
}

/** A capability's status, and Stripe's short codes for why (never its text). */
export interface Capability {
  status: string;
  codes: string[];
}

/**
 * What Stripe says of a recipient account, in its own words (src/payout-setup.ts reads them).
 * Undefined is what Stripe left out: never "nothing due", never "active".
 */
export interface RecipientAccount {
  /** Closed, or rejected by the platform. */
  closed: boolean;
  /** `stripe_transfers`: whether we can pay the account. */
  transfers: Capability | undefined;
  /** `payouts`: whether Stripe can pay its bank account. */
  payouts: Capability | undefined;
  /** What Stripe asks for: from whom (`user`, `stripe`), and how soon. Empty: nothing. */
  requirements: { awaiting: string; deadline: string }[] | undefined;
  /** Across all of them: the strictest status, and the soonest time one has an effect. */
  soonest: { status: string; at: number | undefined } | undefined;
}

export interface StripeRefund {
  id: string;
  /** metadata.refund_id, as the wallet set it; none on a refund made in Stripe's dashboard. */
  refundId: string | undefined;
  amountCents: number;
  /** Stripe's: `failed` and `canceled` gave nothing back, any other did or will. */
  status: string | undefined;
}

export interface LinkIntent {
  id: string;
  status: string;
  amountCents: number;
  amountCapturableCents: number;
  amountReceivedCents: number;
  /**
   * What its latest charge has had refunded (0 without a charge). Stripe keeps a refunded
   * PaymentIntent `succeeded` with its `amount_received`: only the charge shows the refund.
   */
  amountRefundedCents: number;
  currency: string;
  captureMethod: string;
  /** metadata.purpose and metadata.hold_id, as the wallet set them. */
  purpose: string | undefined;
  holdId: string | undefined;
  clientSecret: string;
  authorisedAt: number | undefined;
}

const STRIPE_ID_BODY = /^[A-Za-z0-9_]{6,250}$/;

/** Stripe ids we store: one of the literal prefixes and a safe body, never anything else. */
export const StripeId = (...prefixes: readonly [string, ...string[]]) =>
  z
    .string()
    .refine(
      (id) =>
        prefixes.some((p) => id.startsWith(`${p}_`) && STRIPE_ID_BODY.test(id.slice(p.length + 1))),
      "not a Stripe id",
    );
