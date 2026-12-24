import { RpcError } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { noReplies } from "../src/limits";
import type { RelayRequest } from "../src/services";
import { servicesFrom } from "../src/services";
import { handleFor } from "../src/state";
import type { ConversationState } from "../src/state";
import { runTool, slotLabel } from "../src/tools";
import type { ToolContext } from "../src/tools";
import { runTurn } from "../src/turn";
import type { UserProfile } from "../src/types";
import { HASH, silentLog, withSummary } from "./helpers";

/**
 * A summary that can no longer go ahead at the yes (docs/PENDING.md; this folder's CLAUDE.md, "A
 * summary that can't go ahead at the yes"): order-booking refuses the confirmation because the
 * booking's time was taken meanwhile
 * (SLOT_TAKEN), the store or pro is closed (VENDOR_CLOSED) or an item is gone (OUT_OF_STOCK). These
 * used to end the yes in `error.generic` with the summary still waiting. Now the summary is
 * withdrawn (no later yes approves it), nothing is texted by our code, and the model is told what
 * the draft step tells it: a taken time gets the trade's next three free times, a closed store or
 * pro and a missing item their draft-step codes (prompt rule 19). Nothing is confirmed or charged.
 * order-booking and vendor-service are typed stand-ins here; the real ones are in
 * test/integration/withdrawn.test.ts.
 */

const NOW = Date.parse("2026-12-08T15:00:00Z");
const PRO = "0193a4b2-0000-7000-8000-0000000000b1";
const SERVICE = "0193a4b2-0000-7000-8000-0000000000b2";
const ZONE = "America/Winnipeg";
const HOUR = 3_600_000;

const profile: UserProfile = {
  userId: "0193a4b2-0000-7000-8000-0000000000a1",
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  frozen: false,
};

/** The trade's slots as vendor-service lists them: one already started, then four ahead. */
const SLOTS = [-1, 26, 50, 74, 98].map((h) => ({
  startsAt: new Date(NOW + h * HOUR).toISOString(),
  endsAt: new Date(NOW + (h + 2) * HOUR).toISOString(),
}));

const refused = (method: string, code: string) =>
  new RpcError(`order-booking-service.${method}`, code, 409);

/**
 * order-booking refusing every confirmation with `error`, each call recorded; its `getStatus`
 * gives the draft as order-booking keeps it after such a refusal (still SUMMARY_SHOWN).
 */
function refusingOrders(error: Error, refType: "order" | "booking" = "order") {
  const calls: unknown[] = [];
  const statusCalls: string[] = [];
  const refuse = (input: unknown) => {
    calls.push(input);
    return Promise.reject(error);
  };
  return {
    calls,
    statusCalls,
    client: {
      requestConfirmation: refuse,
      requestBookingConfirmation: refuse,
      getStatus: (input: { refId: string }) => {
        statusCalls.push(input.refId);
        return Promise.resolve({
          refType,
          refId: input.refId,
          ref: refType === "order" ? "D4830" : "B4830",
          status: "SUMMARY_SHOWN",
          vendorName: refType === "order" ? "Real Store" : "Fix-It",
          timeline: [],
        });
      },
    },
  };
}

/** vendor-service's free slots for a trade, each call recorded; or failing. */
function availability(slots = SLOTS, fails = false) {
  const calls: { vendorId: string; range: { from: string; to: string } }[] = [];
  return {
    calls,
    client: {
      getAvailability: (input: { vendorId: string; range: { from: string; to: string } }) => {
        calls.push(input);
        return fails
          ? Promise.reject(new RpcError("vendor-service.getAvailability", "UNAVAILABLE", 503))
          : Promise.resolve({ vendorId: input.vendorId, slots });
      },
    },
  };
}

/** A booking summary our code sent, as create_booking_draft leaves it (its pro, zone and call). */
function bookingSummary() {
  const { state, draft } = withSummary(NOW - 60_000, "booking");
  const pro = handleFor(state, "pro", PRO);
  const service = handleFor(state, "service", SERVICE);
  if (state.pending === undefined) throw new Error("no summary");
  state.pending.booking = { service: "Leak repair", zone: ZONE };
  state.pending.redraft = {
    tool: "create_booking_draft",
    args: JSON.stringify({
      vendorId: pro,
      serviceId: service,
      at: new Date(NOW + 26 * HOUR).toISOString(),
      addressId: null,
      description: "The kitchen tap drips.",
      quoteId: null,
    }),
  };
  return { state, draft };
}

