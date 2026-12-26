import { z } from "zod";

import { StripeError, StripeId, VAULT_SETUP_PURPOSE } from "./stripe";
import type { HoldStatus, PaymentMetadata, Stripe, StripeRefund } from "./stripe";

/**
 * The real Stripe adapter: plain fetch to api.stripe.com only, the secret key only in the
 * Authorization header, a 10-second timeout (or the call's own), no redirects followed, the response
 * read up to 256 KiB and checked with zod. Errors carry a failure kind and Stripe's short code, never the
 * request, Stripe's message or a URL (docs/SECURITY.md rules 8 and 13).
 *
 * The API versions are pinned [CONFIRM at the first test-mode run: docs/overnight/step-12-decisions.md];
 * Accounts v2 (the recipient setup) is JSON over /v2 and needs a v2 version string.
 */
export const STRIPE_API_VERSION = "2025-09-30.clover";
export const STRIPE_V2_API_VERSION = "2025-09-30.preview";

const BASE = "https://api.stripe.com";
const TIMEOUT_MS = 10_000;
const MAX_BYTES = 256 * 1024;
/** Pages of 100 refunds read for one payment: far past any payment's, so a list always ends. */
const REFUND_PAGES = 10;

type Fetch = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** application/x-www-form-urlencoded, nested as Stripe reads it (`a[b]=c`, `list[0]=x`). */
export function formEncode(value: Record<string, unknown>): string {
  const out = new URLSearchParams();
  const walk = (prefix: string, v: unknown): void => {
    if (v === undefined || v === null) return;
    if (Array.isArray(v)) {
      v.forEach((item, i) => {
        walk(`${prefix}[${String(i)}]`, item);
      });
    } else if (typeof v === "object") {
      for (const [k, inner] of Object.entries(v))
        walk(prefix === "" ? k : `${prefix}[${k}]`, inner);
    } else if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") {
      out.append(prefix, String(v));
    } else {
      throw new TypeError("formEncode: a value Stripe cannot take");
    }
  };
  walk("", value);
  return out.toString();
}

/** An id that goes into a path: a Stripe id's shape only, so nothing can change the path. */
const pathId = (id: string): string => {
  if (!/^[a-z]{2,6}_[A-Za-z0-9_]{6,250}$/.test(id)) throw new StripeError("invalid");
  return id;
};

const ErrorBody = z.object({
  error: z.object({ type: z.string().max(100).optional(), code: z.string().max(100).optional() }),
});

/** One of Stripe's words. One that is missing is no word we know, so nothing is decided from it. */
const word = z
  .string()
  .max(100)
  .nullish()
  .transform((w) => w ?? "unknown");
const CapabilityBody = z
  .object({ status: word, status_details: z.array(z.object({ code: word })).nullish() })
  .nullish()
  .transform((c) => c && { status: c.status, codes: (c.status_details ?? []).map((d) => d.code) });
/**
 * An Accounts v2 account, only what `getRecipientAccount` reads. `closed` and `rejection` are in
 * Stripe's current reference and not in the pinned version, which may never send them.
 */
