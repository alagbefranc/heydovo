import { describe, expect, it } from "vitest";

import { StripeError } from "../src/stripe";
import { formEncode, stripeOverFetch, STRIPE_API_VERSION } from "../src/stripe-fetch";
import { FAKE_STRIPE_SECRET_KEY } from "./fake-keys";

interface Seen {
  url: string;
  method: string;
  headers: Headers;
  body: string;
  redirect: RequestInit["redirect"];
  signal: boolean;
}

/** A fake fetch: records the request, answers what `reply` says. Never the network. */
function fakeFetch(reply: (seen: Seen) => Response | Promise<Response>) {
  const seen: Seen[] = [];
  const fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
    const s: Seen = {
      url: input instanceof Request ? input.url : String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      redirect: init?.redirect,
      signal: init?.signal !== undefined,
    };
    seen.push(s);
    return reply(s);
  };
  return { seen, stripe: stripeOverFetch({ secretKey: FAKE_STRIPE_SECRET_KEY, fetch }) };
}

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
const META = {
  purpose: "order_hold" as const,
  holdId: "0193a000-0000-7000-8000-0000000000aa",
  userId: "0193a000-0000-7000-8000-0000000000bb",
  refType: "order",
  refId: "0193a000-0000-7000-8000-0000000000cc",
  part: "order",
};

describe("formEncode", () => {
  it("encodes nested objects and arrays the way Stripe reads them", () => {
    expect(
      formEncode({ amount: 5, metadata: { hold_id: "a b" }, list: ["x", "y"], skip: undefined }),
    ).toBe("amount=5&metadata%5Bhold_id%5D=a+b&list%5B0%5D=x&list%5B1%5D=y");
  });
});

