import { ProviderUnavailableError } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { ProviderRefusal } from "../src/provider";
import type { CreateRequest } from "../src/provider";
import { UBER_API, UBER_TOKEN_URL, uberDirectAdapter, uberStatus } from "../src/uber-direct";
import type { UberDirectOptions } from "../src/uber-direct";
import { COURIER_DETAILS, DROPOFF, PICKUP, START } from "./helpers";

/**
 * The Uber Direct adapter against the request and answer shapes of Uber's Direct API (Get
 * Delivery Quote, Create Delivery, Cancel Delivery, Get Delivery; OAuth client credentials,
 * scope eats.deliveries), fake fetch: only what the real run against Uber's test app
 * (test/integration/uber-direct.test.ts) cannot reach safely: answers Uber gives only on a bad day
 * (5xx, timeouts, redirects, oversized or malformed bodies, rate limits, the breaker), a token's
 * expiry, refusals after pickup, and what is NOT sent. What Uber really accepts and answers is
 * checked there (D-126). Each request is rebuilt as workerd builds it, so an option it refuses fails.
 */

const CUSTOMER = "6a8e5c1e-3f0a-4d2b-9c9e-1b2c3d4e5f60";
const SECRET = "fake-client-secret-not-real";

const QUOTE_ANSWER = {
  kind: "delivery_quote",
  id: "dqt_fakeQuote123",
  created: "2026-12-03T12:00:00Z",
  expires: "2026-12-03T12:15:00Z",
  fee: 799,
  currency: "cad",
  currency_type: "CAD",
  dropoff_eta: "2026-12-03T12:45:00Z",
  duration: 45,
  pickup_duration: 10,
};

const DELIVERY_ANSWER = {
  kind: "delivery",
  id: "del_fakeDelivery123",
  quote_id: "dqt_fakeQuote123",
  status: "pending",
  fee: 812,
  currency: "cad",
  dropoff_eta: "2026-12-03T12:50:00Z",
  tracking_url: "https://direct-order.uber.com/orders/fake-tracking",
  courier: null,
};

type Respond = (request: Request) => Response | Promise<Response>;

