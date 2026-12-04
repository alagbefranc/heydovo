import { render, TEMPLATES } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import * as db from "../src/db";
import { commitHistory, newState, RETAIN_MS } from "../src/state";
import { parseUpdate, relativeWhen, updateFor } from "../src/updates";
import type { UpdateEvent } from "../src/updates";
import pgtap from "../../../infra/db/tests/32_agent.sql?raw";

const NOW = Date.parse("2026-12-04T15:00:00Z");
const ORDER = "0193a4b2-0000-7000-8000-0000000000d1";

const event = (type: UpdateEvent["type"], data: Record<string, unknown>): UpdateEvent => ({
  id: "0193a4b2-0000-7000-8000-0000000000e1",
  type,
  correlationId: "0193a4b2-0000-7000-8000-0000000000c1",
  refId: ORDER,
  data: { orderId: ORDER, ref: "D4821", ...data },
});

const rendered = (u: ReturnType<typeof updateFor>, locale: "en" | "fr" = "en") => {
  if (u === undefined) throw new Error("no update");
  return render(TEMPLATES[u.key] as Parameters<typeof render>[0], locale, u.vars as never).text;
};

describe("status updates: one template per event, no model (src/updates.ts)", () => {
  const facts = { vendorName: "Real Store", fulfilment: "delivery" as const };

  it("order.confirmed and order.accepted name the store and a relative time", () => {
    expect(
      rendered(
        updateFor(event("order.confirmed", { fulfilment: "pickup" }), facts, "D4821", NOW, "en"),
      ),
    ).toContain("Order D4821 from Real Store is confirmed");
    const etaAt = new Date(NOW + 20 * 60_000).toISOString();
    expect(
      rendered(
        updateFor(event("order.accepted", {}), { ...facts, etaAt }, "D4821", NOW, "fr"),
        "fr",
      ),
    ).toContain("dans environ 20 min");
    // No arrival time: nothing rather than an invented one.
    expect(updateFor(event("order.accepted", {}), facts, "D4821", NOW, "en")).toBeUndefined();
  });

  it("order.cancelled names only reasons order-booking really gives; refunds go to the card", () => {
    const cancelled = (by: string, reason: string) =>
      updateFor(
        event("order.cancelled", { by, reason, refundCents: 3447 }),
        facts,
        "D4821",
        NOW,
        "en",
      );
    expect(rendered(cancelled("system", "not accepted in time"))).toContain(
      "did not accept it in time",
    );
    expect(rendered(cancelled("vendor", "out_of_stock"))).toContain("could not take it");
    expect(rendered(cancelled("staff", "anything"))).toContain("support team");
    expect(rendered(cancelled("user", "customer asked"))).toContain(
      "$34.47 goes back to your card",
    );
    expect(cancelled("system", "courier above the cap")).toBeUndefined();
  });

  it("delivery.picked_up needs a time and a tracking link; a cancellation's refund is not told twice", () => {
    const etaAt = new Date(NOW + 30 * 60_000).toISOString();
    const text = rendered(
      updateFor(
        event("delivery.picked_up", { etaAt, trackingUrl: "https://track.example.com/x" }),
        facts,
        "D4821",
        NOW,
        "en",
      ),
    );
    expect(text).toContain("in about 30 min");
    expect(
      updateFor(event("delivery.picked_up", { etaAt }), facts, "D4821", NOW, "en"),
    ).toBeUndefined();
    const refund = (reasonKind: string) =>
      updateFor(
        event("refund.issued", { refId: ORDER, amountCents: 500, reasonKind }),
        undefined,
        "D4821",
        NOW,
        "en",
      );
    expect(refund("customer_cancelled")).toBeUndefined();
    expect(rendered(refund("item_issue"))).toContain("I refunded $5.00 for order D4821");
  });

  it("relative times only up to two hours (the customer's time zone is not known)", () => {
    expect(relativeWhen(new Date(NOW + 5 * 60_000).toISOString(), NOW, "en")).toBe(
      "in about 5 min",
    );
    expect(relativeWhen(new Date(NOW + 3 * 3_600_000).toISOString(), NOW, "en")).toBeUndefined();
    expect(relativeWhen(undefined, NOW, "en")).toBeUndefined();
  });

  it("an event is checked against its contract; other types are not updates", () => {
    expect(parseUpdate({ type: "order.accepted", data: {} })).toHaveProperty("invalid");
    expect(parseUpdate({ type: "message.received" })).toBeUndefined();
  });
});

describe("Durable Object history keeps 12 months at most (§22)", () => {
  it("drops messages older than 12 months and keeps each message's own time", () => {
    const state = newState();
    commitHistory(state, [{ role: "user", content: "old" }], NOW - RETAIN_MS - 1);
    expect(state.historyAt).toEqual([NOW - RETAIN_MS - 1]);
    commitHistory(
      state,
      [...state.history, { role: "assistant", content: "x" }, { role: "user", content: "new" }],
      NOW,
    );
    expect(state.history).toEqual([{ role: "user", content: "new" }]);
    expect(state.historyAt).toEqual([NOW]);
  });
});

describe("src/db.ts statements are the ones pgTAP runs (infra/db/tests/32_agent.sql)", () => {
  it("each statement appears verbatim", () => {
    const statements = Object.entries(db as Record<string, unknown>).filter(
      (entry): entry is [string, string] =>
        entry[0].endsWith("_SQL") && typeof entry[1] === "string",
    );
    expect(statements.length).toBeGreaterThan(10);
    for (const [name, sql] of statements) {
      if (name === "SET_ACTOR_SQL") continue;
      expect(pgtap, name).toContain(`('${name}', $sql$${sql}$sql$)`);
    }
  });
});
