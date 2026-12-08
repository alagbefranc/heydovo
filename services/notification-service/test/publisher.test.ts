import { ALL_EVENTS, EVENTS } from "@heydovo/contracts";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import { INBOX_BINDINGS, publishAndReport, routes } from "../src/publisher";
import { consume } from "../src/queue";
import { createLogger } from "../src/lib/logger";
import { uuidv7 } from "../src/lib/ids";
import { envelope } from "./helpers";

/**
 * The outbox publisher (packages/sdk, the house pattern): what this service writes to notify.outbox
 * (`message.send` with a staff phone, a vendor's text and a live `va:` token;
 * `privacy.erasure_completed`) reaches its consumers' inbox queues and the row is deleted. And the
 * inbox consumer's ack / retry rule.
 */

const queue = () => {
  const got: unknown[] = [];
  return { got, send: (body: unknown) => Promise.resolve(void got.push(body)) };
};

const PRODUCED = ALL_EVENTS.filter((d) =>
  (d.producers as readonly string[]).includes("notification-service"),
);

describe("the outbox publisher", () => {
  it("every event this service produces has a binding for each of its consumers", () => {
    expect(PRODUCED.map((d) => d.type)).toEqual(
      expect.arrayContaining(["message.send", "privacy.erasure_completed"]),
    );
    for (const def of PRODUCED) {
      for (const consumer of def.consumers) {
        expect(INBOX_BINDINGS, `${def.type} → ${consumer}`).toHaveProperty(consumer);
      }
    }
  });

  it("each binding is declared as a producer in wrangler.jsonc, local and staging", () => {
    for (const binding of Object.values(INBOX_BINDINGS)) {
      const count = wranglerJsonc.split(`"binding": "${binding}"`).length - 1;
      expect(count, binding).toBe(2);
    }
  });

  it("routes each type to its consumers' queues; a missing queue keeps the event (no route)", () => {
    const gateway = queue();
    const users = queue();
    const r = routes({ TO_MESSAGING_GATEWAY: gateway, TO_USER_SERVICE: users });
    expect(r["message.send"]).toEqual([gateway]);
    expect(r["privacy.erasure_completed"]).toEqual([users]);
    expect(routes({})["message.send"]).toEqual([]);
  });

  it("publishes and deletes the row; a row without a route stays and is reported", async () => {
    const memory = createMemoryDb();
    const lines: string[] = [];
    const log = createLogger({
      service: "notification-service",
      correlationId: uuidv7(),
      sink: (l) => lines.push(l),
    });
    const send = envelope(EVENTS["message.send"], {
      toE164: "+12045550101",
      text: "New order D4821",
      templateKey: "vendor.new_order",
      locale: "en",
      priority: "high",
    } as never);
    const erased = envelope(EVENTS["privacy.erasure_completed"], {
      userId: uuidv7(),
      service: "notification-service",
    });
    await memory.db.transaction((tx) => memory.outbox.insert(tx, send));
    await memory.db.transaction((tx) => memory.outbox.insert(tx, erased));
    const gateway = queue();
    const result = await publishAndReport(
      memory.db,
      { TO_MESSAGING_GATEWAY: gateway },
      log,
      memory.outbox,
    );
    expect(result).toEqual({ sent: 1, failed: 1 });
    expect(gateway.got).toEqual([send]);
    expect(memory.rows().map((r) => r.id)).toEqual([erased.id]);
    expect(lines.some((l) => l.includes('"outbox_publish_failed"'))).toBe(true);
    expect(lines.join()).not.toContain("+12045550101");
  });
});

describe("the inbox consumer", () => {
  const message = (body: unknown) => {
    const calls: string[] = [];
    return {
      calls,
      body,
      ack: () => void calls.push("ack"),
      retry: (options?: { delaySeconds?: number }) =>
        void calls.push(`retry:${String(options?.delaySeconds ?? "default")}`),
    };
  };

  it("acks what was handled, dead-letters what breaks its contract, retries a failure", async () => {
    const done = message("processed");
    const dup = message("duplicate");
    const bad = message("invalid");
    const failing = message("throw");
    await consume(
      (body) =>
        body === "throw"
          ? Promise.reject(new Error("db down"))
          : Promise.resolve(body as "processed"),
      [done, dup, bad, failing],
    );
    expect([done.calls, dup.calls, bad.calls, failing.calls]).toEqual([
      ["ack"],
      ["ack"],
      ["retry:0"],
      ["retry:default"],
    ]);
  });
});