describe("the Stripe adapter (plain fetch)", () => {
  it("places a manual-capture hold with the saved card, the key, the version and no redirects", async () => {
    const f = fakeFetch(() =>
      ok({ id: "pi_123456789", status: "requires_capture", latest_charge: "ch_12345678" }),
    );
    const out = await f.stripe.createPaymentIntent({
      amountCents: 5182,
      customerId: "cus_12345678",
      paymentMethodId: "pm_12345678",
      capture: "manual",
      offSession: false,
      metadata: META,
      transferGroup: META.refId,
      idempotencyKey: "wallet:hold:abc12345",
    });
    expect(out).toEqual({
      id: "pi_123456789",
      status: "requires_capture",
      chargeId: "ch_12345678",
    });
    const [s] = f.seen;
    expect(s?.url).toBe("https://api.stripe.com/v1/payment_intents");
    expect(s?.method).toBe("POST");
    expect(s?.redirect).toBe("manual");
    expect(s?.signal).toBe(true);
    expect(s?.headers.get("authorization")).toBe(`Bearer ${FAKE_STRIPE_SECRET_KEY}`);
    expect(s?.headers.get("idempotency-key")).toBe("wallet:hold:abc12345");
    expect(s?.headers.get("stripe-version")).toBe(STRIPE_API_VERSION);
    const body = new URLSearchParams(s?.body);
    expect(body.get("amount")).toBe("5182");
    expect(body.get("currency")).toBe("cad");
    expect(body.get("capture_method")).toBe("manual");
    expect(body.get("confirm")).toBe("true");
    expect(body.get("customer")).toBe("cus_12345678");
    expect(body.get("payment_method")).toBe("pm_12345678");
    expect(body.get("metadata[hold_id]")).toBe(META.holdId);
    expect(body.get("off_session")).toBeNull();
    expect(body.get("automatic_payment_methods[allow_redirects]")).toBe("never");
  });

  it("a Vault SetupIntent: cards only (D-089), saved for off-session use, the Vault's metadata, the call's key", async () => {
    const f = fakeFetch(() =>
      ok({ id: "seti_12345678", client_secret: "seti_12345678_secret_000000" }),
    );
    const out = await f.stripe.createSetupIntent({
      customerId: "cus_12345678",
      metadata: { userId: META.userId, setupBeganAt: "2026-12-06T12:00:00.000Z" },
      idempotencyKey: "wallet:setup:abc12345",
    });
    expect(out).toEqual({ id: "seti_12345678", clientSecret: "seti_12345678_secret_000000" });
    const [s] = f.seen;
    expect(s?.url).toBe("https://api.stripe.com/v1/setup_intents");
    expect(s?.headers.get("idempotency-key")).toBe("wallet:setup:abc12345");
    const body = new URLSearchParams(s?.body);
    expect([...body.keys()].sort()).toEqual(
      [
        "customer",
        "usage",
        "payment_method_types[0]",
        "metadata[purpose]",
        "metadata[user_id]",
        "metadata[setup_began_at]",
      ].sort(),
    );
    expect(body.get("payment_method_types[0]")).toBe("card");
    expect(body.get("usage")).toBe("off_session");
    expect(body.get("metadata[purpose]")).toBe("vault_card");
    expect(body.get("metadata[user_id]")).toBe(META.userId);
    expect(body.get("metadata[setup_began_at]")).toBe("2026-12-06T12:00:00.000Z");
  });

  it("charges off-session at a trades job's end (automatic capture)", async () => {
    const f = fakeFetch(() =>
      ok({ id: "pi_123456789", status: "succeeded", latest_charge: "ch_12345678" }),
    );
    await f.stripe.createPaymentIntent({
      amountCents: 100,
      customerId: "cus_12345678",
      paymentMethodId: "pm_12345678",
      capture: "automatic",
      offSession: true,
      metadata: { ...META, purpose: "order_charge" },
      transferGroup: META.refId,
      idempotencyKey: "wallet:charge:abc12345",
    });
    const body = new URLSearchParams(f.seen[0]?.body);
    expect(body.get("off_session")).toBe("true");
    expect(body.get("capture_method")).toBe("automatic");
  });

  it("maps Stripe's answers to failures, never carrying Stripe's message", async () => {
    const declined = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              type: "card_error",
              code: "card_declined",
              message: "Your card 4242 was declined",
            },
          }),
          { status: 402 },
        ),
    );
    const error = await declined.stripe
      .capturePaymentIntent({ id: "pi_12345678", amountCents: 1, idempotencyKey: "k-12345678" })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StripeError);
    expect(error).toMatchObject({ failure: "card_declined", stripeCode: "card_declined" });
    expect((error as Error).message).not.toMatch(/4242/);

    const auth = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ error: { type: "card_error", code: "authentication_required" } }),
          { status: 402 },
        ),
    );
    await expect(
      auth.stripe.cancelPaymentIntent("pi_12345678", "k-12345678"),
    ).rejects.toMatchObject({ failure: "authentication_required" });

    const missing = fakeFetch(
      () =>
        new Response(
          JSON.stringify({ error: { type: "invalid_request_error", code: "resource_missing" } }),
          { status: 404 },
        ),
    );
    await expect(missing.stripe.getPaymentMethod("pm_12345678")).rejects.toMatchObject({
      failure: "invalid",
    });

    for (const status of [429, 500, 503, 301]) {
      const down = fakeFetch(() => new Response("x", { status }));
      await expect(
        down.stripe.cancelPaymentIntent("pi_12345678", "k-12345678"),
      ).rejects.toMatchObject({ failure: "unavailable" });
    }
    const thrown = fakeFetch(() => Promise.reject(new Error("socket")));
    await expect(
      thrown.stripe.cancelPaymentIntent("pi_12345678", "k-12345678"),
    ).rejects.toMatchObject({ failure: "unavailable" });

    const malformed = fakeFetch(() => ok({ id: "not an id" }));
    await expect(
      malformed.stripe.createCustomer({ userId: META.userId, idempotencyKey: "k-12345678" }),
    ).rejects.toMatchObject({ failure: "unavailable" });
  });

  it("reads a link PaymentIntent with its latest charge: when the bank authorised and how much was refunded (a refunded payment stays `succeeded` at Stripe)", async () => {
    const pi = "pi_123456789";
    const intent = (latestCharge: unknown) => ({
      id: pi,
      status: "succeeded",
      amount: 2300,
      amount_capturable: 0,
      amount_received: 2300,
      currency: "cad",
      capture_method: "automatic",
      // Made up at run time in the shape Stripe uses (a literal would look like a secret).
      client_secret: `${pi}_secret_fake`,
      metadata: { purpose: "order_link", hold_id: META.holdId },
      latest_charge: latestCharge,
    });
    const refunded = fakeFetch(() => ok(intent({ created: 1765000000, amount_refunded: 2300 })));
    expect(await refunded.stripe.readLinkIntent("pi_123456789")).toMatchObject({
      status: "succeeded",
      amountReceivedCents: 2300,
      amountRefundedCents: 2300,
      authorisedAt: 1765000000 * 1000,
      holdId: META.holdId,
    });
    expect(refunded.seen[0]?.url).toBe(
      "https://api.stripe.com/v1/payment_intents/pi_123456789?expand[]=latest_charge",
    );
    const unpaid = fakeFetch(() => ok(intent(null)));
    expect(await unpaid.stripe.readLinkIntent("pi_123456789")).toMatchObject({
      amountRefundedCents: 0,
      authorisedAt: undefined,
    });
    // A charge without its refunded amount is not a charge Stripe sends: refused, never read as 0.
    const partial = fakeFetch(() => ok(intent({ created: 1765000000 })));
    await expect(partial.stripe.readLinkIntent("pi_123456789")).rejects.toMatchObject({
      failure: "unavailable",
    });
  });

  it("a 409 for an idempotency key in use by another request keeps Stripe's code (the outcome is unknown); a key reused with other parameters (400) is invalid", async () => {
    const inUse = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            error: { type: "idempotency_error", code: "idempotency_key_in_use", message: "x" },
          }),
          { status: 409 },
        ),
    );
    await expect(
      inUse.stripe.cancelPaymentIntent("pi_12345678", "k-12345678"),
    ).rejects.toMatchObject({ failure: "unavailable", stripeCode: "idempotency_key_in_use" });
    const reused = fakeFetch(
      () =>
        new Response(JSON.stringify({ error: { type: "idempotency_error", message: "x" } }), {
          status: 400,
        }),
    );
    await expect(
      reused.stripe.cancelPaymentIntent("pi_12345678", "k-12345678"),
    ).rejects.toMatchObject({ failure: "invalid" });
  });

  it("cancelling a PaymentIntent Stripe already cancelled (a lapsed authorisation) is Stripe's 400 `payment_intent_unexpected_state`: invalid, with that code and none of Stripe's message", async () => {
    // Stripe's answer (docs.stripe.com/error-codes, `payment_intent_unexpected_state`: "The
    // PaymentIntent's state was incompatible with the operation you were trying to perform").
    const cancelled = fakeFetch(
      () =>
        new Response(
          JSON.stringify({
            error: {
              type: "invalid_request_error",
              code: "payment_intent_unexpected_state",
              message:
                "You cannot cancel this PaymentIntent because it has a status of canceled. Only a PaymentIntent with one of the following statuses may be canceled: requires_payment_method, requires_capture, requires_confirmation, requires_action, processing.",
            },
          }),
          { status: 400 },
        ),
    );
    const error = await cancelled.stripe
      .cancelPaymentIntent("pi_12345678", "wallet:release:k-12345678")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StripeError);
    expect(error).toMatchObject({
      failure: "invalid",
      stripeCode: "payment_intent_unexpected_state",
    });
    expect((error as Error).message).not.toMatch(/canceled/);
    expect(cancelled.seen[0]).toMatchObject({
      method: "POST",
      url: "https://api.stripe.com/v1/payment_intents/pi_12345678/cancel",
    });
  });

  it("refuses an id that would change the path", async () => {
    const f = fakeFetch(() => ok({}));
    await expect(
      f.stripe.cancelPaymentIntent("pi_123/../../v1/x", "k-12345678"),
    ).rejects.toMatchObject({ failure: "invalid" });
    expect(f.seen).toHaveLength(0);
  });

  it("creates a Checkout Session in CAD with the order's metadata and our expiry", async () => {
    const f = fakeFetch(() =>
      ok({
        id: "cs_test_12345678",
        url: "https://checkout.stripe.com/c/pay/cs_test_12345678",
        expires_at: 1_800_000_000,
      }),
    );
    const out = await f.stripe.createCheckoutSession({
      amountCents: 2599,
      metadata: { ...META, purpose: "order_link" },
      expiresAt: 1_800_000_000,
      successUrl: "https://heydovo.com/paid",
      cancelUrl: "https://heydovo.com/cancelled",
      transferGroup: META.refId,
      idempotencyKey: "wallet:link:abc12345",
    });
    expect(out.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
    const body = new URLSearchParams(f.seen[0]?.body);
    expect(body.get("mode")).toBe("payment");
    expect(body.get("line_items[0][price_data][currency]")).toBe("cad");
    expect(body.get("line_items[0][price_data][unit_amount]")).toBe("2599");
    expect(body.get("payment_intent_data[transfer_group]")).toBe(META.refId);
    expect(body.get("payment_intent_data[metadata][hold_id]")).toBe(META.holdId);
    expect(body.get("expires_at")).toBe("1800000000");
  });

  it("refuses a Checkout URL that is not Stripe's", async () => {
    const f = fakeFetch(() =>
      ok({ id: "cs_test_12345678", url: "https://evil.example/pay", expires_at: 1_800_000_000 }),
    );
    await expect(
      f.stripe.createCheckoutSession({
        amountCents: 1,
        metadata: { ...META, purpose: "order_link" },
        expiresAt: 1_800_000_000,
        successUrl: "https://heydovo.com/paid",
        cancelUrl: "https://heydovo.com/cancelled",
        transferGroup: META.refId,
        idempotencyKey: "wallet:link:abc12345",
      }),
    ).rejects.toMatchObject({ failure: "unavailable" });
  });

  it("reads a PaymentIntent's state, finds a payout's transfer, closes a session, stages evidence unsubmitted", async () => {
    const f = fakeFetch((s) => {
      if (s.url.includes("/v1/payment_intents/"))
        return ok({
          id: "pi_12345678",
          status: "canceled",
          amount_received: 0,
          cancellation_reason: "automatic",
        });
      if (s.url.includes("/v1/transfers?"))
        return ok({ data: [{ id: "tr_12345678", amount: 3800 }] });
      return ok({ id: "x" });
    });
    expect(await f.stripe.getPaymentIntent("pi_12345678")).toEqual({
      status: "canceled",
      amountReceivedCents: 0,
      cancellationReason: "automatic",
    });
    expect(f.seen[0]?.method).toBe("GET");
    expect(await f.stripe.transferInGroup("payout:0193a000-0000-7000-8000-0000000000aa")).toEqual({
      id: "tr_12345678",
      amountCents: 3800,
    });
    expect(f.seen[1]?.url).toBe(
      "https://api.stripe.com/v1/transfers?transfer_group=payout%3A0193a000-0000-7000-8000-0000000000aa&limit=1",
    );
    await f.stripe.expireCheckoutSession("cs_test_12345678");
    expect(f.seen[2]).toMatchObject({
      method: "POST",
      url: "https://api.stripe.com/v1/checkout/sessions/cs_test_12345678/expire",
    });
    await f.stripe.stageDisputeEvidence({
      disputeId: "dp_12345678",
      evidence: { uncategorized_text: "pack" },
      idempotencyKey: "k-12345678",
    });
    expect(new URLSearchParams(f.seen[3]?.body).get("submit")).toBe("false");
  });
});
