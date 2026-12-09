import { describe, expect, it } from "vitest";

import wranglerText from "../wrangler.jsonc?raw";
import { createLogger } from "../src/lib/logger";
import { uuidv7 } from "../src/lib/ids";
import { consumeVendorEvents, notActedOn } from "../src/vendor-sync";

/**
 * The inbox consumer's routing (D-197): vendor-service's membership and status events are handled;
 * a contract event naming this service that it does not act on yet is acked and dropped (the
 * house pattern, user-service's); anything else is retried, then dead-lettered. The handler itself
 * runs against real Postgres and a real queue in test/integration/vendor-sync.test.ts.
 */

const message = (body: unknown) => {
  const calls: string[] = [];
  return {
    calls,
    body,
    attempts: 1,
    ack: () => void calls.push("ack"),
    retry: (options?: { delaySeconds?: number }) =>
      void calls.push(`retry:${String(options?.delaySeconds ?? "default")}`),
  };
};
const log = () => {
  const lines: string[] = [];
  return {
    lines,
    log: createLogger({
      service: "auth-security-service",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    }),
  };
};

describe("the inbox consumer (D-197)", () => {
  it("acts on vendor.applied, vendor.status_changed and vendor.updated", () => {
    for (const type of ["vendor.applied", "vendor.status_changed", "vendor.updated"]) {
      expect(notActedOn({ type }), type).toBeUndefined();
    }
  });

  it("acks a contract event sent here that it does not act on yet; never an unknown or foreign type", () => {
    expect(notActedOn({ type: "order.accepted" })).toBe("order.accepted");
    expect(notActedOn({ type: "settings.changed" })).toBe("settings.changed");
    // Not sent to this service (another consumer's), unknown, inherited, or no type at all.
    expect(notActedOn({ type: "vendor.approved" })).toBeUndefined();
    expect(notActedOn({ type: "pin.verified" })).toBeUndefined();
    expect(notActedOn({ type: "constructor" })).toBeUndefined();
    expect(notActedOn({})).toBeUndefined();
    expect(notActedOn(null)).toBeUndefined();
  });

  it("acks what was handled or dropped, retries what failed, and logs no body", async () => {
    const handled = message({ type: "vendor.applied", data: { vendorId: "secret-ish" } });
    const dropped = message({ type: "order.accepted" });
    const failing = message({ type: "vendor.updated", data: { note: "do not log me" } });
    const foreign = message({ type: "vendor.approved" });
    const { lines, log: logger } = log();
    await consumeVendorEvents(
      [handled, dropped, failing, foreign],
      (body) =>
        (body as { type: string }).type === "vendor.applied"
          ? Promise.resolve("processed")
          : Promise.reject(new Error("db down")),
      logger,
    );
    expect([handled.calls, dropped.calls, failing.calls, foreign.calls]).toEqual([
      ["ack"],
      ["ack"],
      ["retry:30"],
      ["retry:30"],
    ]);
    expect(lines.join("\n")).not.toContain("do not log me");
    expect(lines.join("\n")).not.toContain("secret-ish");
  });

  it("consumes its own inbox, local and staging, with its own dead-letter queue (wrangler.jsonc)", () => {
    const compact = wranglerText.replace(/\s+/g, "").replace(/,([}\]])/g, "$1");
    for (const env of ["local", "staging"]) {
      expect(compact).toContain(
        `"consumers":[{"queue":"heydovo-${env}-auth-security-service","max_batch_size":10,` +
          `"max_retries":4,"dead_letter_queue":"heydovo-${env}-auth-security-service-dlq"}]`,
      );
    }
  });
});
