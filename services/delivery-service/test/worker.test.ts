import { exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { Config } from "../src/config";
import { checkEnv } from "../src/lib/env";
import { INBOX_BINDINGS, routes } from "../src/publisher";

const BASE = { SERVICE_NAME: "delivery-service", ENVIRONMENT: "local", LOG_LEVEL: "info" };

describe("the Worker", () => {
  it("answers /health, and nothing else but the webhook path", async () => {
    const health = await exports.default.fetch("https://delivery.test/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", service: "delivery-service" });
    expect((await exports.default.fetch("https://delivery.test/other")).status).toBe(404);
    expect(
      (await exports.default.fetch("https://delivery.test/health", { method: "POST" })).status,
    ).toBe(405);
    expect((await exports.default.fetch("https://delivery.test/webhooks/uber-direct")).status).toBe(
      405,
    );
  });

  it("on its public host (delivery-staging.heydovo.com, D-151) answers only the webhook and /health", async () => {
    const at = (path: string, init?: RequestInit) =>
      exports.default.fetch(`https://delivery-staging.heydovo.com${path}`, init);
    expect((await at("/health")).status).toBe(200);
    for (const path of [
      "/",
      "/quote",
      "/book",
      "/cancel",
      "/get",
      "/webhooks",
      "/webhooks/stripe",
    ]) {
      expect((await at(path, { method: "POST", body: "{}" })).status, path).toBe(404);
    }
    expect((await at("/webhooks/uber-direct", { method: "POST", body: "{}" })).status).toBe(401);
  });

  it("refuses every Uber Direct webhook without the signing key", async () => {
    const response = await exports.default.fetch("https://delivery.test/webhooks/uber-direct", {
      method: "POST",
      body: JSON.stringify({ kind: "event.delivery_status", id: "evt_1" }),
    });
    expect(response.status).toBe(401);
  });

  it("no outbound call leaves the machine in tests", async () => {
    const response = await fetch("https://api.uber.com/v1/customers/x/delivery_quotes");
    expect(response.status).toBe(599);
  });
});

describe("Config (docs/ENV.md)", () => {
  it("serves without the Uber Direct secrets and with well-formed ones", () => {
    expect(checkEnv(Config, BASE).UBER_DIRECT_CUSTOMER_ID).toBeUndefined();
    const set = {
      ...BASE,
      UBER_DIRECT_CLIENT_ID: "fake-client-id",
      UBER_DIRECT_CLIENT_SECRET: "fake-secret-not-real",
      UBER_DIRECT_CUSTOMER_ID: "6a8e5c1e-3f0a-4d2b-9c9e-1b2c3d4e5f60",
    };
    expect(checkEnv(Config, set).UBER_DIRECT_CLIENT_ID).toBe("fake-client-id");
  });

  it("refuses a malformed one, naming the variable and never its value", () => {
    expect(() => checkEnv(Config, { ...BASE, UBER_DIRECT_CUSTOMER_ID: "not-a-uuid" })).toThrow(
      "Environment is not valid: UBER_DIRECT_CUSTOMER_ID: invalid",
    );
  });
});

describe("the publisher's routes (from the contracts)", () => {
  const queue = (name: string) => ({ name, send: () => Promise.resolve() });
  const all = Object.fromEntries(Object.values(INBOX_BINDINGS).map((b) => [b, queue(b)]));

  it("sends each event to every consumer's inbox, and keeps it when one is missing", () => {
    const bound = routes(all);
    const names = (type: string) =>
      (bound[type] as unknown as { name: string }[]).map((q) => q.name);
    expect(names("delivery.assigned")).toEqual(["TO_ORDER_BOOKING", "TO_AGENT_ORCHESTRATOR"]);
    expect(names("privacy.erasure_completed")).toEqual(["TO_USER_SERVICE"]);
    expect(Object.keys(bound).sort()).toEqual([
      "delivery.assigned",
      "delivery.cancelled",
      "delivery.created",
      "delivery.delivered",
      "delivery.failed",
      "delivery.picked_up",
      "delivery.quoted",
      "privacy.erasure_completed",
    ]);
    expect(routes({})["delivery.created"]).toEqual([]);
  });
});
