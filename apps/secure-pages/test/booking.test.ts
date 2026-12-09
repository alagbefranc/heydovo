import { describe, expect, it } from "vitest";

import {
  bookingAction,
  declineConfirmBody,
  finalPriceOutcome,
  finalPriceView,
  formatSlot,
  lateCancelAmount,
} from "../src/lib/booking";
import { PAGE_FOR_PURPOSE, entryState } from "../src/lib/flow";
import { MESSAGES, fill } from "../src/lib/i18n";

const HASH = "a".repeat(64);
const OTHER = "b".repeat(64);

const quote = (over: { extraCents?: number; [k: string]: unknown } = {}) => ({
  state: "pending" as const,
  summaryHash: HASH,
  extraCents: 0,
  needsPin: false,
  approvedCents: 13843,
  totals: { totalCents: 13843 + (over.extraCents ?? 0) },
  ...over,
});

describe("the booking pages' purposes (D-166 items 17, 18)", () => {
  it("open their own pages", () => {
    expect(PAGE_FOR_PURPOSE.final_price).toBe("final_price");
    expect(PAGE_FOR_PURPOSE.late_cancel).toBe("late_cancel");
  });
  it("a final_price link opens whatever the PIN state (the customer can always decline, D-169 item 13)", () => {
    for (const pinState of ["ok", "locked", "reset_required", "not_set"] as const)
      expect(entryState({ purpose: "final_price", pinState }, true)).toBe("page");
  });
  it("a late_cancel link shows the lock states first, as the approve page (D-081 C14)", () => {
    expect(entryState({ purpose: "late_cancel", pinState: "locked" }, true)).toBe("locked");
    expect(entryState({ purpose: "late_cancel", pinState: "reset_required" }, true)).toBe(
      "reset_required",
    );
    expect(entryState({ purpose: "late_cancel", pinState: "ok" }, true)).toBe("page");
  });
});

describe("finalPriceView (golden rule 8, D-169 M2)", () => {
  it("offers the answer only for the pending price the link is bound to", () => {
    expect(finalPriceView(quote(), { summaryHash: HASH })).toBe("review");
    expect(finalPriceView(quote({ extraCents: 4520 }), { summaryHash: HASH })).toBe("review");
  });
  it("a link bound to another price says it was replaced, and offers nothing", () => {
    expect(finalPriceView(quote(), { summaryHash: OTHER })).toBe("replaced");
  });
  it("a link without a hash can't approve anything", () => {
    expect(finalPriceView(quote(), {})).toBe("not_approvable");
  });
  it("a price already answered says how", () => {
    expect(finalPriceView(quote({ state: "approved" }), { summaryHash: HASH })).toBe(
      "answered_approved",
    );
    expect(finalPriceView(quote({ state: "declined" }), { summaryHash: HASH })).toBe(
      "answered_declined",
    );
  });
  it("a price that needs the PIN is not approved here (bookings are link-only, D-184 item 2)", () => {
    expect(finalPriceView(quote({ extraCents: 100, needsPin: true }), { summaryHash: HASH })).toBe(
      "not_approvable",
    );
  });
  it("a link amount, when there is one, must be the difference shown", () => {
    expect(
      finalPriceView(quote({ extraCents: 4520 }), { summaryHash: HASH, amountCents: 4520 }),
    ).toBe("review");
    expect(
      finalPriceView(quote({ extraCents: 4520 }), { summaryHash: HASH, amountCents: 4519 }),
    ).toBe("not_approvable");
    expect(finalPriceView(quote(), { summaryHash: HASH, amountCents: 100 })).toBe("not_approvable");
  });
  it("refuses a total that is not what was approved plus the difference (review M2)", () => {
    // Lower than approved: order-booking refuses it today and would charge the approved amount.
    expect(finalPriceView(quote({ totals: { totalCents: 12000 } }), { summaryHash: HASH })).toBe(
      "not_approvable",
    );
    expect(
      finalPriceView(quote({ extraCents: 4520, totals: { totalCents: 18000 } }), {
        summaryHash: HASH,
      }),
    ).toBe("not_approvable");
  });
});

describe("finalPriceOutcome", () => {
  it("approved within what was approved: done", () => {
    expect(finalPriceOutcome("approve", "none", 1)).toBe("approved");
  });
  it("approved higher: pay the difference from Dovo's text", () => {
    expect(finalPriceOutcome("approve", "pay_link_texted", 1)).toBe("pay_difference");
  });
  it("a first decline may be revised once; a second ends with the call-out (D-166 item 21)", () => {
    expect(finalPriceOutcome("decline", "none", 1)).toBe("declined_revisable");
    expect(finalPriceOutcome("decline", "none", 2)).toBe("declined_final");
  });
});

