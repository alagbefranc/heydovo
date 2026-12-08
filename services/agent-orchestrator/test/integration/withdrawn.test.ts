import { vendorServiceMethods } from "@heydovo/contracts";
import { createRpcClient } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import { servicesFrom } from "../../src/services";
import { handleFor, newState } from "../../src/state";
import { runTool } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import { silentLog } from "../helpers";
import type { Integration } from "./global-setup";

/**
 * A summary that can't go ahead at the yes, on the real Workers (order-booking, vendor-service,
 * catalogue, user-service): order-booking refuses the confirmation, and our code withdraws the
 * summary and gives the model the draft step's answer instead of `error.generic`. No link is made,
 * so no Stripe key is needed. The other booking's hold is made as order-booking makes one (its
 * vendor-service door, VENDORS_IT); the store is paused by its owner through this Worker's own
 * vendor-service door (AgentApi `pauseLocation`, as vendor mode will).
 */

const setup: Integration = inject("integration");
const SHOPPER = "+16135550178";
const DAY = 86_400_000;
const doors = env as unknown as Record<string, unknown>;

const vendorsAsOrderBooking = createRpcClient(vendorServiceMethods, doors["VENDORS_IT"] as never, {
  caller: "order-booking-service",
  methods: ["holdSlot"],
});
const vendorsAsAgent = createRpcClient(vendorServiceMethods, doors["VENDOR_SERVICE"] as never, {
  caller: "agent-orchestrator",
  methods: ["pauseLocation"],
});

function shopper(state = newState(), text = "garri"): ToolContext {
  const services = servicesFrom(env);
  return {
    state,
    services,
    now: Date.now(),
    correlationId: uuidv7(),
    keyBase: `ao-it-${uuidv7()}`,
    bookings: true,
    message: { from: "customer", seq: state.seq + 1, kind: "text", text },
    classify: () => Promise.resolve(undefined),
    profile: () =>
      services.user?.getByPhone({ phoneE164: SHOPPER }, { correlationId: uuidv7() }) ??
      Promise.resolve(undefined),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

/** The customer's next message, a plain "yes", after everything our code sent. */
const yes = (ctx: ToolContext): ToolContext => {
  ctx.state.seq = Math.max(ctx.state.seq, ctx.state.pending?.seq ?? 0) + 1;
  return { ...shopper(ctx.state, "yes"), keyBase: `ao-it-${uuidv7()}` };
};

describe.skipIf(setup.skip !== undefined)(
  `a summary that can't go ahead at the yes (${setup.skip ?? "real"})`,
  () => {
    if (setup.skip !== undefined) return;
    const { seed } = setup;

    const statusOf = async (refId: string) =>
      servicesFrom(env).orders?.getStatus(
        { refId, userId: seed.shopperId },
        { correlationId: uuidv7() },
      );

    it("a booking whose time another booking took: withdrawn, slot_taken with the trade's other free times, nothing confirmed", async () => {
      const ctx = shopper();
      const { slots } = (await servicesFrom(env).vendor?.getAvailability(
        {
          vendorId: seed.tradeId,
          range: {
            from: new Date(Date.now() + 7.5 * DAY).toISOString(),
            to: new Date(Date.now() + 9 * DAY).toISOString(),
          },
        },
        { correlationId: uuidv7() },
      )) ?? { slots: [] };
      const [slot] = slots;
      if (slot === undefined) throw new Error("no free slot eight days ahead");
      const drafted = await runTool(
        "create_booking_draft",
        JSON.stringify({
          vendorId: handleFor(ctx.state, "pro", seed.tradeId),
          serviceId: handleFor(ctx.state, "service", seed.tradeServiceId),
          at: slot.startsAt,
          addressId: null,
          description: "The bathroom tap drips.",
          quoteId: null,
        }),
        ctx,
      );
      expect(drafted.result).toEqual({ ok: true, status: "summary_sent" });
      const pending = ctx.state.pending;
      const draftId = pending === undefined ? undefined : ctx.state.handles[pending.draft];
      if (pending === undefined || draftId === undefined) throw new Error("no summary");

      // Another customer's yes holds that time first, as order-booking holds one.
      await vendorsAsOrderBooking.holdSlot(
        {
          vendorId: seed.tradeId,
          startsAt: slot.startsAt,
          endsAt: slot.endsAt,
          bookingId: uuidv7(),
          idempotencyKey: `it-${uuidv7()}`,
        },
        { correlationId: uuidv7() },
      );

      const answer = yes(ctx);
      const out = await runTool(
        "confirm_booking",
        JSON.stringify({ draftId: pending.draft }),
        answer,
      );
      expect(out.result).toMatchObject({ ok: false, error: "slot_taken", kind: "booking" });
      const free = out.result["freeSlots"] as { at: string; when: string }[];
      // vendor-service's own free times: the taken one is not among them; the earlier ones are.
      expect(free.length).toBeGreaterThan(0);
      expect(free.length).toBeLessThanOrEqual(3);
      expect(free.map((s) => s.at)).not.toContain(slot.startsAt);
      for (const s of free) expect(s.when).toMatch(/\d/);
      // Withdrawn, nothing texted by our code, and nothing confirmed at order-booking.
      expect(out.endTurn).toBeUndefined();
      expect(answer.outgoing).toEqual([]);
      expect(ctx.state.pending).toBeUndefined();
      expect((await statusOf(draftId))?.status).toBe("SUMMARY_SHOWN");
    });

    it("an order whose store its owner paused after the summary: withdrawn, vendor_closed, nothing confirmed", async () => {
      const ctx = shopper(newState(), "plantain chips");
      const found = await runTool(
        "search_products",
        '{"query":"plantain chips","fulfilment":"pickup"}',
        ctx,
      );
      const hit = (
        found.result["items"] as { item: string; store: string; storeName: string }[]
      ).find((h) => h.storeName === "Corner Store");
      if (hit === undefined) throw new Error("the second store's listing was not found");
      const drafted = await runTool(
        "create_order_draft",
        JSON.stringify({
          vendorId: hit.store,
          items: [{ productId: hit.item, qty: 1 }],
          fulfilment: "pickup",
          addressId: null,
          deliveryQuoteId: null,
        }),
        ctx,
      );
      expect(drafted.result).toEqual({ ok: true, status: "summary_sent" });
      const pending = ctx.state.pending;
      const draftId = pending === undefined ? undefined : ctx.state.handles[pending.draft];
      if (pending === undefined || draftId === undefined) throw new Error("no summary");

      // The owner pauses the store before the customer says yes.
      await vendorsAsAgent.pauseLocation(
        {
          locationId: seed.closingLocationId,
          actor: {
            kind: "vendor",
            id: uuidv7(),
            vendorId: seed.closingStoreId,
            role: "owner",
            locationIds: [seed.closingLocationId],
            vendorStatus: "approved",
            via: "sms",
          },
          idempotencyKey: `it-${uuidv7()}`,
        },
        { correlationId: uuidv7() },
      );

      const answer = yes(ctx);
      const out = await runTool(
        "confirm_order",
        JSON.stringify({ draftId: pending.draft }),
        answer,
      );
      expect(out.result).toEqual({ ok: false, error: "vendor_closed", kind: "order" });
      expect(out.endTurn).toBeUndefined();
      expect(answer.outgoing).toEqual([]);
      expect(ctx.state.pending).toBeUndefined();
      expect((await statusOf(draftId))?.status).toBe("SUMMARY_SHOWN");
    });
  },
);
