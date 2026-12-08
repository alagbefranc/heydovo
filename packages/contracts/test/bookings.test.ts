import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  AUTH_AGENT_ENTRYPOINT,
  BOOKING_LINK_MINUTES,
  EVENTS,
  LinkPurpose,
  NO_SHOW_GRACE_MINUTES,
  PaymentPart,
  render,
  RPC,
  SECURE_LINK_PURPOSES_BY_CALLER,
  TEMPLATE_TODO,
  TEMPLATES,
} from "../src";
import { id, sample } from "./fixtures";

/**
 * Trades bookings, start to finish (Task 3, PR 1; D-166 items 14, 17, 18, 21, 22; D-125 item 2).
 * Everything is additive on v1 drafts: an input that parsed before still parses.
 */

const orders = RPC["order-booking-service"];
const auth = RPC["auth-security-service"];
const wallet = RPC["wallet-payments-service"];
const vendors = RPC["vendor-service"];
const keys = (schema: z.ZodType): string[] =>
  schema instanceof z.ZodObject ? Object.keys(schema.shape).sort() : [];
const key = sample.idempotencyKey;

describe("vendor-service keeps a paid slot (D-166 items 14 and 22)", () => {
  it("consumes booking.confirmed, booking.cancelled and booking.no_show, and no other booking event", () => {
    // Lands with vendor-service's consumer, after order-booking's `TO_VENDOR_SERVICE` (D-169 item 10).
    for (const [type, def] of Object.entries(EVENTS)) {
      if (!type.startsWith("booking.")) continue;
      const wanted = ["booking.confirmed", "booking.cancelled", "booking.no_show"].includes(type);
      expect((def.consumers as readonly string[]).includes("vendor-service"), type).toBe(wanted);
    }
  });

  it("releaseSlot names the booking, optional for now so an old call still parses", () => {
    const def = vendors.releaseSlot;
    expect(keys(def.input)).toEqual(["bookingId", "idempotencyKey", "slotId"]);
    expect(def.input.safeParse({ slotId: id(50), idempotencyKey: key }).success).toBe(true);
    expect(
      def.input.safeParse({ slotId: id(50), bookingId: sample.bookingId, idempotencyKey: key })
        .success,
    ).toBe(true);
    expect(def.note).toMatch(/D-166 item 22/);
    expect(def.note).toMatch(/NOT_FOUND/);
  });
});

describe("no-show details (D-166 items 7 and 14)", () => {
  it("the grace window is 15 minutes after the slot starts", () => {
    expect(NO_SHOW_GRACE_MINUTES).toBe(15);
  });

  it("booking.no_show carries the pro's arrival and the end of the grace window, both optional", () => {
    const data = EVENTS["booking.no_show"].data;
    const base = { bookingId: sample.bookingId, ref: sample.bookingRef, by: "user" };
    expect(data.safeParse(base).success).toBe(true);
    const parsed = data.parse({ ...base, arrivedAt: sample.time, graceEndsAt: sample.later });
    expect(parsed).toMatchObject({ arrivedAt: sample.time, graceEndsAt: sample.later });
    expect(data.safeParse({ ...base, arrivedAt: "yesterday" }).success).toBe(false);
  });

  it("updateBookingStatus NO_SHOW takes who missed it and when the pro arrived, and only with NO_SHOW", () => {
    const def = orders.updateBookingStatus;
    const act = { ref: sample.bookingRef, actor: sample.vendorActor, idempotencyKey: key };
    const noShow = { missedBy: "customer", arrivedAt: sample.time };
    expect(def.input.safeParse({ ...act, status: "NO_SHOW", noShow }).success).toBe(true);
    // Optional in the schema (an older input still parses); order-booking requires it by behaviour.
    expect(def.input.safeParse({ ...act, status: "NO_SHOW" }).success).toBe(true);
    expect(def.input.safeParse({ ...act, status: "STARTED", noShow }).success).toBe(false);
    // A pro no-show is the customer's report, handled by staff through `cancel` (item 19).
    expect(
      def.input.safeParse({ ...act, status: "NO_SHOW", noShow: { ...noShow, missedBy: "vendor" } })
        .success,
    ).toBe(false);
  });
});

describe("the vendor door no longer sets DONE (D-166 item 22)", () => {
  it("keeps DONE in the schema, so an old input still parses, and refuses it by behaviour", () => {
    const def = orders.updateBookingStatus;
    const input = {
      ref: sample.bookingRef,
      status: "DONE",
      actor: sample.vendorActor,
      idempotencyKey: key,
    };
    expect(def.input.safeParse(input).success).toBe(true);
    expect(def.errors).toContain("INVALID_TRANSITION");
    expect(def.note).toMatch(/DONE is refused \(INVALID_TRANSITION\)/);
  });
});