function setup(
  respond: Respond,
  tokenAnswer: Respond = () =>
    Response.json({ access_token: "fake-access-token", expires_in: 3600 }),
  extra: Pick<UberDirectOptions, "testSpecifications" | "requireTestMode"> = {},
) {
  const requests: Request[] = [];
  const bodies: string[] = [];
  let clock = START;
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    bodies.push(await request.clone().text());
    if (request.url === UBER_TOKEN_URL) return tokenAnswer(request);
    return respond(request);
  }) as typeof fetch;
  const adapter = uberDirectAdapter({
    clientId: "fake-client-id",
    clientSecret: SECRET,
    customerId: CUSTOMER,
    fetch: fakeFetch,
    now: () => clock,
    ...extra,
  });
  return {
    adapter,
    requests,
    bodies,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const quoteRequest = {
  pickup: PICKUP,
  dropoff: DROPOFF,
  orderValueCents: 4_250,
  readyAt: new Date(START + 600_000),
};

const createRequest: CreateRequest = {
  ...quoteRequest,
  ...COURIER_DETAILS,
  providerQuoteId: "dqt_fakeQuote123",
  deliveryId: "0193a2b4-0000-7000-8000-000000000001",
  orderId: "0193a2b4-0000-7000-8000-0000000000aa",
};

const error = (status: number, code: string) =>
  Response.json({ kind: "error", code, message: "fake" }, { status });

describe("Uber Direct adapter", () => {
  it("reuses its token, and gets a new one once the old one expires (a minute early)", async () => {
    const t = setup(() => Response.json(QUOTE_ANSWER));
    await t.adapter.quote(quoteRequest);
    await t.adapter.quote(quoteRequest);
    expect(t.requests.filter((r) => r.url === UBER_TOKEN_URL)).toHaveLength(1);
    t.advance(3_600_000 - 60_000);
    await t.adapter.quote(quoteRequest);
    expect(t.requests.filter((r) => r.url === UBER_TOKEN_URL)).toHaveLength(2);
  });

  it("asks for a quote with nothing about the person: no name, phone or notes", async () => {
    const t = setup(() => Response.json(QUOTE_ANSWER));
    await t.adapter.quote(quoteRequest);
    expect(t.requests[1]?.redirect).toBe("manual");
    expect(t.bodies[1]).not.toMatch(/phone|name|notes|Leave at door/);
  });

  it("a quote in another currency, without an expiry, or malformed is never used", async () => {
    for (const answer of [
      { ...QUOTE_ANSWER, currency: "usd", currency_type: "USD" },
      { ...QUOTE_ANSWER, expires: undefined },
      { ...QUOTE_ANSWER, fee: -1 },
      { ...QUOTE_ANSWER, fee: 12.5 },
      { kind: "error" },
    ]) {
      const t = setup(() => Response.json(answer));
      await expect(t.adapter.quote(quoteRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
    }
  });

  it("no coverage is a refusal; a server error, a redirect or a timeout is unavailable", async () => {
    for (const code of [
      "address_undeliverable",
      "address_undeliverable_limited_couriers",
      "unknown_location",
    ]) {
      const t = setup(() => error(400, code));
      await expect(t.adapter.quote(quoteRequest)).rejects.toMatchObject({ kind: "no_coverage" });
    }
    for (const response of [error(500, "internal"), new Response(null, { status: 302 })]) {
      const t = setup(() => response);
      await expect(t.adapter.quote(quoteRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
    }
    const slow = setup(
      (request) =>
        new Promise((_resolve, reject) => {
          request.signal.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    );
    await expect(slow.adapter.quote(quoteRequest)).rejects.toBeInstanceOf(ProviderUnavailableError);
  }, 10_000);

  it("creates the delivery with the quote, our id as the idempotency key, and only what the courier needs", async () => {
    const t = setup(() => Response.json(DELIVERY_ANSWER));
    await t.adapter.create(createRequest);
    const body = JSON.parse(t.bodies[1] ?? "") as Record<string, unknown>;
    expect(body).toMatchObject({
      quote_id: "dqt_fakeQuote123",
      idempotency_key: createRequest.deliveryId,
      external_id: createRequest.orderId,
      pickup_name: "Corner Grocer",
      pickup_phone_number: "+12045550100",
      dropoff_name: "Ana",
      dropoff_phone_number: "+12045550142",
      dropoff_notes: "Leave at door",
      manifest_items: [{ name: "Groceries", quantity: 3, size: "small" }],
      manifest_total_value: 4_250,
    });
    expect(Object.keys(body).sort()).toEqual(
      [
        "dropoff_address",
        "dropoff_latitude",
        "dropoff_longitude",
        "dropoff_name",
        "dropoff_notes",
        "dropoff_phone_number",
        "external_id",
        "idempotency_key",
        "manifest_items",
        "manifest_total_value",
        "pickup_address",
        "pickup_latitude",
        "pickup_longitude",
        "pickup_name",
        "pickup_phone_number",
        "pickup_ready_dt",
        "quote_id",
      ].sort(),
    );
  });

  it("sends test_specifications only when the adapter is given them (tests; never src/index.ts)", async () => {
    const t = setup(() => Response.json(DELIVERY_ANSWER), undefined, {
      testSpecifications: { robo_courier_specification: { mode: "auto" } },
    });
    await t.adapter.create(createRequest);
    expect(JSON.parse(t.bodies[1] ?? "")).toMatchObject({
      test_specifications: { robo_courier_specification: { mode: "auto" } },
    });
  });

  it("a duplicate_delivery is the delivery Uber has only when it is this order's; else unknown", async () => {
    const duplicate = () =>
      Response.json(
        {
          code: "duplicate_delivery",
          kind: "error",
          metadata: { delivery_id: "del_fakeDelivery123" },
        },
        { status: 409 },
      );
    const ours = setup((request) =>
      request.method === "GET"
        ? Response.json({ ...DELIVERY_ANSWER, external_id: createRequest.orderId })
        : duplicate(),
    );
    expect((await ours.adapter.create(createRequest)).providerDeliveryId).toBe(
      "del_fakeDelivery123",
    );
    expect(ours.requests[2]?.url).toBe(
      `${UBER_API}/v1/customers/${CUSTOMER}/deliveries/del_fakeDelivery123`,
    );
    for (const read of [
      () => Response.json({ ...DELIVERY_ANSWER, external_id: "another-order" }),
      // Already over at Uber: never announced as booked; left to the reconcile pass.
      () =>
        Response.json({
          ...DELIVERY_ANSWER,
          external_id: createRequest.orderId,
          status: "canceled",
        }),
      () =>
        Response.json({
          ...DELIVERY_ANSWER,
          external_id: createRequest.orderId,
          status: "delivered",
        }),
      () => error(404, "delivery_not_found"),
    ]) {
      const t = setup((request) => (request.method === "GET" ? read() : duplicate()));
      await expect(t.adapter.create(createRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
    }
  });

  it("an expired quote at creation is QUOTE_EXPIRED; the tracking link comes back as sent (book filters it, D-153)", async () => {
    const expired = setup(() => error(400, "expired_quote"));
    await expect(expired.adapter.create(createRequest)).rejects.toMatchObject({
      kind: "quote_expired",
    });
    const plain = setup(() =>
      Response.json({ ...DELIVERY_ANSWER, tracking_url: "http://example.com/x" }),
    );
    const delivery = await plain.adapter.create(createRequest);
    expect(delivery.trackingUrl).toBe("http://example.com/x");
  });

  it("after pickup Uber refuses a cancel and so do we; an id that is not Uber's is never sent", async () => {
    const late = setup(() => error(400, "noncancelable_delivery"));
    await expect(late.adapter.cancel("del_fakeDelivery123")).rejects.toMatchObject({
      kind: "not_cancellable",
    });
    const odd = setup(() => Response.json({}));
    await expect(odd.adapter.cancel("../evil")).rejects.toThrow();
    await expect(odd.adapter.get("../evil")).rejects.toThrow();
    expect(odd.requests).toHaveLength(0);
  });

  it("maps Uber's statuses to ours, and ignores the rest", () => {
    expect(
      ["pending", "pickup", "pickup_complete", "dropoff", "delivered", "canceled", "returned"].map(
        uberStatus,
      ),
    ).toEqual([
      "created",
      "assigned",
      "picked_up",
      "picked_up",
      "delivered",
      "cancelled",
      "failed",
    ]);
    expect(uberStatus("something_new")).toBeUndefined();
  });

  it("any other 4xx is a definite refusal (nothing was created); 408, 409, 5xx and network errors are unknown", async () => {
    for (const [status, code] of [
      [400, "invalid_params"],
      [400, ""],
      [404, "delivery_not_found"],
      [422, "unprocessable"],
    ] as const) {
      const t = setup(() => error(status, code));
      await expect(t.adapter.create(createRequest)).rejects.toMatchObject({ kind: "rejected" });
    }
    const garbled = setup(() => new Response("<html>", { status: 400 }));
    await expect(garbled.adapter.create(createRequest)).rejects.toMatchObject({
      kind: "rejected",
    });
    for (const status of [408, 409, 500, 503]) {
      const t = setup(() => error(status, "conflict"));
      await expect(t.adapter.create(createRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
    }
    const dropped = setup(() => Promise.reject(new TypeError("network")));
    await expect(dropped.adapter.create(createRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
  });

  /** Create Delivery's 400 as Uber's OpenAPI (Direct API 1.0.1) writes it: the field, then why. */
  const invalid = (metadata: unknown, status = 400, code = "invalid_params") =>
    Response.json(
      { code, message: "The parameters of your request were invalid.", kind: "error", metadata },
      { status },
    );
  const DROPOFF_PHONE = { dropoff_phone_number: "dropoff phone number is not valid." };
  const PICKUP_PHONE = { pickup_phone_number: "pickup phone number is not valid." };

  it("the customer's phone number, not taken by Uber, is a refusal of this request", async () => {
    for (const metadata of [
      DROPOFF_PHONE,
      { dropoff_phone_number: "Dropoff phone number is not valid" },
    ]) {
      const t = setup(() => invalid(metadata));
      const failure = await t.adapter.create(createRequest).catch((e: unknown) => e);
      expect(failure).toBeInstanceOf(ProviderRefusal);
      expect(failure).toMatchObject({ kind: "request_refused", fields: ["dropoff_phone"] });
      expect(String(failure)).not.toMatch(/not valid|\+1204/);
    }
  });

  it("the store's is not: it would end every order of that store at our cost, and its number can be put right", async () => {
    for (const [metadata, fields] of [
      [PICKUP_PHONE, ["pickup_phone"]],
      [{ ...PICKUP_PHONE, ...DROPOFF_PHONE }, ["pickup_phone", "dropoff_phone"]],
    ] as const) {
      const t = setup(() => invalid(metadata));
      const failure = await t.adapter.create(createRequest).catch((e: unknown) => e);
      expect(failure).toMatchObject({ kind: "rejected", fields });
    }
  });

  it("a complaint under any other name counts, whatever the name", async () => {
    for (const name of ["__proto__", "constructor", "toString"]) {
      const body = `{"code":"invalid_params","metadata":{"dropoff_phone_number":"dropoff phone number is not valid.","${name}":"address is not valid."}}`;
      const t = setup(() => new Response(body, { status: 400 }));
      const failure = await t.adapter.create(createRequest).catch((e: unknown) => e);
      expect(failure, name).toMatchObject({ kind: "rejected", fields: [] });
    }
  });

  it("every other documented no to a Create stays `rejected`: our fault, the account's, or not certain", async () => {
    for (const [status, code] of [
      // The time or the quote we sent.
      [400, "pickup_window_too_small"],
      [400, "dropoff_deadline_too_early"],
      [400, "dropoff_deadline_before_pickup_deadline"],
      [400, "dropoff_ready_after_pickup_deadline"],
      [400, "pickup_ready_too_early"],
      [400, "pickup_deadline_too_early"],
      [400, "pickup_ready_too_late"],
      [400, "mismatched_price_quote"],
      // The account: no billing, unpaid, blocked, unknown, limited, a refused token.
      [400, "missing_payment"],
      [400, "not_allowed"],
      [400, "customer_limited"],
      [401, "unauthorized"],
      [402, "customer_suspended"],
      [403, "customer_blocked"],
      [404, "customer_not_found"],
    ] as const) {
      const t = setup(() => invalid(DROPOFF_PHONE, status, code));
      const failure = await t.adapter.create(createRequest).catch((e: unknown) => e);
      expect(failure, code).toMatchObject({ kind: "rejected", fields: [] });
    }
  });

  it("a 400 that says a courier may be booked already is an unknown outcome for a Create, a no for a quote", async () => {
    for (const code of ["used_quote", "request_timeout"]) {
      const t = setup(() => error(400, code));
      const failure = await t.adapter.create(createRequest).catch((e: unknown) => e);
      expect(failure, code).toBeInstanceOf(Error);
      expect(failure, code).not.toBeInstanceOf(ProviderRefusal);
      // A quote books nothing.
      const q = setup(() => error(400, code));
      await expect(q.adapter.quote(quoteRequest)).rejects.toMatchObject({ kind: "rejected" });
    }
  });

  it("invalid_params is a refusal of this request only for a phone number alone, in Uber's documented words", async () => {
    for (const metadata of [
      undefined,
      null,
      {},
      "dropoff phone number is not valid.",
      ["dropoff phone number is not valid."],
      // Our own mistake: a field we did not send, or sent wrong.
      { dropoff_phone_number: "This field is required." },
      { address: "This field is required." },
      { ...DROPOFF_PHONE, address: "This field is required." },
      { dropoff_phone_number: "pickup phone number is not valid." },
      { dropoff_phone_number: { text: "dropoff phone number is not valid." } },
      { param_details: "dropoff phone number is not valid." },
      // Uber took these addresses at the quote; its geocoder failing now is an outage.
      { param_details: "unable to resolve provided address through geocoding" },
      { param_details: "cannot determine pickup address" },
      { param_details: "Pickup Address and provided Long/Lat distance too far" },
      { param_details: "No geocoding result found" },
      { param_details: "invalid pickup location" },
      { param_details: "delivery location changed" },
      { param_details: "Invalid restaurant gateway request" },
      { param_details: "The provided fields cannot be updated in the current job state." },
      { param_details: "The dropoff ready time needs to be at least 10 minutes from now." },
      { dropoff_phone_number: "dropoff phone number is not valid. Your account is on hold." },
      { something_new: "not valid" },
      { constructor: "dropoff phone number is not valid." },
    ]) {
      const t = setup(() => invalid(metadata));
      const failure = await t.adapter.create(createRequest).catch((e: unknown) => e);
      expect(failure, JSON.stringify(metadata)).toMatchObject({ kind: "rejected", fields: [] });
    }
  });

  it("a phone refusal under any status but 400 is not believed: as today for each", async () => {
    for (const status of [401, 402, 403, 404, 422]) {
      const t = setup(() => invalid(DROPOFF_PHONE, status));
      await expect(t.adapter.create(createRequest)).rejects.toMatchObject({ kind: "rejected" });
    }
    const limited = setup(() => invalid(DROPOFF_PHONE, 429));
    await expect(limited.adapter.create(createRequest)).rejects.toMatchObject({ kind: "not_sent" });
    for (const status of [408, 409, 500, 503]) {
      const t = setup(() => invalid(DROPOFF_PHONE, status));
      await expect(t.adapter.create(createRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
    }
  });

  it("a Create that never reached Uber (no token, a 429, the breaker open) is a refusal: not_sent", async () => {
    const noToken = [
      () => error(500, "internal"),
      () => error(401, "invalid_client"),
      () => Response.json({ access_token: "" }),
      () => Promise.reject(new TypeError("network")),
    ];
    for (const tokenAnswer of noToken) {
      const t = setup(() => Response.json(DELIVERY_ANSWER), tokenAnswer);
      await expect(t.adapter.create(createRequest)).rejects.toMatchObject({ kind: "not_sent" });
      expect(t.requests.filter((r) => r.url !== UBER_TOKEN_URL)).toHaveLength(0);
    }
    const limited = setup(() => error(429, "rate_limited"));
    await expect(limited.adapter.create(createRequest)).rejects.toMatchObject({
      kind: "not_sent",
    });
    const down = setup(() => error(500, "internal"));
    for (let i = 0; i < 5; i += 1) {
      await expect(down.adapter.create(createRequest)).rejects.not.toBeInstanceOf(ProviderRefusal);
    }
    const sent = down.requests.length;
    await expect(down.adapter.create(createRequest)).rejects.toMatchObject({ kind: "not_sent" });
    expect(down.requests).toHaveLength(sent);
  });

  it("a body over 64 KiB is refused by its bytes, without a content-length too", async () => {
    const big = "\u00e9".repeat(40_000); // 40,000 characters, 80,000 bytes
    const t = setup(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(
                new TextEncoder().encode(JSON.stringify({ ...QUOTE_ANSWER, big })),
              );
              controller.close();
            },
          }),
        ),
    );
    await expect(t.adapter.quote(quoteRequest)).rejects.toMatchObject({ message: "too large" });
  });

  it("a refused token is refused, and the token never appears in an error", async () => {
    const t = setup(() => error(401, "unauthorized"));
    const failure = await t.adapter.quote(quoteRequest).catch((e: unknown) => e);
    expect(failure).toMatchObject({ kind: "rejected" });
    expect(JSON.stringify(failure)).not.toContain("fake-access-token");
    expect(String(failure)).not.toContain(SECRET);
  });
});
