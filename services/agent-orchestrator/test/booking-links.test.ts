import { render, TEMPLATES } from "@heydovo/contracts";
import { RpcError } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { servicesFrom } from "../src/services";
import { newState } from "../src/state";
import type { ConversationState } from "../src/state";
import { runTool } from "../src/tools";
import type { ToolContext } from "../src/tools";
import type { UserProfile } from "../src/types";
import { linkKeyFor, linkWanted, updateFor } from "../src/updates";
import type { StatusFacts, UpdateEvent } from "../src/updates";
import { silentLog, withSummary } from "./helpers";

/**
 * A booking's links (D-188): the tracking page when the pro sets off, the final-price page when the
 * pro sends a price (and its one reminder), the difference's pay link after a higher price is
 * approved, and the cancel tool after the work started (D-185). Pure parts and the cancel tool with
 * a typed order-booking stand-in; the real Workers are in test/integration/bindings.test.ts.
 */

const NOW = Date.parse("2026-12-08T15:00:00Z");
const BOOKING = "0193a4b2-0000-7000-8000-0000000000b9";
const EVENT_ID = "0193a4b2-0000-7000-8000-0000000000e9";
const URL = "https://heydovo.com/l/booking-token";

const event = (type: UpdateEvent["type"], data: Record<string, unknown>): UpdateEvent => ({
  id: EVENT_ID,
  type,
  correlationId: "0193a4b2-0000-7000-8000-0000000000c9",
  occurredAt: new Date(NOW).toISOString(),
  refId: BOOKING,
  data: { bookingId: BOOKING, ref: "B4821", ...data },
});

const text = (u: ReturnType<typeof updateFor>, locale: "en" | "fr" = "en") => {
  if (u === undefined) throw new Error("no update");
  return render(TEMPLATES[u.key] as Parameters<typeof render>[0], locale, u.vars as never).text;
};

/** A $180 job before tax (call-out $99 included), 5% tax, the $2.50 fee; $101.50 approved. */
const finalQuote = (state = "pending", revision: 1 | 2 = 1) => ({
  totals: {
    itemsSubtotalCents: 18000,
    itemsTaxCents: 900,
    feesTaxCents: 0,
    taxCents: 900,
    deliveryFeeCents: 0,
    serviceFeeCents: 250,
    totalCents: 19150,
  },
  approvedCents: 10150,
  state,
  revision,
});

const facts = (extra: Partial<StatusFacts> = {}): StatusFacts => ({
  vendorName: "Fix-It",
  ...extra,
});

describe("booking.on_the_way: our track link (D-187, D-188)", () => {
  const etaAt = new Date(NOW + 25 * 60_000).toISOString();

  it("is asked for only when the text would go (an arrival time), under a key per booking event", () => {
    expect(linkWanted(event("booking.on_the_way", { etaAt }), facts(), NOW)).toBe("track");
    expect(linkWanted(event("booking.on_the_way", {}), facts(), NOW)).toBeUndefined();
    expect(linkKeyFor(event("booking.on_the_way", { etaAt }), facts())).toBe(
      `${BOOKING}:track:${EVENT_ID}`,
    );
  });

  it("texts the link in English and French; without one, the text is as before", () => {
    const withLink = facts({ trackUrl: URL });
    expect(
      text(updateFor(event("booking.on_the_way", { etaAt }), withLink, "B4821", NOW, "en")),
    ).toBe(
      `Fix-It is on the way for booking B4821 and should arrive in about 25 min. Follow along here: ${URL}`,
    );
    expect(
      text(updateFor(event("booking.on_the_way", { etaAt }), withLink, "B4821", NOW, "fr"), "fr"),
    ).toContain(`Suivez la visite ici : ${URL}`);
    expect(
      text(updateFor(event("booking.on_the_way", { etaAt }), facts(), "B4821", NOW, "en")),
    ).toBe("Fix-It is on the way for booking B4821 and should arrive in about 25 min.");
  });
});

