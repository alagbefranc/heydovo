import type { Api, ApiResult } from "./api";
import { isStripeCheckoutUrl } from "./flow";

/**
 * The pay page's rules (D-152), kept out of React so they are unit-tested (test/pay.test.ts).
 */

/** Where Stripe sends the browser back if a payment method needs a full-page redirect. */
export const PAID_RETURN_PATH = "/l/paid";

export type PayStart =
  | { mode: "embedded"; clientSecret: string; amountCents: number }
  | { mode: "checkout"; url: string };

/**
 * Starts paying: the PaymentIntent's client secret for the embedded form (getPaymentSession).
 * Only NOT_FOUND (no embedded-mode link for this ref: a link opened in Checkout mode) falls back to
 * Stripe Checkout (getCheckoutUrl, deprecated), with the action's idempotency key; every other
 * refusal is the page's to show (LINK_INVALID, LINK_EXPIRED, CONFLICT, OTP_REQUIRED…). Each call
 * solves its own Turnstile token (tokens are single-use; src/lib/api.ts), so the fallback and any
 * run again after the texted code or "Try again" carry fresh ones.
 */
export async function startPayment(api: Api, idempotencyKey: string): Promise<ApiResult<PayStart>> {
  const session = await api.call("getPaymentSession", {});
  if (session.ok) {
    const { clientSecret, amountCents } = session.data;
    return { ok: true, data: { mode: "embedded", clientSecret, amountCents } };
  }
  if (session.code !== "NOT_FOUND") return session;
  const checkout = await api.call("getCheckoutUrl", { idempotencyKey });
  if (!checkout.ok) return checkout;
  // The browser goes only to Stripe's hosted checkout (docs/overnight D10).
  if (!isStripeCheckoutUrl(checkout.data.url)) return { ok: false, code: "CHECKOUT_URL_REFUSED" };
  return { ok: true, data: { mode: "checkout", url: checkout.data.url } };
}

/**
 * Where the order or booking is once the card is authorised (packages/contracts OrderStatus and
 * BookingStatus): confirmed by the webhook or further on is done; closed, or back to a summary (a
 * change in chat; the wallet voids the late hold), is ended. Anything else waits, so a status this
 * build does not know never reads as paid.
 */
const DONE = new Set([
  ...["CONFIRMED", "ACCEPTED", "PREPARING", "READY", "COURIER_ASSIGNED", "PICKED_UP"],
  ...["DELIVERED", "READY_FOR_PICKUP", "COLLECTED", "COMPLETED"],
  ...["BOOKED", "ON_THE_WAY", "STARTED", "FINAL_QUOTE_PENDING", "FINAL_APPROVED", "DONE"],
]);
const ENDED = new Set([
  ...["DRAFT", "SUMMARY_SHOWN", "EXPIRED", "FAILED", "DECLINED", "AUTO_CANCELLED", "CANCELLED"],
  ...["DELIVERY_FAILED", "UNCLAIMED", "CANCELLED_LATE", "VENDOR_CANCELLED", "NO_SHOW"],
]);

/**
 * After Stripe authorised the card (or the wallet answered CONFLICT), the page polls the order's
 * status: only Stripe's signed webhook (through the wallet) confirms it, never the browser.
 */
// It reads the order's status, so it can tell only the payment that moves the order out of
// AWAITING_PAYMENT: a later link on a confirmed order (a `delivery_extra`) would read as done at
// once. The approvable-amount gate allows only AWAITING_PAYMENT today; change both together.
export function pollStep(status: string): "wait" | "done" | "ended" {
  if (DONE.has(status)) return "done";
  return ENDED.has(status) ? "ended" : "wait";
}

/** After this many looks in a row that end in "are you a person?", the page stops asking (D-262). */
export const UNCHECKED_LOOKS = 2;

/**
 * How many looks at the order have now ended there in a row: the box not ticked, or no answer from
 * Cloudflare. One that went through, answered or not, starts the count again. Without it someone who
 * never ticks waits 20 times 90 seconds on "This takes a few seconds".
 */
export function uncheckedLooks(before: number, code: string | undefined): number {
  return code === "TURNSTILE" || code === "TURNSTILE_SILENT" ? before + 1 : 0;
}
