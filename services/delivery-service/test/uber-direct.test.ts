import { ProviderUnavailableError } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { ProviderRefusal } from "../src/provider";
import type { CreateRequest } from "../src/provider";
import { UBER_API, UBER_TOKEN_URL, uberDirectAdapter, uberStatus } from "../src/uber-direct";
import { COURIER_DETAILS, DROPOFF, PICKUP, START } from "./helpers";

/**
 * The Uber Direct adapter against the request and answer shapes of Uber's Direct API (Get
 * Delivery Quote, Create Delivery, Cancel Delivery; OAuth client credentials, scope
 * eats.deliveries). Fake fetch only: the live sandbox run waits for the owner's credentials
 * (docs/PENDING.md). Each request is rebuilt as workerd builds it, so an option it refuses fails.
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
  tracking_url: "https://www.ubereats.com/orders/fake-tracking",
  courier: null,
};

type Respond = (request: Request) => Response | Promise<Response>;

function setup(
  respond: Respond,
  tokenAnswer: Respond = () =>
    Response.json({ access_token: "fake-access-token", expires_in: 3600 }),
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
  it("gets a token once (client credentials, eats.deliveries) and reuses it until it expires", async () => {
    const t = setup(() => Response.json(QUOTE_ANSWER));
    await t.adapter.quote(quoteRequest);
    await t.adapter.quote(quoteRequest);
    const tokenCalls = t.requests.filter((r) => r.url === UBER_TOKEN_URL);
    expect(tokenCalls).toHaveLength(1);
    const form = new URLSearchParams(t.bodies[0]);
    expect(Object.fromEntries(form)).toEqual({
      client_id: "fake-client-id",
      client_secret: SECRET,
      grant_type: "client_credentials",
      scope: "eats.deliveries",
    });
    t.advance(3_600_000);
    await t.adapter.quote(quoteRequest);
    expect(t.requests.filter((r) => r.url === UBER_TOKEN_URL)).toHaveLength(2);
  });

  it("asks for a quote with both addresses, points, the ready time and the order value", async () => {
    const t = setup(() => Response.json(QUOTE_ANSWER));
    const quote = await t.adapter.quote(quoteRequest);
    expect(quote).toEqual({
      providerQuoteId: "dqt_fakeQuote123",
      feeCents: 799,
      etaAt: new Date("2026-12-03T12:45:00Z"),
      expiresAt: new Date("2026-12-03T12:15:00Z"),
    });
    const call = t.requests[1];
    expect(call?.url).toBe(`${UBER_API}/v1/customers/${CUSTOMER}/delivery_quotes`);
    expect(call?.method).toBe("POST");
    expect(call?.headers.get("authorization")).toBe("Bearer fake-access-token");
    expect(call?.redirect).toBe("manual");
    const body = JSON.parse(t.bodies[1] ?? "") as Record<string, unknown>;
    expect(JSON.parse(String(body["dropoff_address"]))).toEqual({
      street_address: ["200 Broadway", "Unit 4"],
      city: "Winnipeg",
      state: "MB",
      zip_code: "R3C 0R8",
      country: "CA",
    });
    expect(body).toMatchObject({
      pickup_latitude: 49.8951,
      pickup_longitude: -97.1384,
      dropoff_latitude: 49.889,
      dropoff_longitude: -97.142,
      pickup_ready_dt: "2026-12-03T12:10:00.000Z",
      manifest_total_value: 4_250,
    });
    // Nothing about the person at quote time: no name, phone or notes.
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
    const delivery = await t.adapter.create(createRequest);
    expect(delivery).toEqual({
      providerDeliveryId: "del_fakeDelivery123",
      status: "created",
      feeCents: 812,
      etaAt: new Date("2026-12-03T12:50:00Z"),
      trackingUrl: "https://www.ubereats.com/orders/fake-tracking",
    });
    expect(t.requests[1]?.url).toBe(`${UBER_API}/v1/customers/${CUSTOMER}/deliveries`);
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

  it("an expired quote at creation is QUOTE_EXPIRED; a link that is not https is dropped", async () => {
    const expired = setup(() => error(400, "expired_quote"));
    await expect(expired.adapter.create(createRequest)).rejects.toMatchObject({
      kind: "quote_expired",
    });
    const plain = setup(() =>
      Response.json({ ...DELIVERY_ANSWER, tracking_url: "http://example.com/x" }),
    );
    const delivery = await plain.adapter.create(createRequest);
    expect(delivery.trackingUrl).toBeUndefined();
  });

  it("cancels by the provider's id; after pickup Uber refuses and so do we", async () => {
    const t = setup(() => Response.json({ ...DELIVERY_ANSWER, status: "canceled" }));
    await t.adapter.cancel("del_fakeDelivery123");
    expect(t.requests[1]?.url).toBe(
      `${UBER_API}/v1/customers/${CUSTOMER}/deliveries/del_fakeDelivery123/cancel`,
    );
    const late = setup(() => error(400, "noncancelable_delivery"));
    await expect(late.adapter.cancel("del_fakeDelivery123")).rejects.toMatchObject({
      kind: "not_cancellable",
    });
    const odd = setup(() => Response.json({}));
    await expect(odd.adapter.cancel("../evil")).rejects.toThrow();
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
