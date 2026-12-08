import { orderBookingEvents, render, TEMPLATES } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import type { ConversationDO } from "../src/conversation";
import * as db from "../src/db";
import { uuidv7 } from "../src/lib/ids";
import { commitHistory, newState, RETAIN_MS, withOurText } from "../src/state";
import { rememberRef } from "../src/tools";
import type { UserProfile } from "../src/types";
import { parseUpdate, relativeWhen, updateFor, wantsTrackLink } from "../src/updates";
import type { UpdateEvent } from "../src/updates";
import pgtap from "../../../infra/db/tests/32_agent.sql?raw";

const NOW = Date.parse("2026-12-04T15:00:00Z");
const ORDER = "0193a4b2-0000-7000-8000-0000000000d1";

const event = (type: UpdateEvent["type"], data: Record<string, unknown>): UpdateEvent => ({
  id: "0193a4b2-0000-7000-8000-0000000000e1",
  type,
  correlationId: "0193a4b2-0000-7000-8000-0000000000c1",
  occurredAt: new Date(NOW).toISOString(),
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

  describe("order.cancelled by the system: order-booking's own reasons, each named (D-165)", () => {
    const bySystem = (reason: string, locale: "en" | "fr" = "en") =>
      updateFor(
        event("order.cancelled", { by: "system", reason, refundCents: 3447 }),
        facts,
        "D4821",
        NOW,
        locale,
      );

    it("not ready in time (the hold deadline, an order accepted and never made ready) is told as not_ready, with the refund to the card, in English and French", () => {
      expect(bySystem("not ready in time")).toEqual({
        key: "order.cancelled",
        vars: { ref: "D4821", reason: "not_ready", refundCents: 3447, refundTo: "card" },
      });
      expect(rendered(bySystem("not ready in time"))).toBe(
        "Order D4821 is cancelled because the store could not get it ready in time. $34.47 goes back to your card within 5 to 10 business days. Sorry about that.",
      );
      expect(rendered(bySystem("not ready in time", "fr"), "fr")).toBe(
        "La commande D4821 est annulée parce que le commerce n'a pas pu la préparer à temps. 34,47 $ sera remboursé sur votre carte d'ici 5 à 10 jours ouvrables. Toutes nos excuses.",
      );
    });

    it.each([
      ["not accepted in time", "not_accepted", "because the store did not accept it in time"],
      ["not picked up in time", "unclaimed", "because it was not picked up in time"],
      ["delivery failed", "delivery_failed", "because the delivery could not be completed"],
    ])("%j is still told as %s", (reason, named, why) => {
      const update = bySystem(reason);
      expect(update?.vars["reason"]).toBe(named);
      expect(rendered(update)).toBe(
        `Order D4821 is cancelled ${why}. $34.47 goes back to your card within 5 to 10 business days. Sorry about that.`,
      );
    });

    it("the same words from a person are not the system's reason: the customer's, the store's or support's own cancellation", () => {
      const by = (who: string) =>
        updateFor(
          event("order.cancelled", { by: who, reason: "not ready in time", refundCents: 3447 }),
          facts,
          "D4821",
          NOW,
          "en",
        )?.vars["reason"];
      expect(by("user")).toBe("customer");
      expect(by("vendor")).toBe("vendor_cancelled");
      expect(by("staff")).toBe("support");
    });

    it.each(["courier above the cap", "not ready", "ready in time", "toString", "__proto__"])(
      "a reason it does not know (%j) sends nothing",
      (reason) => {
        expect(bySystem(reason)).toBeUndefined();
      },
    );
  });

  it("delivery.picked_up needs a time and a tracking link; a cancellation's refund is not told twice", () => {
    const etaAt = new Date(NOW + 30 * 60_000).toISOString();
    const text = rendered(
      updateFor(
        event("delivery.picked_up", { etaAt }),
        { ...facts, trackUrl: "https://heydovo.com/l/tok" },
        "D4821",
        NOW,
        "en",
      ),
    );
    expect(text).toContain("in about 30 min");
    expect(text).toContain("https://heydovo.com/l/tok");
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

  it("D-153: delivery.picked_up texts only our track link, never the courier's raw URL", () => {
    const etaAt = new Date(NOW + 30 * 60_000).toISOString();
    const picked = event("delivery.picked_up", {
      etaAt,
      trackingUrl: "https://direct-order.uber.com/x",
    });
    // The courier's URL alone (from the event or getStatus): nothing, rather than the raw link.
    expect(updateFor(picked, facts, "D4821", NOW, "en")).toBeUndefined();
    const fr = rendered(
      updateFor(picked, { ...facts, trackUrl: "https://heydovo.com/l/tok" }, "D4821", NOW, "fr"),
      "fr",
    );
    expect(fr).toContain("https://heydovo.com/l/tok");
    expect(fr).not.toContain("uber");
    // Our link is asked for only when the text would go: a pick-up with an arrival time.
    expect(wantsTrackLink(picked, facts, NOW)).toBe(true);
    expect(wantsTrackLink(event("delivery.picked_up", {}), facts, NOW)).toBe(false);
    expect(wantsTrackLink(event("delivery.picked_up", {}), { ...facts, etaAt }, NOW)).toBe(true);
    expect(wantsTrackLink(event("order.delivered", { etaAt }), facts, NOW)).toBe(false);
  });

  it("booking.confirmed names the pro, the service and the slot in the customer's zone, no amount", () => {
    const booked = event("booking.confirmed", {
      bookingId: ORDER,
      ref: "B4821",
      slotStart: "2026-12-06T20:00:00Z",
      slotEnd: "2026-12-06T22:00:00Z",
    });
    // Regina: UTC-6 all year, so the expected time never moves with daylight time rules.
    const known = { vendorName: "Fix-It", service: "Leak repair", zone: "America/Regina" };
    const en = rendered(updateFor(booked, known, "B4821", NOW, "en"));
    expect(en).toBe(
      "Done. Booking B4821 is confirmed: Fix-It will come to you on Sun, Dec 6, 2:00 p.m.–4:00 p.m. for Leak repair. I'll text you when they are on the way.",
    );
    expect(en).not.toContain("$");
    const fr = rendered(updateFor(booked, known, "B4821", NOW, "fr"), "fr");
    expect(fr).toContain(
      "La réservation B4821 est confirmée : Fix-It viendra chez vous le dim. 6 déc.",
    );
    // Without the service or the zone our code kept for it, nothing rather than a wrong time.
    expect(
      updateFor(booked, { vendorName: "Fix-It", service: "Leak repair" }, "B4821", NOW, "en"),
    ).toBeUndefined();
    expect(
      updateFor(booked, { vendorName: "Fix-It", zone: "America/Regina" }, "B4821", NOW, "en"),
    ).toBeUndefined();
    expect(updateFor(booked, undefined, "B4821", NOW, "en")).toBeUndefined();
  });

  it("the link texted is remembered: a booking with its service and zone, newest last, ten at most", () => {
    const state = newState();
    rememberRef(state, ORDER, {
      refType: "booking",
      ref: "B4821",
      booking: { service: "Leak repair", zone: "America/Winnipeg" },
    });
    expect(state.refs).toEqual([
      {
        refId: ORDER,
        refType: "booking",
        ref: "B4821",
        service: "Leak repair",
        zone: "America/Winnipeg",
      },
    ]);
    for (let i = 0; i < 12; i++) {
      rememberRef(state, `order-${String(i)}`, { refType: "order", ref: `D${String(5000 + i)}` });
    }
    expect(state.refs).toHaveLength(10);
    expect(state.refs?.at(-1)).toEqual({ refId: "order-11", refType: "order", ref: "D5011" });
    // A draft with no ref (none from order-booking) is not remembered.
    rememberRef(state, "x", { refType: "order" });
    expect(state.refs?.at(-1)?.refId).toBe("order-11");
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
    expect(parseUpdate({ type: "booking.confirmed", data: {} })).toHaveProperty("invalid");
  });
});

describe("an order cancelled at the hold deadline is texted by the conversation, in its language (D-165)", () => {
  const OWNER = "0193a4b2-0000-7000-8000-0000000000a1";
  /** user-service's whole answer for the number: the order's person still holds it. */
  const holder: UserProfile = {
    userId: OWNER,
    language: "en",
    status: "active",
    onboardingStep: "ACTIVE",
    verifiedAt: new Date(NOW - 86_400_000).toISOString(),
    frozen: false,
  };

  /** A conversation on `phone` in `locale` whose number user-service still gives to OWNER; its sends read here. */
  async function conversation(phone: string, locale: "en" | "fr") {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    const sent: { toE164: string; text: string; locale: string }[] = [];
    await runInDurableObject(stub, async (instance: ConversationDO, ctx) => {
      await ctx.storage.put("phone", phone);
      await ctx.storage.put("state", { ...newState(), locale, userId: OWNER });
      const self = instance as unknown as { env: Env };
      self.env = {
        ...self.env,
        USER_SERVICE: {
          getByPhone: () => Promise.resolve(holder),
        },
        TO_MESSAGING_GATEWAY: {
          send: (m: { data: { toE164: string; text: string; locale: string } }) => {
            sent.push({ toE164: m.data.toE164, text: m.data.text, locale: m.data.locale });
            return Promise.resolve();
          },
        },
      } as unknown as Env;
    });
    return { stub, sent };
  }

  /** order-booking's event as its deadline sweep publishes it, read through the contract. */
  const atDeadline = (reason: string) => {
    const parsed = parseUpdate(
      buildEnvelope(orderBookingEvents["order.cancelled"], {
        data: { orderId: ORDER, ref: "D4821", by: "system", reason, refundCents: 3447 },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `${ORDER}:cancelled`,
      }),
    );
    if (parsed === undefined || "invalid" in parsed) throw new Error("not an update");
    return parsed;
  };

  it("not ready in time: one text in English, and one in French", async () => {
    const en = await conversation("+16135550401", "en");
    expect(
      await en.stub.notify({
        event: atDeadline("not ready in time"),
        ref: "D4821",
        facts: { vendorName: "Real Store", status: "CANCELLED" },
        ownerId: OWNER,
      }),
    ).toBe("sent");
    expect(en.sent).toEqual([
      {
        toE164: "+16135550401",
        text: "Order D4821 is cancelled because the store could not get it ready in time. $34.47 goes back to your card within 5 to 10 business days. Sorry about that.",
        locale: "en",
      },
    ]);

    const fr = await conversation("+16135550402", "fr");
    expect(
      await fr.stub.notify({
        event: atDeadline("not ready in time"),
        ref: "D4821",
        facts: { vendorName: "Real Store", status: "CANCELLED" },
        ownerId: OWNER,
      }),
    ).toBe("sent");
    expect(fr.sent).toEqual([
      {
        toE164: "+16135550402",
        text: "La commande D4821 est annulée parce que le commerce n'a pas pu la préparer à temps. 34,47 $ sera remboursé sur votre carte d'ici 5 à 10 jours ouvrables. Toutes nos excuses.",
        locale: "fr",
      },
    ]);
  });

  it("a reason it does not know texts nothing", async () => {
    const c = await conversation("+16135550403", "en");
    expect(
      await c.stub.notify({
        event: atDeadline("stalled"),
        ref: "D4821",
        facts: { vendorName: "Real Store", status: "CANCELLED" },
        ownerId: OWNER,
      }),
    ).toBe("nothing_to_send");
    expect(c.sent).toEqual([]);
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

describe("a text our code sends outside a turn joins the model's history without two assistant messages in a row", () => {
  const TEXT = "The payment for order D4821 didn't go through.";
  it("after Dovo's own reply it joins that reply (not every chat template takes two in a row)", () => {
    expect(
      withOurText(
        [
          { role: "user", content: "garri please" },
          { role: "assistant", content: "Here is your summary." },
        ],
        TEXT,
      ),
    ).toEqual([
      { role: "user", content: "garri please" },
      { role: "assistant", content: `Here is your summary.\n\n${TEXT}` },
    ]);
  });

  it("after a person's message, a tool result or a tool call, or when joining would pass the relay's 8000 characters, it is a message of its own", () => {
    const own = { role: "assistant" as const, content: TEXT };
    const user = { role: "user" as const, content: "yes" };
    expect(withOurText([user], TEXT)).toEqual([user, own]);
    const call = {
      role: "assistant" as const,
      content: null,
      tool_calls: [
        { id: "c1", type: "function" as const, function: { name: "track", arguments: "{}" } },
      ],
    };
    const result = { role: "tool" as const, tool_call_id: "c1", content: "{}" };
    expect(withOurText([user, call, result], TEXT)).toEqual([user, call, result, own]);
    const long = { role: "assistant" as const, content: "x".repeat(7_990) };
    expect(withOurText([user, long], TEXT)).toEqual([user, long, own]);
  });

  it("with no message of the person's before it, the stored history drops it (it must start at a user message)", () => {
    const state = newState();
    commitHistory(state, withOurText([], TEXT), NOW);
    expect(state.history).toEqual([]);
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
