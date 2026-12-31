import { describe, expect, it } from "vitest";

import { notActedOn, onItsQueue } from "../src/events";

/** D-058: a PIN approval or a payment is taken only from its sender's private lane. */
describe("onItsQueue", () => {
  const inbox = "heydovo-staging-order-booking-service";
  const auth = `${inbox}-from-auth-security`;
  const wallet = `${inbox}-from-wallet`;
  const on = (queue: string, type: string) => onItsQueue(queue, { type });

  it("auth-security's and the wallet's events only on their own lane", () => {
    expect([
      on(auth, "pin.verified"),
      on(inbox, "pin.verified"),
      on(wallet, "pin.verified"),
    ]).toEqual([true, false, false]);
    for (const type of ["payment.succeeded", "payment.failed", "hold.created"]) {
      expect([on(wallet, type), on(inbox, type), on(auth, type)]).toEqual([true, false, false]);
    }
  });

  it("everything else only on the inbox, never on a lane", () => {
    for (const type of [
      "delivery.delivered",
      "messaging.opted_out",
      "user.closed",
      "dispute.resolved",
      "settings.changed",
    ]) {
      expect([on(inbox, type), on(auth, type), on(wallet, type)]).toEqual([true, false, false]);
    }
    expect(onItsQueue(inbox, null)).toBe(true);
    expect(on(inbox, "constructor")).toBe(true);
  });
});

describe("notActedOn", () => {
  it("drops what the contracts send this service but it does not act on, and nothing else", () => {
    for (const type of ["hold.captured", "hold.released", "settings.changed"]) {
      expect(notActedOn({ type })).toBe(type);
    }
    // Acted on, not sent to this service, unknown, or not an event: kept for the lane check.
    for (const body of [
      { type: "payment.succeeded" },
      { type: "pin.verified" },
      { type: "messaging.opted_out" },
      { type: "order.confirmed" },
      { type: "constructor" },
      { type: 3 },
      null,
    ]) {
      expect(notActedOn(body)).toBeUndefined();
    }
  });
});