describe('declineConfirmBody (the owner, 2026-12-08: "yes ask are you sure")', () => {
  it("on a first price, says the pro can send one revised price", () => {
    expect(declineConfirmBody(1)).toBe("finalDeclineConfirmRevisable");
    expect(MESSAGES.en.finalDeclineConfirmRevisable).toBe(
      "The pro can send you one revised price.",
    );
  });
  it("on a revised price, says it ends the job and only the approved amount is charged", () => {
    expect(declineConfirmBody(2)).toBe("finalDeclineConfirmFinal");
    expect(fill(MESSAGES.en.finalDeclineConfirmFinal, { approved: "$138.43" })).toBe(
      "This ends the job. Only the $138.43 you already approved is charged.",
    );
    expect(fill(MESSAGES.fr.finalDeclineConfirmFinal, { approved: "138,43 $" })).toContain(
      "138,43 $",
    );
  });
  it("asks with a yes and a way back, in English and French", () => {
    expect(MESSAGES.en.finalDeclineConfirmTitle).toBe("Are you sure?");
    expect(MESSAGES.en.finalDeclineConfirmYes).toBe("Yes, decline");
    expect(MESSAGES.en.finalDeclineConfirmBack).toBe("Go back");
    expect(MESSAGES.fr.finalDeclineConfirmYes).toBe("Oui, refuser");
  });
});

describe("lateCancelAmount (golden rule 8 for a cancel that keeps money, D-184 item 8)", () => {
  const booking = {
    refType: "booking",
    status: "BOOKED",
    totals: { totalCents: 13560 },
  };
  it("is the booking's whole total, only while it can still be cancelled", () => {
    expect(lateCancelAmount(booking, 13560)).toBe(13560);
    expect(lateCancelAmount({ ...booking, status: "ON_THE_WAY" }, 13560)).toBe(13560);
  });
  it.each([
    ["another amount", booking, 13559],
    ["no amount", booking, undefined],
    ["no totals", { refType: "booking", status: "BOOKED" }, 13560],
    ["started", { ...booking, status: "STARTED" }, 13560],
    ["cancelled", { ...booking, status: "CANCELLED_LATE" }, 13560],
    ["an order", { ...booking, refType: "order" }, 13560],
  ])("refuses %s", (_, view, amount) => {
    expect(lateCancelAmount(view, amount)).toBeNull();
  });
});

describe("bookingAction (the owner, 2026-12-08: no cancel once the service is rendered)", () => {
  it("offers cancel only before the work starts", () => {
    expect(bookingAction("BOOKED")).toBe("cancel");
    expect(bookingAction("ON_THE_WAY")).toBe("cancel");
  });
  it.each([
    "STARTED",
    "FINAL_QUOTE_PENDING",
    "FINAL_APPROVED",
    "DONE",
    "COMPLETED",
    "NO_SHOW",
    "CANCELLED_LATE",
  ])("%s: report a problem (the dispute path), never cancel", (status) => {
    expect(bookingAction(status)).toBe("report");
  });
  it.each(["CANCELLED", "VENDOR_CANCELLED", "EXPIRED", "FAILED"])(
    "%s: nothing to offer",
    (status) => {
      expect(bookingAction(status)).toBeNull();
    },
  );
});

describe("formatSlot", () => {
  // The browser's zone, pinned here to Toronto (as test/vault.test.ts) so the range is exact.
  const inToronto = (run: () => void) => {
    const before = process.env["TZ"];
    process.env["TZ"] = "America/Toronto";
    try {
      run();
    } finally {
      if (before === undefined) delete process.env["TZ"];
      else process.env["TZ"] = before;
    }
  };
  it("gives the day and the whole time range in the browser's time zone", () => {
    inToronto(() => {
      const text = formatSlot("2026-12-09T14:00:00Z", "2026-12-09T16:00:00Z", "en");
      expect(text.replace(/\s/g, " ")).toBe("Wed, Dec 9, 9:00–11:00 a.m.");
    });
  });
  it("speaks French on a French page", () => {
    inToronto(() => {
      const text = formatSlot("2026-12-09T14:00:00Z", "2026-12-09T16:00:00Z", "fr");
      expect(text.replace(/\s/g, " ")).toBe("mer. 9 déc., 9 h 00 – 11 h 00");
    });
  });
});
