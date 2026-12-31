import { describe, expect, it } from "vitest";

import { StripeError } from "../src/stripe";
import {
  formEncode,
  STRIPE_API_VERSION,
  STRIPE_V2_API_VERSION,
  stripeOverFetch,
} from "../src/stripe-fetch";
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

  describe("a store's payout account and its onboarding link (D-248)", () => {
    const link = {
      accountId: "acct_12345678",
      refreshUrl: "https://vendors.heydovo.com/settings/payouts?refresh=1",
      returnUrl: "https://vendors.heydovo.com/settings/payouts?done=1",
    };
    const answering = (url: string) =>
      fakeFetch(() => ok({ url, expires_at: "2026-12-24T12:05:00.000Z" }));

    it.each([
      "https://connect.stripe.com/setup/e/acct_12345678/x",
      "https://accounts.stripe.com/r/acct_12345678#x",
    ])("takes a link on Stripe's own host: %s", async (url) => {
      const f = answering(url);
      expect(await f.stripe.createAccountLink(link)).toEqual({
        url,
        expiresAt: Date.parse("2026-12-24T12:05:00.000Z"),
      });
      expect(f.seen[0]).toMatchObject({
        method: "POST",
        url: "https://api.stripe.com/v2/core/account_links",
      });
    });

    it.each([
      "http://connect.stripe.com/setup/e/x",
      "https://connect.stripe.com.evil.example/setup",
      "https://connect.stripe.com@evil.example/setup",
      "https://connect.stripe.com:8443/setup",
      "https://user@connect.stripe.com/setup",
      "https://evil.example/https://connect.stripe.com/setup",
      "https://xconnect.stripe.com/setup",
      "https://accounts-stripe.com/setup",
      "https://dashboard.stripe.com/setup",
      "https://stripe.com/setup",
      "javascript:location='https://connect.stripe.com/'",
      " https://connect.stripe.com/setup",
    ])("refuses any other: %s", async (url) => {
      await expect(answering(url).stripe.createAccountLink(link)).rejects.toMatchObject({
        failure: "unavailable",
      });
    });

    it.each([
      // Stripe's own codes for the two calls (its v2 reference, 2026-12-24).
      [400, "email_invalid", "invalid"],
      [400, "configs_must_match_to_use_account_links", "invalid"],
      // The account's key repeated with another email.
      [409, "idempotency_error", "unavailable"],
    ])(
      "a refusal (%i %s) keeps Stripe's code, never its message",
      async (status, code, failure) => {
        const message = "owner@example.com: see https://connect.stripe.com/x for acct_12345678";
        const f = fakeFetch(
          () => new Response(JSON.stringify({ error: { code, message } }), { status }),
        );
        const refused = await f.stripe.createAccountLink(link).catch((error: unknown) => error);
        expect(refused).toBeInstanceOf(StripeError);
        expect(refused).toMatchObject({ failure, stripeCode: code });
        expect(JSON.stringify([refused, String(refused)])).not.toMatch(/@|https?:|acct_/);
      },
    );

    it("each waits only as long as it is given: no answer by then is `unavailable`", async () => {
      // As the network does: no answer, until the call's own signal ends it.
      const stripe = stripeOverFetch({
        secretKey: FAKE_STRIPE_SECRET_KEY,
        fetch: (_input, init) =>
          new Promise((_resolve, reject) => {
            init?.signal?.addEventListener("abort", () => {
              reject(new Error("aborted"));
            });
          }),
      });
      const started = Date.now();
      await expect(stripe.createAccountLink({ ...link, timeoutMs: 100 })).rejects.toMatchObject({
        failure: "unavailable",
      });
      await expect(
        stripe.createRecipientAccount({
          vendorId: META.refId,
          contactEmail: "owner@example.com",
          idempotencyKey: "wallet:connect:abc12345",
          timeoutMs: 100,
        }),
      ).rejects.toMatchObject({ failure: "unavailable" });
      await expect(
        stripe.getRecipientAccount({ accountId: link.accountId, timeoutMs: 100 }),
      ).rejects.toMatchObject({ failure: "unavailable" });
      expect(Date.now() - started).toBeGreaterThanOrEqual(300);
      expect(Date.now() - started).toBeLessThan(2_000);
    });
  });

  describe("what Stripe says of a store's payout account (D-256)", () => {
    const read = { accountId: "acct_12345678" };
    /** Stripe's answer in its reference's shape, with more than is read. */
    const account = (over: Record<string, unknown> = {}) => ({
      id: "acct_12345678",
      object: "v2.core.account",
      applied_configurations: ["recipient"],
      contact_email: "owner@example.com",
      configuration: {
        customer: null,
        merchant: null,
        recipient: {
          applied: true,
          capabilities: {
            stripe_balance: {
              payouts: {
                requested: true,
                status: "restricted",
                status_details: [
                  { code: "requirements_past_due", resolution: "provide_info" },
                  { code: "restricted_other", resolution: "contact_stripe" },
                ],
              },
              stripe_transfers: { requested: true, status: "active", status_details: [] },
            },
          },
        },
      },
      requirements: {
        collector: "stripe",
        entries: [
          {
            awaiting_action_from: "user",
            description: "identity.individual.id_numbers",
            errors: [],
            minimum_deadline: { status: "currently_due" },
            requested_reasons: [{ code: "routine_onboarding" }],
          },
        ],
        summary: {
          minimum_deadline: { status: "currently_due", time: "2027-01-31T00:00:00.000Z" },
        },
      },
      ...over,
    });
    const answering = (body: unknown) => fakeFetch(() => ok(body)).stripe.getRecipientAccount(read);
    const recipient = (stripe_balance: unknown) => ({
      configuration: { recipient: { applied: true, capabilities: { stripe_balance } } },
    });

    it("asks for the two parts Stripe leaves null otherwise, and keeps only the words it needs", async () => {
      const f = fakeFetch(() => ok(account()));
      expect(await f.stripe.getRecipientAccount(read)).toEqual({
        closed: false,
        transfers: { status: "active", codes: [] },
        payouts: { status: "restricted", codes: ["requirements_past_due", "restricted_other"] },
        requirements: [{ awaiting: "user", deadline: "currently_due" }],
        soonest: { status: "currently_due", at: Date.parse("2027-01-31T00:00:00.000Z") },
      });
      expect(f.seen).toHaveLength(1);
      const url = new URL(f.seen[0]?.url ?? "");
      expect(url.origin + url.pathname).toBe(
        "https://api.stripe.com/v2/core/accounts/acct_12345678",
      );
      expect([...url.searchParams]).toEqual([
        ["include[0]", "configuration.recipient"],
        ["include[1]", "requirements"],
      ]);
      expect(f.seen[0]).toMatchObject({ method: "GET", body: "", signal: true });
      expect(f.seen[0]?.headers.get("stripe-version")).toBe(STRIPE_V2_API_VERSION);
      expect(f.seen[0]?.headers.get("idempotency-key")).toBeNull();
    });

    it.each<[string, Record<string, unknown>]>([
      ["null, as when not asked for", { configuration: null, requirements: null }],
      ["absent", { configuration: undefined, requirements: undefined }],
      ["null inside", { configuration: { recipient: null }, requirements: null }],
      [
        "null further inside",
        { ...recipient({ payouts: null, stripe_transfers: null }), requirements: {} },
      ],
    ])("what Stripe leaves out is unknown, never an empty list: %s", async (_name, over) => {
      expect(await answering(account(over))).toEqual({
        closed: false,
        transfers: undefined,
        payouts: undefined,
        requirements: undefined,
        soonest: undefined,
      });
    });

    it.each([[[]], [null]])(
      "requirements that came with nothing in them (%j) are an empty list",
      async (entries) => {
        const requirements = { collector: "stripe", entries, summary: null };
        expect(await answering(account({ requirements }))).toMatchObject({
          requirements: [],
          soonest: undefined,
        });
      },
    );

    it("a word that is missing or new is passed on as it is, never dropped", async () => {
      expect(
        await answering(
          account({
            ...recipient({
              payouts: { requested: true },
              stripe_transfers: { status: "new", status_details: [{ code: "newer" }, {}] },
            }),
            requirements: { entries: [{ awaiting_action_from: "bank" }, {}] },
          }),
        ),
      ).toEqual({
        closed: false,
        transfers: { status: "new", codes: ["newer", "unknown"] },
        // Reported without a status: not the same as not reported.
        payouts: { status: "unknown", codes: [] },
        requirements: [
          { awaiting: "bank", deadline: "unknown" },
          { awaiting: "unknown", deadline: "unknown" },
        ],
        soonest: undefined,
      });
    });

    it.each([
      [{ closed: true }, true],
      [{ rejection: { platform_rejection: { reason: "other" } } }, true],
      [{ closed: false, rejection: null }, false],
      [{ rejection: { platform_rejection: null } }, false],
      [{ closed: null }, false],
    ])("closed, or rejected by the platform (newer versions say so): %j", async (over, closed) => {
      expect(await answering(account(over))).toMatchObject({ closed });
    });

    it("a time that is not one is left out; an offset is read", async () => {
      const at = (time: unknown) =>
        answering(
          account({
            requirements: { entries: [], summary: { minimum_deadline: { status: "x", time } } },
          }),
        );
      for (const time of ["soon", "2027-01-31", "", null, undefined]) {
        expect((await at(time)).soonest, String(time)).toEqual({ status: "x", at: undefined });
      }
      expect((await at("2027-01-30T19:00:00-05:00")).soonest?.at).toBe(
        Date.parse("2027-01-31T00:00:00.000Z"),
      );
    });

    it.each([
      ["another account's", account({ id: "acct_87654321" })],
      ["no account", {}],
      ["a list of another shape", account({ requirements: { entries: "none" } })],
      ["a status that is not a word", account(recipient({ stripe_transfers: { status: 1 } }))],
    ])("an answer that is not this account's shape is `unavailable`: %s", async (_name, body) => {
      await expect(answering(body)).rejects.toMatchObject({ failure: "unavailable" });
    });

    it("an id that is not one never reaches Stripe", async () => {
      const f = fakeFetch(() => ok(account()));
      for (const accountId of ["", "acct_1/../../v1/charges", "acct_12345678?include=identity"]) {
        await expect(f.stripe.getRecipientAccount({ accountId })).rejects.toMatchObject({
          failure: "invalid",
        });
      }
      expect(f.seen).toEqual([]);
    });

    it.each([
      [404, "not_found", "invalid"],
      [429, "account_rate_limit_exceeded", "unavailable"],
      [500, "api_error", "unavailable"],
    ])("a refusal (%i) is asked once and keeps no message", async (status, code, failure) => {
      const message = "No such account acct_12345678 for owner@example.com";
      const f = fakeFetch(
        () => new Response(JSON.stringify({ error: { code, message } }), { status }),
      );
      const refused = await f.stripe.getRecipientAccount(read).catch((error: unknown) => error);
      expect(refused).toBeInstanceOf(StripeError);
      expect(refused).toMatchObject({ failure });
      expect(JSON.stringify([refused, String(refused)])).not.toMatch(/@|acct_/);
      expect(f.seen).toHaveLength(1);
    });
  });

  describe("a payment's refunds, asked before one is sent (D-243)", () => {
    const refund = (n: number, over: Record<string, unknown> = {}) => ({
      id: `re_${String(n).padStart(8, "0")}`,
      amount: 500,
      status: "succeeded",
      metadata: { refund_id: `r-${String(n)}` },
      ...over,
    });
    const pageOf = (s: Seen) => Object.fromEntries(new URL(s.url).searchParams);

    it("reads every page, newest first: whose each is, how much and whether it stands", async () => {
      const f = fakeFetch((s) =>
        pageOf(s)["starting_after"] === undefined
          ? ok({ has_more: true, data: [refund(3), refund(2, { status: "failed" })] })
          : ok({
              has_more: false,
              // One made in the dashboard has no id of ours; Stripe may leave the status out; one
              // on a payment that is not a card's is a `pyr_`.
              data: [
                refund(1, { metadata: {}, status: null }),
                refund(0, { id: "pyr_00000000", metadata: null, amount: 1 }),
              ],
            }),
      );
      expect(await f.stripe.refundsOn("pi_12345678")).toEqual([
        { id: "re_00000003", refundId: "r-3", amountCents: 500, status: "succeeded" },
        { id: "re_00000002", refundId: "r-2", amountCents: 500, status: "failed" },
        { id: "re_00000001", refundId: undefined, amountCents: 500, status: undefined },
        { id: "pyr_00000000", refundId: undefined, amountCents: 1, status: "succeeded" },
      ]);
      expect(f.seen.map((s) => [s.method, new URL(s.url).pathname, pageOf(s)])).toEqual([
        ["GET", "/v1/refunds", { payment_intent: "pi_12345678", limit: "100" }],
        [
          "GET",
          "/v1/refunds",
          { payment_intent: "pi_12345678", limit: "100", starting_after: "re_00000002" },
        ],
      ]);
    });

    it("a page that fails, or a list that never ends, is no answer: never a part of the list", async () => {
      const second = fakeFetch((s) =>
        pageOf(s)["starting_after"] === undefined
          ? ok({ has_more: true, data: [refund(1)] })
          : new Response("{}", { status: 500 }),
      );
      await expect(second.stripe.refundsOn("pi_12345678")).rejects.toMatchObject({
        failure: "unavailable",
      });
      const endless = fakeFetch(() => ok({ has_more: true, data: [refund(1)] }));
      await expect(endless.stripe.refundsOn("pi_12345678")).rejects.toMatchObject({
        failure: "unavailable",
      });
      expect(endless.seen).toHaveLength(10);
      const empty = fakeFetch(() => ok({ has_more: true, data: [] }));
      await expect(empty.stripe.refundsOn("pi_12345678")).rejects.toMatchObject({
        failure: "unavailable",
      });
      expect(empty.seen).toHaveLength(1);
      // Without `has_more` there is no telling whether that was all.
      const cut = fakeFetch(() => ok({ data: [] }));
      await expect(cut.stripe.refundsOn("pi_12345678")).rejects.toMatchObject({
        failure: "unavailable",
      });
      await expect(cut.stripe.refundsOn("pi_1/../x")).rejects.toMatchObject({ failure: "invalid" });
    });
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