describe("booking.final_quote_sent: the final-price page (D-184)", () => {
  const sent = event("booking.final_quote_sent", { finalAmountCents: 18000 });

  it("asks for the final_price link while the price waits, under a key per booking, revision and event", () => {
    expect(linkWanted(sent, facts({ finalQuote: finalQuote() }), NOW)).toBe("final_price");
    expect(linkKeyFor(sent, facts({ finalQuote: finalQuote("pending", 2) }))).toBe(
      `${BOOKING}:final:2:${EVENT_ID}`,
    );
    // Answered already, or no price in the view: nothing to ask for.
    expect(linkWanted(sent, facts({ finalQuote: finalQuote("approved") }), NOW)).toBeUndefined();
    expect(linkWanted(sent, facts(), NOW)).toBeUndefined();
  });

  it("texts the price and the page, in English and French; a revision says so", () => {
    const known = facts({
      finalQuote: finalQuote(),
      finalLink: { url: URL, expiresAt: new Date(NOW + 86_400_000).toISOString() },
    });
    expect(text(updateFor(sent, known, "B4821", NOW, "en"))).toBe(
      `Fix-It sent the final price for booking B4821. Price $180.00. Tax $9.00. Service fee $2.50. Total $191.50. That's $90.00 more than you approved: you'd pay the extra by secure link after approving. Nothing more is charged without your OK. You can also ask to talk to a person. Approve or decline it on our secure page: ${URL}`,
    );
    const fr = text(updateFor(sent, known, "B4821", NOW, "fr"), "fr");
    expect(fr).toContain("Fix-It a envoyé le prix final pour la réservation B4821.");
    expect(fr).toContain(`Acceptez-le ou refusez-le sur notre page sécurisée : ${URL}`);
    const revised = { ...known, finalQuote: finalQuote("pending", 2) };
    expect(text(updateFor(sent, revised, "B4821", NOW, "en"))).toContain("a revised final price");
  });

  it("no link, a price no longer waiting, or a link with under a minute left: nothing", () => {
    const link = { url: URL, expiresAt: new Date(NOW + 86_400_000).toISOString() };
    expect(
      updateFor(sent, facts({ finalQuote: finalQuote() }), "B4821", NOW, "en"),
    ).toBeUndefined();
    expect(
      updateFor(
        sent,
        facts({ finalQuote: finalQuote("declined"), finalLink: link }),
        "B4821",
        NOW,
        "en",
      ),
    ).toBeUndefined();
    const late = { url: URL, expiresAt: new Date(NOW + 30_000).toISOString() };
    expect(
      updateFor(sent, facts({ finalQuote: finalQuote(), finalLink: late }), "B4821", NOW, "en"),
    ).toBeUndefined();
  });
});

describe("booking.final_quote_answered: the difference's pay link (D-184 item 1)", () => {
  const approved = event("booking.final_quote_answered", {
    answer: "approve",
    revision: 1,
    extraCents: 9000,
  });
  const link = { url: URL, expiresAt: new Date(NOW + 30 * 60_000).toISOString() };

  it("an approval of a higher price asks for the pay link, keyed per booking, revision and event", () => {
    expect(linkWanted(approved, facts(), NOW)).toBe("pay_link");
    expect(linkKeyFor(approved, facts())).toBe(`${BOOKING}:final:1:${EVENT_ID}`);
  });

  it("texts the difference and its link, in English and French", () => {
    expect(text(updateFor(approved, facts({ finalLink: link }), "B4821", NOW, "en"))).toBe(
      `Review your order and pay $90.00 here: ${URL} (expires in 30 min).`,
    );
    expect(
      text(updateFor(approved, facts({ finalLink: link }), "B4821", NOW, "fr"), "fr"),
    ).toContain(`payez 90,00`);
  });

  it("a decline, or an approval with nothing more to pay, asks for no link and texts nothing", () => {
    for (const data of [
      { answer: "decline", revision: 1, extraCents: 0 },
      { answer: "approve", revision: 2, extraCents: 0 },
    ]) {
      const e = event("booking.final_quote_answered", data);
      expect(linkWanted(e, facts(), NOW)).toBeUndefined();
      expect(updateFor(e, facts({ finalLink: link }), "B4821", NOW, "en")).toBeUndefined();
    }
  });
});

// --- The cancel tool (D-185) ----------------------------------------------------------------------

const profile: UserProfile = {
  userId: "0193a4b2-0000-7000-8000-0000000000a1",
  language: "en",
  status: "active",
  onboardingStep: "ACTIVE",
  verifiedAt: new Date(NOW - 86_400_000).toISOString(),
  frozen: false,
};

const invalid = new RpcError("order-booking-service.cancel", "INVALID_TRANSITION", 409);

/**
 * order-booking's cancel as a stand-in: `quote` answers `confirm: false`, `confirmed` answers
 * `confirm: true` (or each rejects with the error given); `statuses` are getStatus's answers in turn.
 */
function orders(opts: {
  refType?: "order" | "booking";
  statuses: string[];
  quote: object | Error;
  confirmed?: object | Error;
}) {
  const calls: Record<string, unknown>[] = [];
  let reads = 0;
  const answer = (out: object | Error | undefined) =>
    out instanceof Error ? Promise.reject(out) : Promise.resolve(out);
  return {
    calls,
    client: {
      getStatus: (input: { ref?: string }) => {
        const status = opts.statuses[Math.min(reads, opts.statuses.length - 1)];
        reads += 1;
        return Promise.resolve({
          refType: opts.refType ?? "booking",
          refId: BOOKING,
          ref: input.ref ?? "B4821",
          status,
          vendorName: "Fix-It",
          timeline: [],
        });
      },
      cancel: (input: Record<string, unknown>) => {
        calls.push(input);
        return answer(input["confirm"] === true ? opts.confirmed : opts.quote);
      },
    },
  };
}

function context(state: ConversationState, services: object): ToolContext {
  return {
    state,
    services: { ...servicesFrom({}), ...services },
    now: NOW,
    correlationId: uuidv7(),
    keyBase: "ao-unit",
    bookings: true,
    message: { from: "customer", seq: 2, kind: "text", text: "cancel my booking" },
    classify: () => Promise.reject(new Error("never classified")),
    profile: () => Promise.resolve(profile),
    outgoing: [],
    routes: [],
    log: silentLog,
  };
}

