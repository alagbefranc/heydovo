import { orderBookingEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import { uuidv7 } from "../src/lib/ids";

const fetchHealth = (path = "/health", init?: RequestInit) =>
  (exports as unknown as { default: Fetcher }).default.fetch(`https://internal${path}`, init);

function batch(queue: string, bodies: unknown[]) {
  const outcomes: string[] = [];
  return {
    outcomes,
    batch: {
      queue,
      messages: bodies.map((body, i) => ({
        id: uuidv7(),
        timestamp: new Date(),
        body,
        attempts: 1,
        ack: () => outcomes.push(`${String(i)} ack`),
        retry: () => outcomes.push(`${String(i)} retry`),
      })),
      ackAll: () => undefined,
      retryAll: () => outcomes.push("all retry"),
    } as never,
  };
}

describe("the Worker", () => {
  afterEach(() => vi.restoreAllMocks());

  it("answers its health check", async () => {
    const response = await fetchHealth();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      status: "ok",
      service: "analytics-service",
      environment: "local",
    });
  });

  it("has no other path and no other method", async () => {
    expect((await fetchHealth("/metrics")).status).toBe(404);
    expect((await fetchHealth("/health", { method: "POST" })).status).toBe(405);
  });

  it("refuses to serve without a pseudonym key, and hands its messages back", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const keyless = { ...env, PSEUDONYM_KEY_V1: undefined } as unknown as Env;
    const response = worker.fetch(new Request("https://internal/health"), keyless);
    expect(response.status).toBe(503);
    const { batch: messages, outcomes } = batch("heydovo-staging-analytics-service", [{}]);
    await worker.queue(messages, keyless);
    expect(outcomes).toEqual(["all retry"]);
    expect(log.mock.calls.join()).toContain("PSEUDONYM_KEY_V1");
  });

  it("acknowledges what it keeps nothing of, and hands back what it cannot take, one by one", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const secret = "a customer's own words";
    const { batch: messages, outcomes } = batch("heydovo-staging-analytics-service", [
      { type: "message.received", data: { textRedacted: secret } },
      { type: "order.completed", data: { orderId: secret } },
      { type: `not a type ${secret}` },
      { type: "stock.changed" },
    ]);
    await worker.queue(messages, env);
    expect(outcomes).toEqual(["0 ack", "1 retry", "2 retry", "3 ack"]);
    const lines = log.mock.calls.map((call) => JSON.parse(String(call[0])) as object);
    expect(lines).toEqual([
      expect.objectContaining({
        message: "event_refused",
        type: "order.completed",
        outcome: "invalid",
      }),
      expect.objectContaining({ message: "event_refused", type: "unknown", outcome: "invalid" }),
    ]);
    expect(JSON.stringify(lines)).not.toContain(secret);
  });

  it("hands an event back when the database cannot be reached, and says so without its content", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const orderId = uuidv7();
    const event = buildEnvelope(orderBookingEvents["order.completed"], {
      data: { orderId, ref: "D48217" },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `${orderId}:completed`,
    });
    const { batch: messages, outcomes } = batch("heydovo-staging-analytics-service", [event]);
    // Nothing listens at the local connection string of wrangler.jsonc in these tests.
    await worker.queue(messages, env);
    expect(outcomes).toEqual(["0 retry"]);
    const lines = log.mock.calls.map((call) => String(call[0]));
    expect(JSON.parse(lines.at(-1) ?? "")).toMatchObject({
      level: "error",
      message: "event_failed",
      type: "order.completed",
      attempt: 1,
    });
    expect(lines.join()).not.toContain(orderId);
  });
});
