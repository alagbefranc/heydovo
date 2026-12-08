import { orderBookingEvents, SETTINGS_KV_KEY } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import type { ConversationDO } from "../../src/conversation";
import { hyperdriveConnect, insertRoute, postgresDb, touchConversation } from "../../src/db";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { servicesFrom } from "../../src/services";
import { handleFor, newState } from "../../src/state";
import type { ConversationState } from "../../src/state";
import { runTool } from "../../src/tools";
import type { ToolContext } from "../../src/tools";
import { silentLog } from "../helpers";
import type { Integration } from "./global-setup";

/**
 * Shopping over the real bindings: catalogue-quotes' search, vendor-service's pickup location,
 * user-service's addresses, delivery-service's quote (Uber Direct's test app, when its file is
 * given) and order-booking's createDraft; and a number that changes hands (D-135 item 3). No model.
 */

const setup: Integration = inject("integration");
const skip = setup.skip;
const SHOPPER = "+16135550178";
const db = () => postgresDb(hyperdriveConnect(env.HYPERDRIVE));
const rows = async (sql: string, params: unknown[] = []) =>
  db().transaction(async (tx) => tx.query(sql, params));

/** order-booking's own answer for a draft of the shopper's. */
async function statusOf(refId: string, userId: string) {
  const out = await servicesFrom(env).orders?.getStatus(
    { refId, userId },
    { correlationId: uuidv7() },
  );
  if (out === undefined) throw new Error("ORDER_BOOKING is not bound");
  return out;
}

