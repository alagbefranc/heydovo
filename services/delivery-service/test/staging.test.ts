import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { providerWiring } from "../src/index";
import { checkEnv } from "../src/lib/env";
import { ProviderRefusal } from "../src/provider";
import type { CreateRequest } from "../src/provider";
import { pollsProvider, ROBO_COURIER, uberTestMode } from "../src/staging";
import { UBER_TOKEN_URL, uberDirectAdapter } from "../src/uber-direct";
import { COURIER_DETAILS, DROPOFF, PICKUP, START } from "./helpers";

/**
 * D-151 item 1: on staging every Create carries Uber's Robo Courier (auto mode) and every Uber
 * answer must be in test mode; production and local never send it and never poll.
 */

const QUOTE = {
  kind: "delivery_quote",
  id: "dqt_fakeQuote123",
  expires: "2026-12-03T12:15:00Z",
  fee: 799,
  currency: "cad",
  dropoff_eta: "2026-12-03T12:45:00Z",
};
const DELIVERY = {
  kind: "delivery",
  id: "del_fakeDelivery123",
  status: "pending",
  fee: 812,
  currency: "cad",
  live_mode: false,
};

const request: CreateRequest = {
  pickup: PICKUP,
  dropoff: DROPOFF,
  orderValueCents: 4_250,
  readyAt: new Date(START + 600_000),
  ...COURIER_DETAILS,
  providerQuoteId: "dqt_fakeQuote123",
  deliveryId: "0193a2b4-0000-7000-8000-000000000001",
  orderId: "0193a2b4-0000-7000-8000-0000000000aa",
};

function adapterFor(environment: "local" | "staging" | "prod", answer: unknown) {
  const sent: { url: string; body: string }[] = [];
  const adapter = uberDirectAdapter({
    clientId: "fake-client-id",
    clientSecret: "fake-client-secret-not-real",
    customerId: "6a8e5c1e-3f0a-4d2b-9c9e-1b2c3d4e5f60",
    now: () => START,
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      sent.push({ url: req.url, body: await req.clone().text() });
      if (req.url === UBER_TOKEN_URL) {
        return Response.json({ access_token: "fake-access-token", expires_in: 3600 });
      }
      if (req.url.endsWith("/cancel")) return Response.json({ ...DELIVERY, status: "canceled" });
      return Response.json(answer);
    },
    ...uberTestMode(environment),
  });
  const creates = () =>
    sent
      .filter((s) => s.url.endsWith("/deliveries"))
      .map((s) => JSON.parse(s.body) as Record<string, unknown>);
  return { adapter, sent, creates };
}

describe("the staging gate (D-151)", () => {
  it("staging: Uber's Robo Courier in auto mode on every Create", async () => {
    expect(ROBO_COURIER).toEqual({ robo_courier_specification: { mode: "auto" } });
    const t = adapterFor("staging", DELIVERY);
    await t.adapter.create(request);
    expect(t.creates()[0]?.["test_specifications"]).toEqual(ROBO_COURIER);
  });

  it("production and local never send it, and never poll", async () => {
    for (const environment of ["prod", "local"] as const) {
      expect(uberTestMode(environment)).toEqual({});
      expect(pollsProvider(environment)).toBe(false);
      const t = adapterFor(environment, { ...DELIVERY, live_mode: true });
      await t.adapter.create(request);
      expect(t.creates()[0]).not.toHaveProperty("test_specifications");
      expect(JSON.stringify(t.sent)).not.toContain("robo_courier");
    }
    expect(pollsProvider("staging")).toBe(true);
  });

  it("staging: a delivery answer not saying live_mode false is cancelled at once and never used", async () => {
    for (const live of [true, undefined, "false"]) {
      const t = adapterFor("staging", { ...DELIVERY, live_mode: live });
      const err = await t.adapter.create(request).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(Error);
      expect(err).not.toBeInstanceOf(ProviderRefusal);
      expect((err as Error).name).toBe("UberLiveMode");
      expect(t.sent.some((s) => s.url.endsWith("/del_fakeDelivery123/cancel"))).toBe(true);
      await expect(t.adapter.get("del_fakeDelivery123")).rejects.toMatchObject({
        name: "UberLiveMode",
      });
    }
  });

  it("staging: a quote carrying live_mode other than false is never used", async () => {
    const t = adapterFor("staging", { ...QUOTE, live_mode: true });
    await expect(t.adapter.quote(request)).rejects.toMatchObject({ name: "UberLiveMode" });
    const ok = adapterFor("staging", QUOTE);
    expect((await ok.adapter.quote(request)).providerQuoteId).toBe("dqt_fakeQuote123");
  });

  it("staging: when the cancel of a live courier fails, the error says so by its own name", async () => {
    const adapter = uberDirectAdapter({
      clientId: "fake-client-id",
      clientSecret: "fake-client-secret-not-real",
      customerId: "6a8e5c1e-3f0a-4d2b-9c9e-1b2c3d4e5f60",
      now: () => START,
      fetch: (input: RequestInfo | URL, init?: RequestInit) => {
        const req = new Request(input, init);
        if (req.url === UBER_TOKEN_URL) {
          return Promise.resolve(
            Response.json({ access_token: "fake-access-token", expires_in: 3600 }),
          );
        }
        if (req.url.endsWith("/cancel")) {
          return Promise.resolve(
            Response.json({ code: "noncancelable_delivery" }, { status: 400 }),
          );
        }
        return Promise.resolve(Response.json({ ...DELIVERY, live_mode: true }));
      },
      ...uberTestMode("staging"),
    });
    await expect(adapter.create(request)).rejects.toMatchObject({
      name: "UberLiveModeNotCancelled",
    });
  });
});

describe("the Worker's wiring (src/index.ts providerWiring, D-151)", () => {
  const configFor = (ENVIRONMENT: "local" | "staging" | "prod") =>
    checkEnv(Config, {
      SERVICE_NAME: "delivery-service",
      ENVIRONMENT,
      LOG_LEVEL: "info",
      UBER_DIRECT_CLIENT_ID: "fake-client-id",
      UBER_DIRECT_CLIENT_SECRET: "fake-client-secret-not-real",
      UBER_DIRECT_CUSTOMER_ID: "6a8e5c1e-3f0a-4d2b-9c9e-1b2c3d4e5f60",
    });
  const wired = (environment: "local" | "staging" | "prod") => {
    const bodies: string[] = [];
    const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      bodies.push(await req.clone().text());
      if (req.url === UBER_TOKEN_URL) {
        return Response.json({ access_token: "fake-access-token", expires_in: 3600 });
      }
      return Response.json(DELIVERY);
    };
    return { ...providerWiring(configFor(environment), fetchFn, undefined), bodies };
  };

  it("production and local: no Robo Courier on a Create, and no poll", async () => {
    for (const environment of ["prod", "local"] as const) {
      const w = wired(environment);
      expect(w.pollDeliveries).toBe(false);
      await w.providers.uber_direct?.create(request);
      expect(w.bodies).toHaveLength(2);
      expect(w.bodies.join("\n")).not.toContain("test_specifications");
    }
  });

  it("staging: the Robo Courier on a Create, and the poll", async () => {
    const w = wired("staging");
    expect(w.pollDeliveries).toBe(true);
    await w.providers.uber_direct?.create(request);
    expect(w.bodies.join("\n")).toContain('"robo_courier_specification":{"mode":"auto"}');
  });
});