const cancel = (ref: string, ctx: ToolContext) =>
  runTool("cancel", JSON.stringify({ ref, reason: null }), ctx);

describe("cancel after the work started (D-185): no cancel, a problem can be reported", () => {
  it.each(["STARTED", "FINAL_QUOTE_PENDING", "FINAL_APPROVED", "DONE", "COMPLETED"])(
    "%s: order-booking's refusal is told as work_started, nothing texted, no offer kept",
    async (status) => {
      const ob = orders({ statuses: ["ON_THE_WAY", status], quote: invalid });
      const ctx = context(newState(), { orders: ob.client });
      const out = await cancel("B4821", ctx);
      expect(out.result).toEqual({
        ok: false,
        error: "work_started",
        kind: "booking",
        ref: "B4821",
        canReportProblem: true,
      });
      expect(ctx.outgoing).toEqual([]);
      expect(ctx.state.pendingCancel).toBeUndefined();
      expect(ob.calls.map((c) => c["confirm"])).toEqual([false]);
    },
  );

  it("a refusal for anything else (already cancelled, an order delivered) is cannot_cancel with its status", async () => {
    const ob = orders({ refType: "order", statuses: ["DELIVERED"], quote: invalid });
    const ctx = context(newState(), { orders: ob.client });
    expect((await cancel("D4821", ctx)).result).toEqual({
      ok: false,
      error: "cannot_cancel",
      kind: "order",
      ref: "D4821",
      status: "DELIVERED",
    });
  });
});

describe("a late cancel of a booking before the work starts: the late_cancel PIN page (D-184 item 8)", () => {
  it("texts the amount kept and the cancelUrl from order-booking, says booking, keeps no chat offer", async () => {
    const ob = orders({
      statuses: ["BOOKED"],
      quote: { cancelled: false, refundCents: 0, keptCents: 10150 },
      confirmed: { cancelled: false, refundCents: 0, keptCents: 10150, cancelUrl: URL },
    });
    // A summary still waiting: a "yes" after this text must not approve it (as the Vault link).
    const { state } = withSummary(NOW - 60_000);
    const ctx = context(state, { orders: ob.client });
    const out = await cancel("B4821", ctx);
    expect(out).toMatchObject({ result: { ok: true, status: "cancel_link_sent" }, endTurn: true });
    expect(ctx.state.pending).toBeUndefined();
    expect(ctx.outgoing[0]?.withdraws).toBe(true);
    expect(ctx.outgoing).toHaveLength(1);
    expect(ctx.outgoing[0]?.text).toBe(
      `Want me to cancel booking B4821? You wouldn't get any of the $101.50 you paid back. To cancel, confirm on this secure page with your PIN: ${URL}`,
    );
    // The page decides, never a chat yes: no buttons, no offer waiting.
    expect(ctx.outgoing[0]?.buttons).toBeUndefined();
    expect(ctx.state.pendingCancel).toBeUndefined();
    expect(ctx.outgoing[0]?.sendKey).toMatch(/^ao-unit:late_cancel:[0-9a-f]{16}$/);
    expect(ob.calls.map((c) => [c["confirm"], c["idempotencyKey"]])).toEqual([
      [false, "ao-unit:cancel_quote"],
      [true, "ao-unit:late_cancel"],
    ]);
    // The model is never given the link.
    expect(JSON.stringify(out.result)).not.toContain("https");
  });

  it("in French", async () => {
    const ob = orders({
      statuses: ["ON_THE_WAY"],
      quote: { cancelled: false, refundCents: 0, keptCents: 10150 },
      confirmed: { cancelled: false, refundCents: 0, keptCents: 10150, cancelUrl: URL },
    });
    const state = newState();
    state.locale = "fr";
    const ctx = context(state, { orders: ob.client });
    await cancel("B4821", ctx);
    expect(ctx.outgoing[0]?.text).toMatch(/^Voulez-vous que j'annule la réservation B4821\?/);
  });

  it("the pro started between the quote and the link: work_started, nothing texted", async () => {
    const ob = orders({
      statuses: ["ON_THE_WAY", "STARTED"],
      quote: { cancelled: false, refundCents: 0, keptCents: 10150 },
      confirmed: invalid,
    });
    const ctx = context(newState(), { orders: ob.client });
    expect((await cancel("B4821", ctx)).result).toMatchObject({ error: "work_started" });
    expect(ctx.outgoing).toEqual([]);
  });

  it("an order that keeps money still has no page: paid_cancellation_needs_secure_page, no confirm call", async () => {
    const ob = orders({
      refType: "order",
      statuses: ["ACCEPTED"],
      quote: { cancelled: false, refundCents: 3014, keptCents: 550 },
    });
    const ctx = context(newState(), { orders: ob.client });
    expect((await cancel("D4821", ctx)).result).toMatchObject({
      error: "paid_cancellation_needs_secure_page",
    });
    expect(ob.calls).toHaveLength(1);
    expect(ctx.outgoing).toEqual([]);
  });
});