function shopper(state = newState()): ToolContext {
  const services = servicesFrom(env);
  return {
    state,
    services,
    now: Date.now(),
    correlationId: uuidv7(),
    keyBase: `ao-it-${uuidv7()}`,
    bookings: true,
    message: { from: "customer", seq: state.seq + 1, kind: "text", text: "garri" },
    classify: () => Promise.resolve(undefined),
    profile: () =>
      services.user?.getByPhone({ phoneE164: SHOPPER }, { correlationId: uuidv7() }) ??
      Promise.resolve(undefined),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

describe.skipIf(skip !== undefined)(`shopping over real bindings (${skip ?? "real"})`, () => {
  if (setup.skip !== undefined) return;
  const { seed } = setup;

  async function searched(): Promise<{
    ctx: ToolContext;
    item: string;
    store: string;
    location: string;
  }> {
    const ctx = shopper();
    const out = await runTool("search_products", '{"query":"garri","fulfilment":"pickup"}', ctx);
    const [hit] = (out.result["items"] ?? []) as {
      item: string;
      store: string;
      location: string;
    }[];
    if (hit === undefined) throw new Error("no search result");
    return { ctx, ...hit };
  }

  it("search gives a location handle and keeps the item's price and store", async () => {
    const { ctx, item, store, location } = await searched();
    expect([item, store, location]).toEqual(["item_1", "store_1", "location_1"]);
    expect(ctx.state.prices?.[seed.productId]).toEqual({
      priceCents: 1299,
      locationId: seed.locationId,
      vendorId: seed.vendorId,
    });
  });

  it("create_order_draft: the code's checks, then order-booking's real createDraft", async () => {
    const { ctx, item, store } = await searched();
    const draft = (over: object) =>
      runTool(
        "create_order_draft",
        JSON.stringify({
          vendorId: store,
          items: [{ productId: item, qty: 2 }],
          fulfilment: "pickup",
          addressId: null,
          deliveryQuoteId: null,
          ...over,
        }),
        { ...ctx, outgoing: [] },
      );
    const other = handleFor(ctx.state, "store", uuidv7());
    expect((await draft({ vendorId: other })).result).toEqual({
      ok: false,
      error: "one_store_per_order",
    });
    expect((await draft({ fulfilment: "delivery" })).result).toEqual({
      ok: false,
      error: "quote_first",
    });
    // A pickup: order-booking prices it (catalogue's live price, the staging tax rates, D-138) and
    // our code sends summary.product from the draft, marked shown (D-131).
    const outgoing: ToolContext["outgoing"] = [];
    const out = await runTool(
      "create_order_draft",
      JSON.stringify({
        vendorId: store,
        items: [{ productId: item, qty: 2 }],
        fulfilment: "pickup",
        addressId: null,
        deliveryQuoteId: null,
      }),
      { ...ctx, outgoing },
    );
    expect(out.result).toEqual({ ok: true, status: "summary_sent" });
    expect(out.endTurn).toBe(true);
    const pending = ctx.state.pending;
    expect(pending).toMatchObject({ refType: "order", draft: "draft_1" });
    // The draft as order-booking holds it (its own getStatus, for this customer).
    const row = await statusOf(String(ctx.state.handles["draft_1"]), seed.shopperId);
    expect(row).toMatchObject({ refType: "order", status: "SUMMARY_SHOWN" });
    expect(pending?.totalCents).toBe(row.totals?.totalCents);
    const [summary] = outgoing;
    expect(summary?.source).toBe("summary.product");
    expect(summary?.buttons).toEqual([
      { id: `confirm:${String(pending?.summaryHash)}`, label: "Place order" },
    ]);
    expect(summary?.text).toContain("Garri (white) x2 at $12.99 each");
    expect(summary?.text).toContain("1 Main St, Winnipeg");
    expect(summary?.text).toContain(
      `Total $${(Number(row.totals?.totalCents) / 100).toFixed(2)}. Pay by secure link.`,
    );
    expect(summary?.text).toBe(pending?.summaryText);
  });

  it("a delivery from a store with no public phone is refused before the summary: offer pickup (D-136)", async () => {
    const { ctx, item, store } = await searched();
    const quote = handleFor(ctx.state, "quote", uuidv7());
    const out = await runTool(
      "create_order_draft",
      JSON.stringify({
        vendorId: store,
        items: [{ productId: item, qty: 1 }],
        fulfilment: "delivery",
        addressId: null,
        deliveryQuoteId: quote,
      }),
      ctx,
    );
    expect(out.result).toMatchObject({ ok: false, error: "no_delivery_offer_pickup" });
    expect(ctx.state.pending).toBeUndefined();
  });

  it("search_services finds the trade when the model guesses a category no pro uses (not 'service down')", async () => {
    const ctx = shopper();
    const search = (category: string | null) =>
      runTool(
        "search_services",
        JSON.stringify({
          need: "leak under the kitchen sink",
          category,
          at: null,
          emergency: false,
        }),
        ctx,
      );
    for (const category of ["plumbing", "plumber", null]) {
      const out = await search(category);
      expect(out.result).toMatchObject({ ok: true });
      // Only a category that was set aside says so; each pro names its own trade.
      expect(out.result["categorySetAside"]).toBe(category === "plumber" ? true : undefined);
      expect(out.result["pros"]).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ proName: "Fix-It", category: "plumbing" }),
        ]),
      );
    }
  });

  it("no pro offered at that time is 'no_pros_found', and ends an earlier emergency search", async () => {
    const ctx = shopper();
    ctx.state.emergency = { serviceIds: [seed.tradeServiceId], until: Date.now() + 3_600_000 };
    // In two years the trade's documents (one year) have expired, so vendor-service offers no one.
    const at = new Date(Date.now() + 2 * 365 * 86_400_000).toISOString();
    for (const category of ["plumbing", "plumber"]) {
      const out = await runTool(
        "search_services",
        JSON.stringify({ need: "leak under the kitchen sink", category, at, emergency: false }),
        ctx,
      );
      expect(out.result).toEqual({ ok: false, error: "no_pros_found" });
    }
    expect(ctx.state.emergency).toBeUndefined();
  });

  it("create_booking_draft: the trade's free slot, order-booking's priced booking, summary.booking", async () => {
    const ctx = shopper();
    const pro = handleFor(ctx.state, "pro", seed.tradeId);
    const service = handleFor(ctx.state, "service", seed.tradeServiceId);
    const { slots } = (await servicesFrom(env).vendor?.getAvailability(
      {
        vendorId: seed.tradeId,
        range: {
          from: new Date().toISOString(),
          to: new Date(Date.now() + 7 * 86_400_000).toISOString(),
        },
      },
      { correlationId: uuidv7() },
    )) ?? { slots: [] };
    const slot = slots.find((s) => Date.parse(s.startsAt) > Date.now());
    if (slot === undefined) throw new Error("no free slot");
    const book = (at: string) =>
      runTool(
        "create_booking_draft",
        JSON.stringify({
          vendorId: pro,
          serviceId: service,
          at,
          addressId: null,
          description: "The kitchen sink leaks under the cabinet.",
          quoteId: null,
        }),
        ctx,
      );
    // A time with no free slot: the trade's free times instead, nothing written.
    const taken = await book(new Date(Date.now() + 3_600_000).toISOString());
    expect(taken.result).toMatchObject({ ok: false, error: "slot_taken" });
    expect((taken.result["freeSlots"] as unknown[]).length).toBeGreaterThan(0);

    // An emergency search that found another service: this booking is not an emergency one.
    ctx.state.emergency = { serviceIds: [uuidv7()], until: Date.now() + 3_600_000 };
    const out = await book(slot.startsAt);
    expect(out.result).toEqual({ ok: true, status: "summary_sent" });
    expect(out.endTurn).toBe(true);
    const pending = ctx.state.pending;
    expect(pending).toMatchObject({ refType: "booking" });
    const summary = ctx.outgoing.at(-1);
    expect(summary?.source).toBe("summary.booking");
    expect(summary?.text).toContain("Fix-It will come to you for: Leak repair");
    expect(summary?.text).toContain("Call-out fee $99.00");
    // The call-out fee taxed at the staging rate of the customer's province (MB, D-138).
    expect(summary?.text).toContain(
      `Total $${(Number(pending?.totalCents) / 100).toFixed(2)}. Pay by secure link.`,
    );
    expect(summary?.text).toBe(pending?.summaryText);
    expect(pending?.booking).toEqual({ service: "Leak repair", zone: "America/Winnipeg" });

    // The model confirming a draft whose summary is not waiting (still SUMMARY_SHOWN at
    // order-booking): no status to report, nothing confirmed.
    delete ctx.state.pending;
    const again = await runTool(
      "confirm_booking",
      JSON.stringify({ draftId: pending?.draft, summaryHash: "c".repeat(64) }),
      ctx,
    );
    expect(again.result).toEqual({ ok: false, error: "no_summary_for_this_draft" });
  });

  it('"paid": confirm_booking again answers the booking\'s real status, and track(null) the latest', async () => {
    const ctx = shopper();
    const draft = handleFor(ctx.state, "draft", seed.bookingId);
    const out = await runTool(
      "confirm_booking",
      JSON.stringify({ draftId: draft, summaryHash: "c".repeat(64) }),
      ctx,
    );
    // order-booking's real getStatus for the shopper's own booking; nothing confirmed or sent.
    expect(out.result).toEqual({
      ok: false,
      error: "already_confirmed",
      kind: "booking",
      ref: "B4823",
      status: "BOOKED",
      store: "Fix-It",
      etaAt: null,
    });
    expect(ctx.outgoing).toEqual([]);
    expect(ctx.routes).toEqual([{ refId: seed.bookingId, refType: "booking", ref: "B4823" }]);

    // Its link texted but not paid: not "confirmed", the link already sent is the way to pay.
    const unpaid = await runTool(
      "confirm_booking",
      JSON.stringify({
        draftId: handleFor(ctx.state, "draft", seed.unpaidBookingId),
        summaryHash: "d".repeat(64),
      }),
      ctx,
    );
    expect(unpaid.result).toMatchObject({ error: "awaiting_payment", status: "AWAITING_PAYMENT" });

    // Someone else's order behind a handle is not found for the shopper: the old answer.
    const other = handleFor(ctx.state, "draft", seed.draftId);
    const theirs = await runTool(
      "confirm_order",
      JSON.stringify({ draftId: other, summaryHash: "c".repeat(64) }),
      ctx,
    );
    expect(theirs.result).toEqual({ ok: false, error: "no_summary_for_this_draft" });

    // Staging 2026-12-05: an order's summary was waiting and the model named the paid booking's
    // draft in confirm_order. Never another kind's status: confirm_order is about orders.
    const wrongKind = await runTool(
      "confirm_order",
      JSON.stringify({ draftId: draft, summaryHash: "c".repeat(64) }),
      ctx,
    );
    // With no summary waiting, the wrong tool still gets the real status, with its kind.
    expect(wrongKind.result).toMatchObject({
      error: "already_confirmed",
      kind: "booking",
      ref: "B4823",
    });
    // With a summary waiting, the model is pointed at that draft, not told another one's status.
    ctx.state.pending = {
      refType: "order",
      draft: handleFor(ctx.state, "draft", seed.draftId),
      ref: "D3185",
      summaryHash: "e".repeat(64),
      shownAt: Date.now(),
      seq: 1,
      summaryText: "summary",
      totalCents: 2512,
    };
    for (const tool of ["confirm_order", "confirm_booking"]) {
      const misnamed = await runTool(
        tool,
        JSON.stringify({ draftId: draft, summaryHash: "c".repeat(64) }),
        ctx,
      );
      expect(misnamed.result).toEqual({
        ok: false,
        error: "summary_waiting_for_another_draft",
        waiting: { kind: "order", draftId: ctx.state.pending.draft, ref: "D3185" },
      });
    }
    // A summary past its 30 minutes no longer hides the named booking's status.
    ctx.state.pending.shownAt = Date.now() - 31 * 60_000;
    const stale = await runTool(
      "confirm_booking",
      JSON.stringify({ draftId: draft, summaryHash: "c".repeat(64) }),
      ctx,
    );
    expect(stale.result).toMatchObject({ error: "already_confirmed", kind: "booking" });
    delete ctx.state.pending;
    expect(ctx.outgoing).toEqual([]);

    // track with no ref: the latest order or booking this conversation texted a link for.
    expect((await runTool("track", '{"ref":null}', ctx)).result).toEqual({
      ok: false,
      error: "ref_needed",
    });
    ctx.state.refs = [{ refId: seed.bookingId, refType: "booking", ref: "B4823" }];
    expect((await runTool("track", '{"ref":null}', ctx)).result).toEqual({
      ok: true,
      ref: "B4823",
      status: "BOOKED",
      store: "Fix-It",
      etaAt: null,
    });
  });

  it.skipIf(setup.uberSkip !== undefined)(
    `get_delivery_quote: the store's real pickup address, the default address, Uber's test app (${setup.uberSkip ?? "live"})`,
    async () => {
      // delivery-service's settings (admin-service writes them; the defaults are enough here).
      await (env as unknown as { DELIVERY_CONFIG_IT: KVNamespace }).DELIVERY_CONFIG_IT.put(
        SETTINGS_KV_KEY,
        "{}",
      );
      const { ctx, item, location } = await searched();
      const out = await runTool(
        "get_delivery_quote",
        JSON.stringify({
          locationId: location,
          addressId: null,
          items: [{ productId: item, qty: 1 }],
        }),
        ctx,
      );
      // A real quote from Uber's test app; the model is told no fee (the summary has the real one).
      expect(out.result).toEqual({
        ok: true,
        quote: "quote_1",
        address: "address_1",
        arrivesInMinutes: expect.any(Number) as number,
      });
    },
  );

  it("a chat yes to a real summary: the fast path keeps its confirm call and order-booking's answer in the history", async () => {
    // A real shown draft of the shopper's (create_order_draft against order-booking).
    const { ctx, item, store } = await searched();
    const drafted = await runTool(
      "create_order_draft",
      JSON.stringify({
        vendorId: store,
        items: [{ productId: item, qty: 1 }],
        fulfilment: "pickup",
        addressId: null,
        deliveryQuoteId: null,
      }),
      ctx,
    );
    expect(drafted.result).toEqual({ ok: true, status: "summary_sent" });
    const draft = ctx.state.pending?.draft;
    // Its own fictional number, already welcomed, the summary its latest message: the fast path.
    const phone = "+16135550128";
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(phone));
    await runInDurableObject(stub, async (_i: ConversationDO, c) => {
      await c.storage.put("state", {
        ...ctx.state,
        seq: ctx.state.pending?.seq ?? 0,
        welcomed: true,
      } satisfies ConversationState);
    });
    const out = await stub.receive({
      phoneE164: phone,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "Yes",
        redactions: [],
      },
    });
    expect(out).toMatchObject({ path: "consent_fast_path", modelCalls: 0 });
    const state = await runInDurableObject(stub, async (_i: ConversationDO, c) =>
      c.storage.get<ConversationState>("state"),
    );
    const [yes, call, result] = state?.history.slice(-3) ?? [];
    expect(yes).toEqual({ role: "user", content: "Yes" });
    expect(call).toMatchObject({
      role: "assistant",
      tool_calls: [
        { function: { name: "confirm_order", arguments: `{"draftId":"${String(draft)}"}` } },
      ],
    });
    expect(result).toMatchObject({ role: "tool" });
    // order-booking's real answer is what is recorded: with Stripe's test mode, the real wallet's
    // link on our pay page (D-152) and the summary closed.
    if ((env as unknown as Record<string, unknown>)["STRIPE_SANDBOX"] === "1") {
      expect(out.outgoing.map((m) => m.source)).toEqual(["confirm.pay_link"]);
      expect(result?.content).toContain('"status":"link_sent"');
      expect(state?.pending).toBeUndefined();
      return;
    }
    // Without a Stripe test key the wallet reaches no Stripe, so order-booking cannot make the
    // link: the failure is recorded and the summary stays open.
    expect(out.outgoing.map((m) => m.source)).toEqual(["error.generic"]);
    expect(result?.content).toContain('"ok":false');
    expect(result?.content).not.toContain("link_sent");
    expect(state?.pending?.draft).toBe(draft);
  });

  it("a number that changes hands starts fresh, and the earlier person's row, logs and routes go (D-135)", async () => {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(SHOPPER));
    const doKey = stub.id.toString();
    const earlier = uuidv7();
    const oldId = uuidv7();
    const orderId = uuidv7();
    await db().transaction(async (tx) => {
      await touchConversation(tx, { id: oldId, doKey, userId: earlier, at: new Date() });
      await insertRoute(tx, {
        refId: orderId,
        refType: "order",
        ref: "D9001",
        conversationId: oldId,
        at: new Date(),
      });
    });
    await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      await ctx.storage.put("conversationId", oldId);
      await ctx.storage.put("state", {
        ...newState(),
        seq: 4,
        userId: earlier,
        history: [{ role: "user", content: "my old order" }],
        handles: { draft_1: uuidv7() },
        welcomed: true,
      } satisfies ConversationState);
    });
    // A hidden PIN: a path that loads the account and calls no model.
    const out = await stub.receive({
      phoneE164: SHOPPER,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "[PIN]",
        redactions: ["pin"],
      },
    });
    expect(out.path).toBe("secret");
    const state = await runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
      ctx.storage.get<ConversationState>("state"),
    );
    expect(state).toMatchObject({ userId: seed.shopperId, history: [], handles: {} });
    expect(state?.welcomed).toBeUndefined();
    expect(await rows("select ref_id from agent.routes where ref_id = $1", [orderId])).toEqual([]);
    // The earlier person's row is gone, with its logs and routes.
    expect(await rows("select id from agent.conversations where id = $1", [oldId])).toEqual([]);
    const [current] = await rows("select user_id from agent.conversations where do_key = $1", [
      doKey,
    ]);
    expect(current?.["user_id"]).toBe(seed.shopperId);
  });

  // After the change of hands above, which needs this number's conversation not to exist yet.
  it("booking.confirmed texts the customer once, through agent.routes and order-booking's getStatus", async () => {
    const stub = env.CONVERSATIONS.get(env.CONVERSATIONS.idFromName(SHOPPER));
    // A hidden PIN: a path that loads the account (the conversation's person) and calls no model.
    await stub.receive({
      phoneE164: SHOPPER,
      correlationId: uuidv7(),
      inbound: {
        providerMessageId: `msg-${uuidv7()}`,
        type: "text",
        textRedacted: "[PIN]",
        redactions: ["pin"],
      },
    });
    const conversationId = await runInDurableObject(stub, async (_i: ConversationDO, ctx) =>
      ctx.storage.get<string>("conversationId"),
    );
    await db().transaction((tx) =>
      insertRoute(tx, {
        refId: seed.bookingId,
        refType: "booking",
        ref: "B4823",
        conversationId: String(conversationId),
        at: new Date(),
      }),
    );
    const slotStart = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const event = buildEnvelope(
      orderBookingEvents["booking.confirmed"],
      {
        data: {
          bookingId: seed.bookingId,
          ref: "B4823",
          userId: seed.shopperId,
          vendorId: seed.tradeId,
          slotStart,
          slotEnd: new Date(Date.parse(slotStart) + 7_200_000).toISOString(),
          emergency: false,
        },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `it-${uuidv7()}`,
      } as never,
      () => Date.now(),
    );
    const marks = async () =>
      runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
        const s = await ctx.storage.get<ConversationState>("state");
        return s?.recent.filter((r) => r === `ev:${event.id}`).length;
      });
    const deliver = async () => {
      const outcomes: string[] = [];
      await worker.queue(
        {
          queue: "it",
          messages: [
            {
              id: uuidv7(),
              timestamp: new Date(),
              body: JSON.parse(JSON.stringify(event)) as unknown,
              attempts: 1,
              ack: () => outcomes.push("ack"),
              retry: () => outcomes.push("retry"),
            },
          ],
          ackAll: () => undefined,
          retryAll: () => undefined,
        } as never,
        env,
      );
      return outcomes;
    };
    // The service and time zone are the ones our code kept when it texted the link: without them,
    // nothing rather than a time in the wrong zone.
    expect(await deliver()).toEqual(["ack"]);
    expect(await marks()).toBe(0);
    await runInDurableObject(stub, async (_i: ConversationDO, ctx) => {
      const s = await ctx.storage.get<ConversationState>("state");
      if (s === undefined) throw new Error("no state");
      s.refs = [
        {
          refId: seed.bookingId,
          refType: "booking",
          ref: "B4823",
          service: "Leak repair",
          zone: "America/Winnipeg",
        },
      ];
      await ctx.storage.put("state", s);
    });
    expect(await deliver()).toEqual(["ack"]);
    expect(await marks()).toBe(1);
    // A redelivery is a duplicate: one text per event.
    expect(await deliver()).toEqual(["ack"]);
    expect(await marks()).toBe(1);
  });
});
