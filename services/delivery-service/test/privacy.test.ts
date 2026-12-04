import { userServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { booked, COURIER, getQuote, key, meta, MINUTE, setup, START } from "./helpers";

const closed = (userId: string, at = START) => ({
  userId,
  mode: "delete" as const,
  closedAt: new Date(at).toISOString(),
  erasureDueAt: new Date(at + 30 * 24 * 60 * MINUTE).toISOString(),
});

describe("erasure and retention (§22)", () => {
  it("snapshots go once a quote expires, unless a booking whose outcome is unknown needs them; the fee and status stay", async () => {
    const t = setup();
    await getQuote(t);
    const out = await booked(t); // booked: the courier has the addresses, we no longer need them
    t.uber.control.create = new Error("timeout");
    const pending = await getQuote(t);
    await expect(
      t.h.book(
        {
          orderId: uuidv7(),
          quoteId: pending.best.quoteId,
          idempotencyKey: key(),
          courier: COURIER,
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
    t.advance(15 * MINUTE);
    await t.h.runMinutely(uuidv7());
    const [unbooked, used, requested] = t.memory.state.quotes;
    expect(unbooked?.dropoff).toBeUndefined();
    expect(used?.dropoff).toBeUndefined(); // stuck in `created` (no webhook) does not hold it
    expect(requested?.dropoff).toBeDefined(); // a retry of the same key resends it
    const row = t.memory.state.deliveries.find((d) => d.status === "requested");
    if (row !== undefined) row.status = "refused";
    await t.h.runMinutely(uuidv7());
    expect(
      t.memory.state.quotes.every((q) => q.pickup === undefined && q.dropoff === undefined),
    ).toBe(true);
    expect(t.memory.state.deliveries[0]).toMatchObject({ id: out.deliveryId, feeCents: 812 });
  });

  it("user.closed is answered once no snapshot from before the closing is left", async () => {
    const t = setup();
    await getQuote(t);
    const userId = uuidv7();
    const { outcome } = await t.deliver(userServiceEvents["user.closed"], closed(userId));
    expect(outcome).toBe("processed");
    await t.h.runMinutely(uuidv7());
    expect(t.events("privacy.erasure_completed")).toHaveLength(0); // the quote is still live
    t.advance(15 * MINUTE);
    await t.h.runMinutely(uuidv7());
    await t.h.runMinutely(uuidv7());
    expect(t.events("privacy.erasure_completed").map((e) => e.data)).toEqual([
      { userId, service: "delivery-service" },
    ]);
  });

  it("a redelivered user.closed is a no-op; other event types are acknowledged and ignored", async () => {
    const t = setup();
    const userId = uuidv7();
    const first = await t.deliver(userServiceEvents["user.closed"], closed(userId));
    expect(await t.h.handleEvent(JSON.parse(JSON.stringify(first.envelope)) as unknown)).toBe(
      "duplicate",
    );
    expect(await t.h.handleEvent({ type: "settings.changed" })).toBe("ignored");
    await expect(t.h.handleEvent({ type: "user.closed", data: {} })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });
});
