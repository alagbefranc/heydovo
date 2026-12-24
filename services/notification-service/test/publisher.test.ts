import { ALL_EVENTS, EVENTS } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import { INBOX_BINDINGS, publishAndReport, routes } from "../src/publisher";
import { createLogger } from "../src/lib/logger";
import { uuidv7 } from "../src/lib/ids";
import { DAY, envelope, START } from "./helpers";

/**
 * The outbox publisher (packages/sdk, the house pattern): what this service writes to notify.outbox
 * (`message.send` with a staff phone, a vendor's text and a live `va:` token;
 * `privacy.erasure_completed`) reaches its consumers' inbox queues and the row is deleted. (The
 * inbox consumer's rule: test/queue.test.ts.)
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

  /**
   * A queue that was down for hours must not make a text go out hours later: the outbox is the last
   * place this service can still hold one back (messaging-gateway takes a text whatever its age).
   */
  it("a text that waited longer than it stays true is dropped with an error, never sent", async () => {
    const MINUTE = 60_000;
    const run = async (event: Envelope, age: number) => {
      const memory = createMemoryDb();
      const lines: string[] = [];
      const log = createLogger({
        service: "notification-service",
        correlationId: uuidv7(),
        sink: (l) => lines.push(l),
      });
      await memory.db.transaction((tx) => memory.outbox.insert(tx, event));
      const [gateway, users] = [queue(), queue()];
      const bindings = { TO_MESSAGING_GATEWAY: gateway, TO_USER_SERVICE: users };
      const now = () => Date.parse(event.occurredAt) + age;
      await publishAndReport(memory.db, bindings, log, memory.outbox, now);
      expect(memory.rows()).toEqual([]);
      const errors = lines.filter((l) => l.includes('"level":"error"')).join();
      // Counted as what it was, never as sent.
      const run = JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
      expect(run).toMatchObject({
        message: "outbox_published",
        sent: errors === "" ? 1 : 0,
        dropped: errors === "" ? 0 : 1,
        failed: 0,
      });
      expect(errors).not.toContain("+12045550101");
      return { sent: gateway.got.length + users.got.length, errors };
    };
    const text = (templateVars: Record<string, string | number>) =>
      envelope(EVENTS["message.send"], {
        toE164: "+12045550101",
        text: "New order D4821",
        templateKey: "vendor.new_order",
        templateVars,
        locale: "en",
        priority: "high",
      });
    // "Please answer within 10 min" and "5 min left" are true that long; the ready prompt 30.
    for (const [vars, minutes] of [
      [{ ref: "D4821", acceptMinutes: 10 }, 10],
      [{ ref: "D4821", minutesLeft: 5 }, 5],
      [{ ref: "D4821" }, 30],
    ] as const) {
      expect(await run(text(vars), minutes * MINUTE - 1)).toEqual({ sent: 1, errors: "" });
      const late = await run(text(vars), minutes * MINUTE);
      expect(late.sent).toBe(0);
      expect(late.errors).toContain('"message_too_old"');
    }
    // What no person reads goes whatever its age.
    const erased = envelope(EVENTS["privacy.erasure_completed"], {
      userId: uuidv7(),
      service: "notification-service",
    });
    expect(await run(erased, 100 * DAY)).toEqual({ sent: 1, errors: "" });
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
      () => START,
    );
    expect(result).toEqual({ sent: 1, dropped: 0, failed: 1 });
    expect(gateway.got).toEqual([send]);
    expect(memory.rows().map((r) => r.id)).toEqual([erased.id]);
    expect(lines.some((l) => l.includes('"outbox_publish_failed"'))).toBe(true);
    expect(lines.join()).not.toContain("+12045550101");
  });
});