/** The stand-ins replace only the services they name; every other one is unbound. */
function context(state: ConversationState, services: object): ToolContext {
  return {
    state,
    services: { ...servicesFrom({}), ...services },
    now: NOW,
    correlationId: uuidv7(),
    keyBase: "ao-unit",
    bookings: true,
    message: { from: "customer", seq: 2, kind: "text", text: "yes" },
    classify: () => Promise.reject(new Error("never classified")),
    profile: () => Promise.resolve(profile),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

const confirm = (tool: string, draft: string, ctx: ToolContext) =>
  runTool(tool, JSON.stringify({ draftId: draft, summaryHash: HASH }), ctx);

/** The next three free times, as the draft step names them (src/tools.ts `slotLabel`). */
const nextThree = (locale: "en" | "fr") =>
  SLOTS.slice(1, 4).map((s) => ({
    at: s.startsAt,
    when: slotLabel(s.startsAt, s.endsAt, ZONE, locale),
  }));

describe("a booking's time taken at the yes (SLOT_TAKEN)", () => {
  it("withdraws the summary, texts nothing, and gives the trade's next three free times as the draft step does", async () => {
    const { state, draft } = bookingSummary();
    const orders = refusingOrders(refused("requestBookingConfirmation", "SLOT_TAKEN"));
    const vendor = availability();
    const ctx = context(state, { orders: orders.client, vendor: vendor.client });
    const out = await confirm("confirm_booking", draft, ctx);

    expect(out.result).toEqual({
      ok: false,
      error: "slot_taken",
      kind: "booking",
      freeSlots: nextThree("en"),
    });
    // The model goes on (no template was sent): it offers the times (prompt rule 19).
    expect(out.endTurn).toBeUndefined();
    expect(ctx.outgoing).toEqual([]);
    expect(state.pending).toBeUndefined();
    // The booking's own pro (from the call that made the summary), over the next 14 days.
    expect(vendor.calls).toEqual([
      {
        vendorId: PRO,
        range: {
          from: new Date(NOW).toISOString(),
          to: new Date(NOW + 14 * 24 * HOUR).toISOString(),
        },
      },
    ]);
    expect(orders.calls).toHaveLength(1);
  });

  it("names the times in the customer's language", async () => {
    const { state, draft } = bookingSummary();
    state.locale = "fr";
    const ctx = context(state, {
      orders: refusingOrders(refused("requestBookingConfirmation", "SLOT_TAKEN")).client,
      vendor: availability().client,
    });
    const out = await confirm("confirm_booking", draft, ctx);
    expect(out.result["freeSlots"]).toEqual(nextThree("fr"));
  });

  it("free times that cannot be read: still withdrawn, slot_taken with none (never error.generic)", async () => {
    const { state, draft } = bookingSummary();
    const ctx = context(state, {
      orders: refusingOrders(refused("requestBookingConfirmation", "SLOT_TAKEN")).client,
      vendor: availability(SLOTS, true).client,
    });
    const out = await confirm("confirm_booking", draft, ctx);
    expect(out.result).toEqual({ ok: false, error: "slot_taken", kind: "booking", freeSlots: [] });
    expect(state.pending).toBeUndefined();
  });

  it("a summary that does not say which pro (no draft call kept): withdrawn, slot_taken with none", async () => {
    const { state, draft } = bookingSummary();
    if (state.pending !== undefined) delete state.pending.redraft;
    const vendor = availability();
    const ctx = context(state, {
      orders: refusingOrders(refused("requestBookingConfirmation", "SLOT_TAKEN")).client,
      vendor: vendor.client,
    });
    const out = await confirm("confirm_booking", draft, ctx);
    expect(out.result).toEqual({ ok: false, error: "slot_taken", kind: "booking", freeSlots: [] });
    expect(vendor.calls).toEqual([]);
    expect(state.pending).toBeUndefined();
  });
});

describe("the store, the pro or an item gone at the yes", () => {
  it("a booking's pro closed (VENDOR_CLOSED): withdrawn, pro_unavailable as the draft step answers", async () => {
    const { state, draft } = bookingSummary();
    const vendor = availability();
    const ctx = context(state, {
      orders: refusingOrders(refused("requestBookingConfirmation", "VENDOR_CLOSED")).client,
      vendor: vendor.client,
    });
    const out = await confirm("confirm_booking", draft, ctx);
    expect(out.result).toEqual({ ok: false, error: "pro_unavailable", kind: "booking" });
    expect(out.endTurn).toBeUndefined();
    expect(ctx.outgoing).toEqual([]);
    expect(state.pending).toBeUndefined();
    expect(vendor.calls).toEqual([]);
  });

  for (const [code, error] of [
    ["VENDOR_CLOSED", "vendor_closed"],
    ["OUT_OF_STOCK", "out_of_stock"],
  ] as const) {
    it(`an order's ${code}: withdrawn, ${error} as create_order_draft answers`, async () => {
      const { state, draft } = withSummary(NOW - 60_000);
      const ctx = context(state, {
        orders: refusingOrders(refused("requestConfirmation", code)).client,
      });
      const out = await confirm("confirm_order", draft, ctx);
      expect(out.result).toEqual({ ok: false, error, kind: "order" });
      expect(out.endTurn).toBeUndefined();
      expect(ctx.outgoing).toEqual([]);
      expect(state.pending).toBeUndefined();
    });
  }

  it("only the draft step's own codes for that kind: another code keeps the summary as before", async () => {
    for (const [tool, method, code, refType] of [
      ["confirm_order", "requestConfirmation", "SLOT_TAKEN", "order"],
      ["confirm_booking", "requestBookingConfirmation", "OUT_OF_STOCK", "booking"],
      ["confirm_order", "requestConfirmation", "constructor", "order"],
    ] as const) {
      const { state, draft } = withSummary(NOW - 60_000, refType);
      const ctx = context(state, { orders: refusingOrders(refused(method, code)).client });
      const out = await confirm(tool, draft, ctx);
      expect(out.result, code).toEqual({ ok: false, error: "unavailable" });
      expect(state.pending?.draft, code).toBe(draft);
    }
  });

  it("any other failure keeps the summary, as before (UNAVAILABLE: a later yes tries again)", async () => {
    const { state, draft } = withSummary(NOW - 60_000);
    const ctx = context(state, {
      orders: refusingOrders(refused("requestConfirmation", "UNAVAILABLE")).client,
    });
    const out = await confirm("confirm_order", draft, ctx);
    expect(out.result).toEqual({ ok: false, error: "unavailable" });
    expect(state.pending?.draft).toBe(draft);
  });
});

describe("after the withdrawal, the model's own confirm call for that draft (review L3)", () => {
  for (const [refType, tool, method, code] of [
    ["booking", "confirm_booking", "requestBookingConfirmation", "SLOT_TAKEN"],
    ["order", "confirm_order", "requestConfirmation", "VENDOR_CLOSED"],
  ] as const) {
    it(`a ${refType} withdrawn on ${code}: no_summary_for_this_draft from either confirm tool, and no further confirmation asked`, async () => {
      const { state, draft } = refType === "booking" ? bookingSummary() : withSummary(NOW - 60_000);
      const orders = refusingOrders(refused(method, code), refType);
      const services = { orders: orders.client, vendor: availability().client };
      await confirm(tool, draft, context(state, services));
      expect(state.pending).toBeUndefined();
      expect(orders.calls).toHaveLength(1);

      // The model calls a confirm tool for the withdrawn draft in a later message: order-booking
      // still holds it at SUMMARY_SHOWN, which is not a summary waiting here.
      for (const again of ["confirm_booking", "confirm_order"]) {
        const later = {
          ...context(state, services),
          message: { ...context(state, {}).message, seq: 4 },
        };
        const out = await confirm(again, draft, later);
        expect(out.result, again).toEqual({ ok: false, error: "no_summary_for_this_draft" });
        expect(later.outgoing, again).toEqual([]);
      }
      expect(orders.calls).toHaveLength(1);
      expect(orders.statusCalls).toHaveLength(2);
      expect(state.pending).toBeUndefined();
    });
  }
});

describe("the consent fast path: a chat yes that meets a taken time", () => {
  it("keeps the confirm step, withdraws the summary and lets the model answer with the free times, never error.generic", async () => {
    const { state, draft } = bookingSummary();
    const orders = refusingOrders(refused("requestBookingConfirmation", "SLOT_TAKEN"));
    const seen: RelayRequest[] = [];
    const turn = (text: string) =>
      runTurn(
        state,
        { providerMessageId: `msg-${uuidv7()}`, type: "text", textRedacted: text, redactions: [] },
        {
          relay: (request) => {
            seen.push(request);
            return Promise.resolve({
              kind: "ok",
              content: "That time is no longer available. Want one of the other free times?",
              toolCalls: undefined,
              model: "test",
              usage: { promptTokens: 1, completionTokens: 1 },
            });
          },
          services: {
            ...servicesFrom({}),
            orders: orders.client,
            vendor: availability().client,
            user: { getByPhone: () => Promise.resolve(profile) },
          } as never,
          phoneE164: "+16135550142",
          ourNumber: "+12045550100",
          now: () => NOW,
          log: silentLog,
          correlationId: uuidv7(),
          keyBase: "ao-unit",
          bookings: true,
          replies: noReplies(),
        },
      );

    const out = await turn("Yes");
    // The yes went to order-booking once (the fast path), then the model answered in this turn.
    expect(orders.calls).toHaveLength(1);
    expect(out.path).toBe("model");
    expect(out.outgoing.map((m) => m.source)).toEqual(["model"]);
    expect(state.pending).toBeUndefined();
    const step = state.history.find(
      (m) => m.role === "tool" && m.tool_call_id === `fast_${String(2)}`,
    );
    expect(step?.content).toContain('"error":"slot_taken"');
    expect(step?.content).toContain(nextThree("en")[0]?.when ?? "none");
    // The model saw the step, after the call that made it.
    const last = seen[0]?.messages.at(-1);
    expect(last?.role === "tool" && last.content).toContain('"error":"slot_taken"');
    // Its draft is still known to the model by its handle (a new time is a new draft).
    expect(state.handles[draft]).toBeDefined();

    // A later "yes" approves nothing: no summary waits, so nothing is asked of order-booking.
    await turn("yes");
    expect(orders.calls).toHaveLength(1);
  });
});