describe("one revised final price after a decline (D-166 item 21)", () => {
  it("submitFinalQuote says it may be sent once more after a decline, and no more", () => {
    expect(orders.submitFinalQuote.note).toMatch(/once more after the customer declines/);
    expect(orders.submitFinalQuote.errors).toContain("INVALID_TRANSITION");
  });

  it("an earlier price's link stops working, and no note says otherwise (D-169)", () => {
    expect(orders.submitFinalQuote.note).toMatch(/earlier link stops working/);
    expect(orders.getFinalQuote.note).not.toMatch(/earlier link opened after a revision shows/);
    expect(orders.getFinalQuote.note).toMatch(/this price was replaced/);
    expect(auth.createSecureLink.note).toMatch(/voids that booking's earlier `final_price` links/);
  });

  it("the pro's notes carry no web address or phone number, but prices read fine (D-169 L2)", () => {
    const input = (notes: string) => ({
      ref: sample.bookingRef,
      finalAmountCents: 18000,
      notes,
      actor: sample.vendorActor,
      idempotencyKey: key,
    });
    const ok = (notes: string) => orders.submitFinalQuote.input.safeParse(input(notes)).success;
    expect(ok("Replaced the trap. Parts $120.50, labour $300.00 (2 hours).")).toBe(true);
    expect(ok("See fixright.ca for photos")).toBe(false);
    expect(ok("Photos at https://x.example")).toBe(false);
    expect(ok("www.fixright")).toBe(false);
    expect(ok("Call me at 416-555-1234")).toBe(false);
    expect(ok("Call me at (416) 555 1234")).toBe(false);
    expect(ok("Text 4165551234")).toBe(false);
  });
});

describe("the final extra (D-166 items 4 and 14)", () => {
  it("is a payment part, for a booking only", () => {
    expect(PaymentPart.options).toEqual(["order", "delivery_extra", "final_extra"]);
    const hold = {
      userId: sample.userId,
      refType: "booking",
      refId: sample.bookingId,
      amountCents: 4520,
      approvalId: sample.approvalId,
      part: "final_extra",
      savedCardId: id(60),
      idempotencyKey: key,
    };
    expect(wallet.hold.input.safeParse(hold).success).toBe(true);
    expect(wallet.hold.input.safeParse({ ...hold, refType: "order" }).success).toBe(false);
    const link = {
      userId: sample.userId,
      refType: "booking",
      refId: sample.bookingId,
      amountCents: 4520,
      part: "final_extra",
      summaryHash: sample.summaryHash,
      idempotencyKey: key,
    };
    expect(wallet.createPaymentLink.input.safeParse(link).success).toBe(true);
    expect(wallet.createPaymentLink.input.safeParse({ ...link, refType: "order" }).success).toBe(
      false,
    );
  });
});

describe("the final-price and late-cancel links (D-166 items 17 and 18)", () => {
  const purposes = ["final_price", "late_cancel"] as const;

  it("are link purposes only order-booking may create, never on the agent's entrypoint", () => {
    for (const purpose of purposes) {
      expect(LinkPurpose.options).toContain(purpose);
      for (const [caller, allowed] of Object.entries(SECURE_LINK_PURPOSES_BY_CALLER)) {
        expect((allowed as readonly string[]).includes(purpose), `${caller} ${purpose}`).toBe(
          caller === "order-booking-service",
        );
      }
      expect(AUTH_AGENT_ENTRYPOINT.linkPurposes as readonly string[]).not.toContain(purpose);
    }
  });

  it("live 24 hours (the final price's wait) and 30 minutes (a cancellation)", () => {
    expect(BOOKING_LINK_MINUTES).toEqual({ final_price: 1440, late_cancel: 30 });
  });

  it("are bound to the booking, the amount and the summary when made", () => {
    for (const purpose of purposes) {
      const bound = {
        purpose,
        userId: sample.userId,
        refType: "booking",
        refId: sample.bookingId,
        amountCents: 9500,
        summaryHash: sample.summaryHash,
        idempotencyKey: key,
      };
      expect(auth.createSecureLink.input.safeParse(bound).success, purpose).toBe(true);
      const { summaryHash: _s, ...unbound } = bound;
      expect(auth.createSecureLink.input.safeParse(unbound).success, purpose).toBe(false);
      // A booking's pages only (D-169 L4).
      expect(
        auth.createSecureLink.input.safeParse({ ...bound, refType: "order" }).success,
        purpose,
      ).toBe(false);
    }
  });

  it("a final_price link's amount is exactly the extra, absent when the price is not higher (D-169 M1)", () => {
    const within = {
      purpose: "final_price",
      userId: sample.userId,
      refType: "booking",
      refId: sample.bookingId,
      summaryHash: sample.summaryHash,
      idempotencyKey: key,
    };
    expect(auth.createSecureLink.input.safeParse(within).success).toBe(true);
    // A late cancel always names the amount kept.
    expect(
      auth.createSecureLink.input.safeParse({ ...within, purpose: "late_cancel" }).success,
    ).toBe(false);
    expect(auth.createSecureLink.note).toMatch(/`amountCents` is exactly the extra/);
    // No extra, no PIN: verifyPin on that link is INVALID_TRANSITION.
    expect(auth.verifyPin.errors).toContain("INVALID_TRANSITION");
    expect(auth.verifyPin.note).toMatch(/without an amount .*INVALID_TRANSITION/);
    // order-booking acts on the approval only for the current price's extra and hash.
    expect(auth.verifyPin.note).toMatch(/`amountCents` equals the current price's `extraCents`/);
  });

  it("a final_price link is never made for a frozen account, and late_cancel never takes the first-spend code (D-169 M3, L5)", () => {
    expect(auth.createSecureLink.note).toMatch(/Neither is made while Frozen \(ACCOUNT_FROZEN\)/);
    expect(auth.verifyPin.note).toMatch(/`late_cancel` never asks for the first-spend code/);
  });

  it("the page can tell a replaced price: the link names its summary hash (D-169 M2)", () => {
    expect(keys(auth.resolveLink.output)).toContain("summaryHash");
  });

  it("once the price is answered or its wait ends, order-booking uses the link up (D-169 M2)", () => {
    const def = auth.consumeSecureLinks;
    expect(def.kind).toBe("write");
    expect(def.callers).toEqual(["order-booking-service"]);
    expect(def.web).toBeUndefined();
    const input = {
      userId: sample.userId,
      purpose: "final_price",
      refType: "booking",
      refId: sample.bookingId,
      idempotencyKey: key,
    };
    expect(def.input.safeParse(input).success).toBe(true);
    expect(def.input.safeParse({ ...input, purpose: "pin_approve" }).success).toBe(false);
    expect(def.input.safeParse({ ...input, refType: "order" }).success).toBe(false);
    expect(def.output.safeParse({ consumed: 1 }).success).toBe(true);
    expect(auth.verifyPin.note).toMatch(/LINK_USED/);
  });

  it("open on our page and take the PIN there, for everyone (D-079)", () => {
    const linkPurposes = (def: { web: { proof: unknown } | undefined }): readonly string[] =>
      (def.web?.proof as { purposes?: readonly string[] }).purposes ?? [];
    for (const purpose of purposes) {
      expect(linkPurposes(auth.resolveLink), purpose).toContain(purpose);
      expect(linkPurposes(auth.verifyPin), purpose).toContain(purpose);
    }
    // The final price is a spend: the first-spend code rules apply on its page.
    expect(linkPurposes(auth.startOtp)).toContain("final_price");
    expect(linkPurposes(auth.verifyOtp)).toContain("final_price");
    expect(auth.verifyPin.note).toMatch(/`late_cancel` link asks every customer for the PIN/);
  });

  it("pin.verified says which page the PIN approved; absent is the approve page", () => {
    const data = EVENTS["pin.verified"].data;
    const base = {
      userId: sample.userId,
      linkId: id(61),
      approvalId: sample.approvalId,
      refType: "booking",
      refId: sample.bookingId,
      amountCents: 9500,
      summaryHash: sample.summaryHash,
    };
    expect(data.safeParse(base).success).toBe(true);
    for (const purpose of ["pin_approve", "final_price", "late_cancel"]) {
      expect(data.safeParse({ ...base, purpose }).success, purpose).toBe(true);
    }
    expect(data.safeParse({ ...base, purpose: "vault" }).success).toBe(false);
  });

  it("the booking pages can read the booking with getStatus", () => {
    const proof = orders.getStatus.web?.proof as { purposes: readonly string[] };
    expect(proof.purposes).toEqual(
      expect.arrayContaining(["track", "pin_approve", "pay_link", "final_price", "late_cancel"]),
    );
  });
});

describe("a paid booking cancel goes through the late-cancel page (D-166 item 17)", () => {
  it("cancel may answer the late-cancel link instead of cancelling, kept from logs", () => {
    const def = orders.cancel;
    expect(keys(def.output)).toContain("cancelUrl");
    expect(def.sensitiveOutput).toContain("cancelUrl");
    expect(
      def.output.safeParse({
        cancelled: false,
        refundCents: 0,
        keptCents: 9750,
        cancelUrl: "https://heydovo.com/l/abc",
      }).success,
    ).toBe(true);
    // Our code texts the link; Meta Muse's connector never passes it on (D-169 L6).
    expect(def.note).toMatch(/mcp-connector-service drops `cancelUrl`/);
  });
});

describe("the final-price page (D-166 items 2, 3, 4 and 18)", () => {
  const view = {
    ref: sample.bookingRef,
    vendorName: "FixRight Plumbing",
    serviceName: "Leak repair",
    work: "Replaced the sink trap and supply line",
    totals: {
      itemsSubtotalCents: 18000,
      itemsTaxCents: 2340,
      feesTaxCents: 33,
      taxCents: 2373,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      totalCents: 20623,
    },
    approvedCents: 11017,
    extraCents: 9606,
    savedCard: { brand: "Visa", last4: "4242" },
    needsPin: true,
    revision: 1,
    state: "pending",
    summaryHash: sample.summaryHash,
  };

  it("getFinalQuote is the page's read, on the secure pages' entrypoint, by the link's booking", () => {
    const def = orders.getFinalQuote;
    expect(def.kind).toBe("read");
    expect(def.exposure).toBe("web-facing");
    expect(def.web?.entrypoint).toBe("SecurePagesApi");
    expect(def.web?.proof).toEqual({ kind: "link", purposes: ["final_price"] });
    expect(def.web?.supplied).toEqual(["refId", "userId"]);
    expect(keys(def.input)).toEqual(["refId", "userId"]);
    expect(def.output.safeParse(view).success).toBe(true);
  });

  it("its numbers add up: the extra is what the total passes the approved amount by", () => {
    const out = orders.getFinalQuote.output;
    expect(out.safeParse({ ...view, extraCents: 100 }).success).toBe(false);
    const within = { ...view, approvedCents: 30000, extraCents: 0, needsPin: false };
    expect(out.safeParse(within).success).toBe(true);
    // The PIN exactly when the price is higher and a saved card pays (a link payer pays the difference).
    expect(out.safeParse({ ...within, needsPin: true }).success).toBe(false);
    const { savedCard: _c, ...linkPayer } = view;
    expect(out.safeParse({ ...linkPayer, needsPin: false }).success).toBe(true);
    expect(out.safeParse({ ...linkPayer, needsPin: true }).success).toBe(false);
  });

  it("answerFinalQuote approves or declines on the page; a higher price on a card needs verifyPin", () => {
    const def = orders.answerFinalQuote;
    expect(def.kind).toBe("write");
    expect(def.idempotency).toBe("key");
    expect(def.web?.proof).toEqual({ kind: "link", purposes: ["final_price"] });
    expect(def.web?.supplied).toEqual(["refId", "userId"]);
    expect(def.web?.turnstile).toBe(true);
    expect(keys(def.input)).toEqual(["answer", "idempotencyKey", "refId", "summaryHash", "userId"]);
    expect(
      def.input.safeParse({
        refId: sample.bookingId,
        userId: sample.userId,
        summaryHash: sample.summaryHash,
        answer: "maybe",
        idempotencyKey: key,
      }).success,
    ).toBe(false);
    expect(def.errors).toEqual(
      expect.arrayContaining(["SUMMARY_CHANGED", "FORBIDDEN", "INVALID_TRANSITION", "NOT_FOUND"]),
    );
    expect(def.note).toMatch(/FORBIDDEN/);
    expect(keys(def.output)).toEqual(["next", "ref", "status"]);
    // Any answer is followed by "Done. Not you? Tap here" (D-079 item 2; D-169 M3).
    expect(def.note).toMatch(/Done\. Not you\? Tap here/);
    expect(def.note).toMatch(/consumeSecureLinks/);
  });
});

describe("getStatus carries what the booking pages show (D-125 item 2)", () => {
  it("the call-out, on the way and the final price, all optional", () => {
    const out = orders.getStatus.output;
    const base = {
      refType: "booking",
      refId: sample.bookingId,
      ref: sample.bookingRef,
      status: "ON_THE_WAY",
      vendorName: "FixRight Plumbing",
      timeline: [],
    };
    expect(out.safeParse(base).success).toBe(true);
    const booking = {
      serviceName: "Leak repair",
      slotStart: sample.time,
      slotEnd: sample.later,
      emergency: false,
      calloutFeeCents: 9500,
      setOffAt: sample.time,
      finalQuote: {
        totals: sample.totals,
        approvedCents: 3000,
        state: "declined",
        revision: 1,
      },
    };
    expect(out.parse({ ...base, booking })).toMatchObject({ booking });
    expect(
      out.safeParse({
        ...base,
        booking: { ...booking, finalQuote: { ...booking.finalQuote, revision: 3 } },
      }).success,
    ).toBe(false);
  });
});

describe("the booking templates (D-166 items 2, 14 and 18)", () => {
  const quote = {
    ref: sample.bookingRef,
    vendorName: "FixRight Plumbing",
    work: "Replaced the sink trap",
    priceCents: 18000,
    taxCents: 2373,
    serviceFeeCents: 250,
    totalCents: 20623,
    approvedCents: 11017,
    payment: { kind: "card" as const, brand: "Visa", last4: "4242" },
    revised: false,
    url: "https://heydovo.com/l/abc",
  };

  it("booking.started and booking.done exist and left the to-do list", () => {
    expect(TEMPLATES).toHaveProperty("booking.started");
    expect(TEMPLATES).toHaveProperty("booking.done");
    const todo = TEMPLATE_TODO.map((t) => t.key);
    expect(todo).not.toContain("booking.started");
    expect(todo).not.toContain("booking.done");
  });

  it("booking.final_quote points to the page in both languages, never asks for a reply", () => {
    for (const locale of ["en", "fr"] as const) {
      const out = render(TEMPLATES["booking.final_quote"], locale, quote);
      expect(out.text).toContain(quote.url);
      expect(out.rich?.buttons.map((b) => b.kind)).toEqual(["open_link"]);
    }
    const en = render(TEMPLATES["booking.final_quote"], "en", quote).text;
    expect(en).toMatch(/approve or decline/i);
    expect(en).toMatch(/PIN/);
    expect(en).not.toMatch(/Do you approve/);
  });

  it("names the PIN only when the price is higher and a saved card pays", () => {
    const within = { ...quote, approvedCents: 30000 };
    expect(render(TEMPLATES["booking.final_quote"], "en", within).text).not.toMatch(/PIN/);
    const link = { ...quote, payment: { kind: "link" as const } };
    const text = render(TEMPLATES["booking.final_quote"], "en", link).text;
    expect(text).not.toMatch(/PIN/);
    expect(text).toMatch(/secure link/);
  });

  it("reads well without the pro's description, which may be as long as their notes (D-169 L1)", () => {
    const { work: _w, ...noWork } = quote;
    for (const locale of ["en", "fr"] as const) {
      const out = render(TEMPLATES["booking.final_quote"], locale, noWork).text;
      expect(out).not.toMatch(/undefined|: \./);
    }
    expect(render(TEMPLATES["booking.final_quote"], "en", noWork).text).toMatch(
      /sent the final price for booking B\d+\. Price/,
    );
    const long = { ...quote, work: "x".repeat(500) };
    expect(TEMPLATES["booking.final_quote"].vars.safeParse(long).success).toBe(true);
    expect(
      TEMPLATES["booking.final_quote"].vars.safeParse({ ...quote, work: "x".repeat(501) }).success,
    ).toBe(false);
  });

  it("booking.done after an unanswered or declined price promises staff follow-up with the pro, not the customer (D-169 L7)", () => {
    const done = {
      ref: sample.bookingRef,
      vendorName: "FixRight Plumbing",
      chargedCents: 11017,
      payment: { kind: "link" as const },
      calloutOnly: true,
    };
    const en = render(TEMPLATES["booking.done"], "en", done).text;
    expect(en).toContain("Your pro's call-out has been charged");
    expect(en).toContain("Our team will follow up with your pro about the rest of the work.");
    expect(en).not.toMatch(/contact you/);
    const fr = render(TEMPLATES["booking.done"], "fr", done).text;
    expect(fr).not.toMatch(/vous contactera/);
    expect(fr).toMatch(/avec votre professionnel/);
  });

  it("refuses a total that does not add up", () => {
    expect(
      TEMPLATES["booking.final_quote"].vars.safeParse({ ...quote, totalCents: 1 }).success,
    ).toBe(false);
  });
});
