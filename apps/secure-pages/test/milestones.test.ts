import { describe, expect, it } from "vitest";

import { milestones, trackHeadline } from "../src/lib/milestones";

const at = (m: number) => `2026-12-06T13:${String(m).padStart(2, "0")}:00Z`;
const tl = (...s: string[]) => s.map((status, i) => ({ status, at: at(i) }));

describe("milestones", () => {
  it("folds a delivered order's twelve statuses into four customer steps, all reached", () => {
    const m = milestones({
      status: "COMPLETED",
      fulfilment: "delivery",
      timeline: tl(
        "DRAFT",
        "SUMMARY_SHOWN",
        "AWAITING_PAYMENT",
        "CONFIRMED",
        "ACCEPTED",
        "PREPARING",
        "READY",
        "COURIER_ASSIGNED",
        "PICKED_UP",
        "DELIVERED",
        "COMPLETED",
      ),
    });
    expect(m.steps.map((s) => s.key)).toEqual(["paid", "preparing", "onTheWay", "delivered"]);
    expect(m.current).toBe(3);
    expect(m.finished).toBe(true);
    // Each step's time is the first status that reached it; the end is the delivery itself.
    expect(m.steps.map((s) => s.at)).toEqual([at(3), at(4), at(7), at(9)]);
    expect(m.ended).toBeUndefined();
  });

  it("marks the step in progress and leaves the later ones without a time", () => {
    const m = milestones({
      status: "PREPARING",
      fulfilment: "delivery",
      timeline: tl("CONFIRMED", "ACCEPTED", "PREPARING"),
    });
    expect(m.current).toBe(1);
    expect(m.finished).toBe(false);
    expect(m.steps[2]?.at).toBeUndefined();
  });

  it("counts a skipped step as passed (a courier picked it up with no store update)", () => {
    const m = milestones({
      status: "PICKED_UP",
      fulfilment: "delivery",
      timeline: tl("CONFIRMED", "PICKED_UP"),
    });
    expect(m.current).toBe(2);
    expect(m.steps[1]?.at).toBeUndefined();
  });

  it("uses the pickup steps for a pickup order", () => {
    const m = milestones({
      status: "READY_FOR_PICKUP",
      fulfilment: "pickup",
      timeline: tl("CONFIRMED", "READY_FOR_PICKUP"),
    });
    expect(m.steps.map((s) => s.key)).toEqual(["paid", "preparing", "readyForPickup", "pickedUp"]);
    expect(m.current).toBe(2);
  });

  it("uses the booking steps for a trades booking", () => {
    const m = milestones({
      status: "FINAL_QUOTE_PENDING",
      timeline: tl("BOOKED", "ON_THE_WAY", "STARTED", "FINAL_QUOTE_PENDING"),
    });
    expect(m.steps.map((s) => s.key)).toEqual(["booked", "onTheWay", "working", "done"]);
    expect(m.current).toBe(2);
  });

  it("keeps the steps reached and names the ending when an order stops", () => {
    const m = milestones({
      status: "CANCELLED",
      fulfilment: "delivery",
      timeline: tl("CONFIRMED", "ACCEPTED", "CANCELLED"),
    });
    expect(m.ended).toEqual({ status: "CANCELLED", at: at(2) });
    expect(m.current).toBe(1);
    expect(m.finished).toBe(false);
  });

  it("has nothing reached before payment", () => {
    const m = milestones({
      status: "AWAITING_PAYMENT",
      fulfilment: "delivery",
      timeline: tl("DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT"),
    });
    expect(m.current).toBe(-1);
  });
});

describe("trackHeadline", () => {
  const base = { fulfilment: "delivery", etaAt: at(30), courierTrackingUrl: "https://x" };

  it("says when it arrived and hides the ETA and courier link once delivered", () => {
    const h = trackHeadline({
      ...base,
      refType: "order",
      status: "COMPLETED",
      timeline: tl("CONFIRMED", "DELIVERED", "COMPLETED"),
    });
    expect(h).toEqual({ kind: "at", key: "delivered", at: at(1), live: false });
  });

  it("names the step and stays live while on the way", () => {
    const h = trackHeadline({
      ...base,
      refType: "order",
      status: "PICKED_UP",
      timeline: tl("CONFIRMED", "PICKED_UP"),
    });
    expect(h).toEqual({ kind: "step", key: "onTheWay", live: true });
  });

  it("names how it ended and is not live", () => {
    const h = trackHeadline({
      ...base,
      refType: "order",
      status: "DELIVERY_FAILED",
      timeline: tl("CONFIRMED", "PICKED_UP", "DELIVERY_FAILED"),
    });
    expect(h).toEqual({ kind: "status", status: "DELIVERY_FAILED", live: false });
  });

  it("tells the customer a final price waits for them", () => {
    const h = trackHeadline({
      refType: "booking",
      status: "FINAL_QUOTE_PENDING",
      timeline: tl("BOOKED", "STARTED", "FINAL_QUOTE_PENDING"),
    });
    expect(h).toEqual({ kind: "status", status: "FINAL_QUOTE_PENDING", live: true });
  });

  it("falls back to the status before payment", () => {
    const h = trackHeadline({
      ...base,
      refType: "order",
      status: "AWAITING_PAYMENT",
      timeline: [],
    });
    expect(h).toEqual({ kind: "status", status: "AWAITING_PAYMENT", live: true });
  });
});

describe("milestones by type", () => {
  it("uses the booking steps from refType, and ends a booking with how it ended", () => {
    const m = milestones({
      refType: "booking",
      status: "NO_SHOW",
      timeline: tl("BOOKED", "NO_SHOW"),
    });
    expect(m.steps[0]?.key).toBe("booked");
    expect(m.ended?.status).toBe("NO_SHOW");
  });

  it("finishes a pickup order once collected", () => {
    const m = milestones({
      refType: "order",
      status: "COLLECTED",
      fulfilment: "pickup",
      timeline: tl("CONFIRMED", "READY_FOR_PICKUP", "COLLECTED"),
    });
    expect(m.finished).toBe(true);
  });
});
