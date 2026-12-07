import { describe, expect, it } from "vitest";

import {
  courierForward,
  courierLink,
  milestones,
  trackHeadline,
  trackKind,
  trackScreen,
} from "../src/lib/milestones";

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

const UBER = "https://direct-order.uber.com/orders/abc?ps=1";

const FLOW = ["CONFIRMED", "ACCEPTED", "PREPARING", "READY", "COURIER_ASSIGNED", "PICKED_UP"];
const upTo = (status: string) =>
  FLOW.includes(status) ? FLOW.slice(0, FLOW.indexOf(status) + 1) : [...FLOW, status];

/** A delivery order at `status`, with the courier's page `url` (null: none). */
function delivery(status: string, url: string | null = UBER, extra: object = {}) {
  return {
    refType: "order",
    status,
    fulfilment: "delivery",
    courierTrackingUrl: url ?? undefined,
    timeline: tl(...upTo(status)),
    ...extra,
  };
}

describe("trackKind", () => {
  it("is the plan the page shows: refType first, then the fulfilment", () => {
    expect(trackKind({ refType: "booking", status: "BOOKED", timeline: [] })).toBe("booking");
    expect(
      trackKind({ refType: "order", status: "READY", fulfilment: "pickup", timeline: [] }),
    ).toBe("pickup");
    expect(trackKind({ refType: "order", status: "READY", timeline: [] })).toBe("delivery");
    // Without refType, a booking-only status still says booking (the same fallback as the steps).
    expect(trackKind({ status: "ON_THE_WAY", timeline: [] })).toBe("booking");
  });
});

describe("courierForward (D-153: the short link forwards while the courier has the order)", () => {
  it("forwards a delivery order on its way (courier assigned or picked up) to its listed page", () => {
    expect(courierForward(delivery("PICKED_UP"))).toBe(UBER);
    // The link is texted on delivery.picked_up, which order-booking records as a separate consumer:
    // a prompt tap can still read COURIER_ASSIGNED, the same "On the way" step on our page.
    expect(courierForward(delivery("COURIER_ASSIGNED"))).toBe(UBER);
    // Uber Eats is not Hey Dovo's courier (owner, 2026-12-07): not listed, so never forwarded.
    expect(
      courierForward(delivery("PICKED_UP", "https://www.ubereats.com/orders/x")),
    ).toBeUndefined();
  });

  it.each([
    "CONFIRMED",
    "ACCEPTED",
    "PREPARING",
    "READY",
    "DELIVERED",
    "COMPLETED",
    "DELIVERY_FAILED",
    "CANCELLED",
    "EXPIRED",
    "FAILED",
  ])("shows our own page at %s (not on its way)", (status) => {
    expect(courierForward(delivery(status))).toBeUndefined();
  });

  it.each([
    ["an unlisted host", "https://evil.example/track"],
    ["a lookalike suffix", "https://direct-order.uber.com.evil.example/x"],
    ["plain http", "http://direct-order.uber.com/x"],
    ["a user name", "https://a@direct-order.uber.com/x"],
    ["another port", "https://direct-order.uber.com:8443/x"],
    ["a javascript: URL", "javascript:alert(1)"],
    ["no URL", null],
  ])("never forwards to %s", (_what, url) => {
    expect(courierForward(delivery("PICKED_UP", url))).toBeUndefined();
  });

  it("forwards an order view without a fulfilment by its status (courier statuses are delivery-only)", () => {
    expect(courierForward({ ...delivery("PICKED_UP"), fulfilment: undefined })).toBe(UBER);
  });

  it("never forwards a pickup order or a booking, whatever URL they carry", () => {
    expect(courierForward(delivery("PICKED_UP", UBER, { fulfilment: "pickup" }))).toBeUndefined();
    expect(courierForward(delivery("PICKED_UP", UBER, { refType: "booking" }))).toBeUndefined();
  });
});

describe("courierLink (the 'Follow the courier' link)", () => {
  it("shows a listed tracking page while a delivery is live", () => {
    expect(courierLink(delivery("COURIER_ASSIGNED"))).toBe(UBER);
    expect(courierLink(delivery("PICKED_UP"))).toBe(UBER);
  });

  it("hides an unlisted or malformed URL, which the contract alone would let through", () => {
    expect(courierLink(delivery("PICKED_UP", "https://evil.example/track"))).toBeUndefined();
    expect(
      courierLink(delivery("PICKED_UP", "https://a:b@direct-order.uber.com/x")),
    ).toBeUndefined();
    expect(courierLink(delivery("PICKED_UP", null))).toBeUndefined();
  });

  it("hides it once the order is no longer live, and for pickups and bookings", () => {
    expect(courierLink(delivery("DELIVERED"))).toBeUndefined();
    expect(courierLink(delivery("DELIVERY_FAILED"))).toBeUndefined();
    expect(courierLink(delivery("READY", UBER, { fulfilment: "pickup" }))).toBeUndefined();
    expect(courierLink(delivery("ON_THE_WAY", UBER, { refType: "booking" }))).toBeUndefined();
  });
});

describe("trackScreen (the title and the sketch)", () => {
  it("calls a booking a booking (its tools sketch is not drawn yet, so the bag stays)", () => {
    expect(
      trackScreen({
        refType: "booking",
        status: "ON_THE_WAY",
        timeline: tl("BOOKED", "ON_THE_WAY"),
      }),
    ).toEqual({ title: "trackTitleBooking", art: "bag" });
    expect(
      trackScreen({ refType: "booking", status: "DONE", timeline: tl("BOOKED", "DONE") }),
    ).toEqual({
      title: "trackTitleBooking",
      art: "bag",
    });
  });

  it("keeps the order title and the bag for deliveries and pickups", () => {
    expect(trackScreen(delivery("PREPARING"))).toEqual({ title: "trackTitle", art: "bag" });
    expect(trackScreen(delivery("DELIVERED"))).toEqual({ title: "trackTitle", art: "bag" });
    expect(trackScreen(delivery("READY", null, { fulfilment: "pickup" }))).toEqual({
      title: "trackTitle",
      art: "bag",
    });
  });

  it("shows the closed sign once it stopped, an order or a booking", () => {
    expect(trackScreen(delivery("CANCELLED"))).toEqual({ title: "trackTitle", art: "closed" });
    expect(
      trackScreen({ refType: "booking", status: "NO_SHOW", timeline: tl("BOOKED", "NO_SHOW") }),
    ).toEqual({ title: "trackTitleBooking", art: "closed" });
  });
});
