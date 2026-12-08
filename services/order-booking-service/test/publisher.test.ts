import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { INBOX_BINDINGS, routes } from "../src/publisher";

// A pure check of the publisher's bindings against wrangler.jsonc (both environments, read by
// vitest.config.ts), so CI catches a consumer with no bound queue, whose events routes() would
// hold in the outbox, without the Docker-only bindings suite (test/bindings).
const producers = JSON.parse(
  (env as unknown as Record<string, string>)["WRANGLER_PRODUCERS"] ?? "{}",
) as Record<"local" | "staging", { binding: string; queue: string }[] | undefined>;

const queue = (name: string) => ({
  name,
  send: () => Promise.resolve(),
  sendBatch: () => Promise.resolve(),
});

// A made-up event table: no contract event names vendor-service yet (its own PR adds them).
const events = {
  "booking.test_event": { producers: ["order-booking-service"], consumers: ["vendor-service"] },
  "booking.test_shared": {
    producers: ["order-booking-service"],
    consumers: ["vendor-service", "notification-service"],
  },
};

describe("the outbox publisher's inbox bindings", () => {
  it.each(["local", "staging"] as const)(
    "every INBOX_BINDINGS value is a queue producer in wrangler.jsonc (%s)",
    (name) => {
      const bindings = (producers[name] ?? []).map((p) => p.binding);
      for (const binding of Object.values(INBOX_BINDINGS)) {
        expect(bindings, binding).toContain(binding);
      }
    },
  );

  it.each(["local", "staging"] as const)(
    "every INBOX_BINDINGS value points at its consumer's own inbox, heydovo-%s-<consumer>",
    (name) => {
      for (const [consumer, binding] of Object.entries(INBOX_BINDINGS)) {
        const producer = (producers[name] ?? []).find((p) => p.binding === binding);
        expect(producer?.queue, binding).toBe(`heydovo-${name}-${consumer}`);
      }
    },
  );

  it("routes an event to vendor-service's inbox when TO_VENDOR_SERVICE is bound", () => {
    const vendor = queue("vendor");
    const notification = queue("notification");
    const routed = routes({ TO_VENDOR_SERVICE: vendor, TO_NOTIFICATION: notification }, events);
    expect(routed["booking.test_event"]).toEqual([vendor]);
    expect(routed["booking.test_shared"]).toEqual([vendor, notification]);
  });

  it("holds an event for vendor-service when TO_VENDOR_SERVICE is not bound", () => {
    const routed = routes({ TO_NOTIFICATION: queue("notification") }, events);
    expect(routed["booking.test_event"]).toEqual([]);
    expect(routed["booking.test_shared"]).toEqual([]);
  });
});
