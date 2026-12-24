import { deliveryServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { INBOX_BINDINGS, publishAndReport } from "../src/publisher";
import { MINUTE, START } from "./helpers";

/** The outbox publisher's log (its routes: test/worker.test.ts). */
describe("the outbox publisher", () => {
  it("each run says how long the oldest event has waited, and warns outbox_stale past 15 minutes", async () => {
    let clock = START;
    const memory = createMemoryDb(() => clock);
    const lines: string[] = [];
    const log = createLogger({
      service: "delivery-service",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    const orderId = uuidv7();
    const event = buildEnvelope(
      deliveryServiceEvents["delivery.picked_up"],
      {
        data: { deliveryId: uuidv7(), orderId, provider: "uber_direct" },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: "uber_direct:evt_1",
      },
      () => clock,
    );
    await memory.db.transaction((tx) => memory.outbox.insert(tx, event));
    const queue = () => ({ send: () => Promise.resolve() });
    const every = Object.fromEntries(Object.values(INBOX_BINDINGS).map((name) => [name, queue()]));
    const { TO_ORDER_BOOKING: _gone, ...rest } = every;
    const run = async (bindings: Record<string, unknown>) => {
      await publishAndReport(memory.db, bindings, log, memory.outbox);
      return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    };
    expect(await run(rest)).toMatchObject({
      level: "warn",
      message: "outbox_publish_failed",
      failed: 1,
      oldestMs: 0,
    });
    clock += 16 * MINUTE;
    expect(await run(rest)).toMatchObject({
      level: "warn",
      message: "outbox_stale",
      failed: 1,
      oldestMs: 16 * MINUTE,
    });
    clock += 5 * MINUTE;
    expect(await run(every)).toMatchObject({
      level: "info",
      message: "outbox_published",
      sent: 1,
      oldestMs: null,
    });
    expect(lines.join("\n")).not.toContain(orderId);
  });

  it("an age it cannot read is said to be unknown, and never makes a sent event a failure", async () => {
    const memory = createMemoryDb(() => START);
    const lines: string[] = [];
    const log = createLogger({
      service: "delivery-service",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    const store = {
      ...memory.outbox,
      claim: memory.outbox.claim.bind(memory.outbox),
      oldestPendingAgeMs: () => Promise.reject(new Error("canceling statement")),
    };
    await expect(publishAndReport(memory.db, {}, log, store)).resolves.toMatchObject({ failed: 0 });
    expect(lines.map((l) => JSON.parse(l) as unknown)).toEqual([
      expect.objectContaining({ level: "warn", message: "outbox_age_unknown", errorType: "Error" }),
      expect.objectContaining({ level: "info", message: "outbox_published", sent: 0, failed: 0 }),
    ]);
    expect(lines.at(-1)).not.toContain("oldestMs");
  });
});