const RecipientBody = z.object({
  closed: z.boolean().nullish(),
  rejection: z.object({ platform_rejection: z.object({}).nullish() }).nullish(),
  configuration: z
    .object({
      recipient: z
        .object({
          capabilities: z
            .object({
              stripe_balance: z
                .object({ stripe_transfers: CapabilityBody, payouts: CapabilityBody })
                .nullish(),
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
  requirements: z
    .object({
      entries: z
        .array(
          z.object({
            awaiting_action_from: word,
            minimum_deadline: z.object({ status: word }).nullish(),
          }),
        )
        .nullish(),
      summary: z
        .object({
          minimum_deadline: z
            .object({
              status: word,
              time: z.iso.datetime({ offset: true }).optional().catch(undefined),
            })
            .nullish(),
        })
        .nullish(),
    })
    .nullish(),
});

const metadataOf = (m: PaymentMetadata) => ({
  purpose: m.purpose,
  hold_id: m.holdId,
  user_id: m.userId,
  ref_type: m.refType,
  ref_id: m.refId,
  part: m.part,
});

const piStatus = (status: string): HoldStatus =>
  status === "requires_capture" || status === "succeeded" || status === "requires_action"
    ? status
    : "other";

const PaymentIntentBody = z.object({
  id: StripeId("pi"),
  status: z.string().max(40),
  latest_charge: z.union([StripeId("ch"), StripeId("py"), z.null()]).optional(),
  amount_received: z.int().min(0).optional(),
  cancellation_reason: z.string().max(60).nullable().optional(),
});

const RefundPage = z.object({
  data: z
    .array(
      z.object({
        id: StripeId("re", "pyr"),
        amount: z.int().min(0),
        status: z.string().max(40).nullable().optional(),
        metadata: z.record(z.string(), z.string()).nullable().optional(),
      }),
    )
    .max(100),
  has_more: z.boolean(),
});

async function readCapped(response: Response): Promise<string> {
  if (response.body === null) return "";
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BYTES) {
      await reader.cancel().catch(() => undefined);
      throw new StripeError("unavailable");
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  return new TextDecoder().decode(all);
}

export function stripeOverFetch(options: { secretKey: string; fetch: Fetch }): Stripe {
  async function call<T>(
    schema: z.ZodType<T>,
    request: {
      method: "GET" | "POST" | "DELETE";
      path: string;
      form?: Record<string, unknown>;
      json?: Record<string, unknown>;
      idempotencyKey?: string;
      timeoutMs?: number | undefined;
    },
  ): Promise<T> {
    const v2 = request.path.startsWith("/v2/");
    const headers: Record<string, string> = {
      authorization: `Bearer ${options.secretKey}`,
      "stripe-version": v2 ? STRIPE_V2_API_VERSION : STRIPE_API_VERSION,
    };
    let body: string | undefined;
    if (request.json !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(request.json);
    } else if (request.form !== undefined) {
      headers["content-type"] = "application/x-www-form-urlencoded";
      body = formEncode(request.form);
    }
    if (request.idempotencyKey !== undefined) headers["idempotency-key"] = request.idempotencyKey;
    let response: Response;
    try {
      response = await options.fetch(`${BASE}${request.path}`, {
        method: request.method,
        headers,
        ...(body === undefined ? {} : { body }),
        redirect: "manual",
        signal: AbortSignal.timeout(request.timeoutMs ?? TIMEOUT_MS),
      });
    } catch {
      throw new StripeError("unavailable");
    }
    const text = await readCapped(response);
    if (response.status >= 200 && response.status < 300) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new StripeError("unavailable");
      }
      const checked = schema.safeParse(parsed);
      if (!checked.success) throw new StripeError("unavailable");
      return checked.data;
    }
    if (response.status === 429 || response.status >= 500 || response.status < 400) {
      throw new StripeError("unavailable");
    }
    let code: string | undefined;
    let type: string | undefined;
    try {
      const error = ErrorBody.safeParse(JSON.parse(text));
      if (error.success) {
        code = error.data.error.code;
        type = error.data.error.type;
      }
    } catch {
      // No body we can read: an invalid request without a code.
    }
    if (code === "authentication_required") throw new StripeError("authentication_required", code);
    if (type === "card_error" || response.status === 402)
      throw new StripeError("card_declined", code);
    if (response.status === 409) throw new StripeError("unavailable", code);
    throw new StripeError("invalid", code);
  }

  const Ok = z.object({});

  return {
    createCustomer: async ({ userId, idempotencyKey }) =>
      call(z.object({ id: StripeId("cus") }), {
        method: "POST",
        path: "/v1/customers",
        // No name, phone or email: only our id (docs/ALGORITHMS.md §22, nothing personal at Stripe
        // beyond the card the customer gives Stripe themselves).
        form: { metadata: { user_id: userId } },
        idempotencyKey,
      }),

    async deleteCustomer(customerId) {
      await call(Ok, { method: "DELETE", path: `/v1/customers/${pathId(customerId)}` });
    },

    async createSetupIntent({ customerId, metadata, idempotencyKey }) {
      const out = await call(
        z.object({ id: StripeId("seti"), client_secret: z.string().min(10).max(300) }),
        {
          method: "POST",
          path: "/v1/setup_intents",
          form: {
            customer: customerId,
            usage: "off_session",
            // Cards only (D-089): the webhook saves a card's brand, last 4 and expiry, and no
            // other kind of payment method can be held or charged from the Vault.
            payment_method_types: ["card"],
            metadata: {
              purpose: VAULT_SETUP_PURPOSE,
              user_id: metadata.userId,
              setup_began_at: metadata.setupBeganAt,
            },
          },
          idempotencyKey,
        },
      );
      return { id: out.id, clientSecret: out.client_secret };
    },

    async getPaymentMethod(id) {
      const out = await call(
        z.object({
          id: StripeId("pm"),
          customer: z.union([StripeId("cus"), z.null()]).optional(),
          card: z.object({
            brand: z.string().regex(/^[a-z_]{1,30}$/),
            last4: z.string().regex(/^\d{4}$/),
            exp_month: z.int().min(1).max(12),
            exp_year: z.int().min(2000).max(2100),
          }),
        }),
        { method: "GET", path: `/v1/payment_methods/${pathId(id)}` },
      );
      return {
        id: out.id,
        customerId: out.customer ?? undefined,
        brand: out.card.brand,
        last4: out.card.last4,
        expMonth: out.card.exp_month,
        expYear: out.card.exp_year,
      };
    },

    async detachPaymentMethod(id, idempotencyKey) {
      await call(Ok, {
        method: "POST",
        path: `/v1/payment_methods/${pathId(id)}/detach`,
        form: {},
        idempotencyKey,
      });
    },

    async createPaymentIntent(input) {
      const out = await call(PaymentIntentBody, {
        method: "POST",
        path: "/v1/payment_intents",
        form: {
          amount: input.amountCents,
          currency: "cad",
          customer: input.customerId,
          payment_method: input.paymentMethodId,
          capture_method: input.capture,
          confirm: true,
          ...(input.offSession ? { off_session: true } : {}),
          // Saved cards only, never a redirect: 3-D Secure, when asked, needs our page (step 14).
          automatic_payment_methods: { enabled: true, allow_redirects: "never" },
          transfer_group: input.transferGroup,
          metadata: metadataOf(input.metadata),
        },
        idempotencyKey: input.idempotencyKey,
      });
      return { id: out.id, status: piStatus(out.status), chargeId: out.latest_charge ?? undefined };
    },

    createLinkIntent: async (input) =>
      call(z.object({ id: StripeId("pi") }), {
        method: "POST",
        path: "/v1/payment_intents",
        form: {
          amount: input.amountCents,
          currency: "cad",
          capture_method: input.capture,
          // Cards only: Apple Pay and Google Pay ride on card; no Link, no redirect methods.
          payment_method_types: ["card"],
          transfer_group: input.transferGroup,
          metadata: metadataOf(input.metadata),
        },
        idempotencyKey: input.idempotencyKey,
      }),

    async readLinkIntent(id) {
      const out = await call(
        z.object({
          id: StripeId("pi"),
          status: z.string().max(40),
          amount: z.int().min(0),
          amount_capturable: z.int().min(0),
          amount_received: z.int().min(0),
          currency: z.string().max(10),
          capture_method: z.string().max(40),
          client_secret: z
            .string()
            .max(200)
            .regex(/^pi_.+_secret_.+$/),
          metadata: z.record(z.string(), z.string()),
          latest_charge: z
            .union([z.object({ created: z.int(), amount_refunded: z.int().min(0) }), z.null()])
            .optional(),
        }),
        {
          method: "GET",
          path: `/v1/payment_intents/${pathId(id)}?expand[]=latest_charge`,
        },
      );
      return {
        id: out.id,
        status: out.status,
        amountCents: out.amount,
        amountCapturableCents: out.amount_capturable,
        amountReceivedCents: out.amount_received,
        amountRefundedCents: out.latest_charge?.amount_refunded ?? 0,
        currency: out.currency,
        captureMethod: out.capture_method,
        purpose: out.metadata["purpose"],
        holdId: out.metadata["hold_id"],
        clientSecret: out.client_secret,
        authorisedAt:
          out.latest_charge === null || out.latest_charge === undefined
            ? undefined
            : out.latest_charge.created * 1000,
      };
    },

    async capturePaymentIntent({ id, amountCents, idempotencyKey }) {
      const out = await call(PaymentIntentBody, {
        method: "POST",
        path: `/v1/payment_intents/${pathId(id)}/capture`,
        form: { amount_to_capture: amountCents },
        idempotencyKey,
      });
      return { status: piStatus(out.status), chargeId: out.latest_charge ?? undefined };
    },

    async cancelPaymentIntent(id, idempotencyKey) {
      await call(Ok, {
        method: "POST",
        path: `/v1/payment_intents/${pathId(id)}/cancel`,
        form: {},
        idempotencyKey,
      });
    },

    async getPaymentIntent(id) {
      const out = await call(PaymentIntentBody, {
        method: "GET",
        path: `/v1/payment_intents/${pathId(id)}`,
      });
      return {
        status: out.status,
        amountReceivedCents: out.amount_received ?? 0,
        cancellationReason: out.cancellation_reason ?? undefined,
      };
    },

    createRefund: async ({ paymentIntentId, amountCents, idempotencyKey, refundId }) =>
      call(z.object({ id: StripeId("re") }), {
        method: "POST",
        path: "/v1/refunds",
        form: {
          payment_intent: paymentIntentId,
          amount: amountCents,
          metadata: { refund_id: refundId },
        },
        idempotencyKey,
      }),

    async refundsOn(paymentIntentId) {
      const all: StripeRefund[] = [];
      let after: string | undefined;
      for (let page = 0; page < REFUND_PAGES; page += 1) {
        const query = new URLSearchParams({
          payment_intent: pathId(paymentIntentId),
          limit: "100",
          ...(after === undefined ? {} : { starting_after: after }),
        });
        const out = await call(RefundPage, {
          method: "GET",
          path: `/v1/refunds?${query.toString()}`,
        });
        for (const r of out.data) {
          all.push({
            id: r.id,
            refundId: r.metadata?.["refund_id"],
            amountCents: r.amount,
            status: r.status ?? undefined,
          });
        }
        if (!out.has_more) return all;
        after = out.data.at(-1)?.id;
        if (after === undefined) break;
      }
      throw new StripeError("unavailable");
    },

    async createCheckoutSession(input) {
      const out = await call(
        z.object({
          id: StripeId("cs"),
          url: z
            .string()
            .max(2000)
            .regex(/^https:\/\/checkout\.stripe\.com\//),
          expires_at: z.int(),
        }),
        {
          method: "POST",
          path: "/v1/checkout/sessions",
          form: {
            mode: "payment",
            line_items: [
              {
                quantity: 1,
                price_data: {
                  currency: "cad",
                  unit_amount: input.amountCents,
                  product_data: { name: "Hey Dovo order" },
                },
              },
            ],
            expires_at: input.expiresAt,
            success_url: input.successUrl,
            cancel_url: input.cancelUrl,
            metadata: metadataOf(input.metadata),
            payment_intent_data: {
              transfer_group: input.transferGroup,
              metadata: metadataOf(input.metadata),
            },
          },
          idempotencyKey: input.idempotencyKey,
        },
      );
      return { id: out.id, url: out.url, expiresAt: out.expires_at };
    },

    async expireCheckoutSession(id) {
      await call(Ok, {
        method: "POST",
        path: `/v1/checkout/sessions/${pathId(id)}/expire`,
        form: {},
      });
    },

    createTransfer: async (input) =>
      call(z.object({ id: StripeId("tr") }), {
        method: "POST",
        path: "/v1/transfers",
        form: {
          amount: input.amountCents,
          currency: "cad",
          destination: input.destination,
          transfer_group: input.transferGroup,
          metadata: { payout_id: input.payoutId },
        },
        idempotencyKey: input.idempotencyKey,
      }),

    async transferInGroup(transferGroup) {
      const query = new URLSearchParams({ transfer_group: transferGroup, limit: "1" });
      const out = await call(
        z.object({
          data: z.array(z.object({ id: StripeId("tr"), amount: z.int().min(1) })).max(1),
        }),
        { method: "GET", path: `/v1/transfers?${query.toString()}` },
      );
      const first = out.data[0];
      return first === undefined ? undefined : { id: first.id, amountCents: first.amount };
    },

    createRecipientAccount: async ({ vendorId, contactEmail, idempotencyKey, timeoutMs }) =>
      call(z.object({ id: StripeId("acct") }), {
        method: "POST",
        path: "/v2/core/accounts",
        json: {
          contact_email: contactEmail,
          dashboard: "express",
          identity: { country: "ca" },
          defaults: {
            currency: "cad",
            // The platform carries losses and Stripe's fees (the owner, 2026-12-04).
            responsibilities: { fees_collector: "application", losses_collector: "application" },
          },
          configuration: {
            recipient: {
              capabilities: { stripe_balance: { stripe_transfers: { requested: true } } },
            },
          },
          metadata: { vendor_id: vendorId },
        },
        idempotencyKey,
        timeoutMs,
      }),

    async createAccountLink({ accountId, refreshUrl, returnUrl, timeoutMs }) {
      const out = await call(
        z.object({
          // Stripe's reference shows accounts.stripe.com, its test mode answered connect. (D-248).
          url: z
            .string()
            .max(2000)
            .regex(/^https:\/\/(?:connect|accounts)\.stripe\.com\//),
          expires_at: z.iso.datetime({ offset: true }),
        }),
        {
          method: "POST",
          path: "/v2/core/account_links",
          json: {
            account: accountId,
            use_case: {
              type: "account_onboarding",
              account_onboarding: {
                configurations: ["recipient"],
                refresh_url: refreshUrl,
                return_url: returnUrl,
              },
            },
          },
          timeoutMs,
        },
      );
      return { url: out.url, expiresAt: Date.parse(out.expires_at) };
    },

    async getRecipientAccount({ accountId, timeoutMs }) {
      const out = await call(RecipientBody.extend({ id: z.literal(accountId) }), {
        method: "GET",
        // Both come back null unless they are asked for.
        path: `/v2/core/accounts/${pathId(accountId)}?include[0]=configuration.recipient&include[1]=requirements`,
        timeoutMs,
      });
      const balance = out.configuration?.recipient?.capabilities?.stripe_balance;
      const entries = out.requirements?.entries;
      const soonest = out.requirements?.summary?.minimum_deadline ?? undefined;
      return {
        closed: out.closed === true || Boolean(out.rejection?.platform_rejection),
        transfers: balance?.stripe_transfers ?? undefined,
        payouts: balance?.payouts ?? undefined,
        // Null inside `requirements` is an empty list; `requirements` itself null is not said.
        requirements:
          entries === null
            ? []
            : entries?.map((entry) => ({
                awaiting: entry.awaiting_action_from,
                deadline: entry.minimum_deadline?.status ?? "unknown",
              })),
        soonest: soonest && {
          status: soonest.status,
          at: soonest.time === undefined ? undefined : Date.parse(soonest.time),
        },
      };
    },

    async stageDisputeEvidence({ disputeId, evidence, idempotencyKey }) {
      await call(Ok, {
        method: "POST",
        path: `/v1/disputes/${pathId(disputeId)}`,
        // Staged only: Stripe takes evidence once, so staff submit with the files (decision 16).
        form: { evidence, submit: false },
        idempotencyKey,
      });
    },
  };
}
