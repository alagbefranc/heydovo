import { orderBookingEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker from "../src/index";
import { uuidv7 } from "../src/lib/ids";

const fetchHealth = (path = "/health", init?: RequestInit) =>
  (exports as unknown as { default: Fetcher }).default.fetch(`https://internal${path}`, init);

/** What became of each message, in order: "0 ack", or "0 retry 30" with the seconds it waits. */
function batch(queue: string, bodies: unknown[], attempts = 1) {
  const outcomes: string[] = [];
  return {
    outcomes,
    batch: {
      queue,
      messages: bodies.map((body, i) => ({
        id: uuidv7(),
        timestamp: new Date(),
        body,
        attempts,
        ack: () => outcomes.push(`${String(i)} ack`),
        retry: ({ delaySeconds }: { delaySeconds: number }) =>
          outcomes.push(`${String(i)} retry ${String(delaySeconds)}`),
      })),
      ackAll: () => undefined,
      retryAll: () => outcomes.push("all retry"),
    } as never,
  };
}

/** 30 s, 2.5 min, 12.5 min, then an hour, as catalogue-quotes and notification (D-211, D-236). */
const WAITS = [30, 150, 750, 3600];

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
    expect(log.mock.calls.join()).toContain("PSEUDONYM_KEY_V1");
    // Later and later, so a key set within the hour loses nothing to the dead-letter queue.
    for (const [i, seconds] of WAITS.entries()) {
      const { batch: messages, outcomes } = batch(
        "heydovo-staging-analytics-service",
        [{}, {}],
        i + 1,
      );
      await worker.queue(messages, keyless);
      expect(outcomes).toEqual([`0 retry ${String(seconds)}`, `1 retry ${String(seconds)}`]);
    }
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
    expect(outcomes).toEqual(["0 ack", "1 retry 30", "2 retry 30", "3 ack"]);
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

  it("hands an event back when the database cannot be reached, for longer each time, and says so without its content", async () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const orderId = uuidv7();
    const event = buildEnvelope(orderBookingEvents["order.completed"], {
      data: { orderId, ref: "D48217" },
      actor: { kind: "system" },
      correlationId: uuidv7(),
      idempotencyKey: `${orderId}:completed`,
    });
    for (const [i, seconds] of WAITS.entries()) {
      const attempt = i + 1;
      const { batch: messages, outcomes } = batch(
        "heydovo-staging-analytics-service",
        [event],
        attempt,
      );
      // Nothing listens at the local connection string of wrangler.jsonc in these tests.
      await worker.queue(messages, env);
      expect(outcomes).toEqual([`0 retry ${String(seconds)}`]);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        level: "error",
        message: "event_failed",
        type: "order.completed",
        attempt,
      });
    }
    expect(log.mock.calls.join()).not.toContain(orderId);
  });
});
