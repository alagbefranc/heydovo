import { BookingStatus, OrderStatus } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { canMove, MACHINES, move } from "../src/machine";
import type { MachineKind } from "../src/machine";

/**
 * Every allowed transition of docs/ALGORITHMS.md §5 (with the over-cap exits of §19), listed by
 * hand here so the table in src/machine.ts is checked against the doc, not against itself; every
 * other pair of states must be refused with INVALID_TRANSITION.
 */
const PRE_PAY = {
  DRAFT: ["SUMMARY_SHOWN", "EXPIRED", "CANCELLED"],
  SUMMARY_SHOWN: ["AWAITING_PAYMENT", "EXPIRED", "CANCELLED"],
  AWAITING_PAYMENT: ["CONFIRMED", "EXPIRED", "FAILED", "CANCELLED"],
  CONFIRMED: ["ACCEPTED", "DECLINED", "AUTO_CANCELLED", "CANCELLED"],
  ACCEPTED: ["PREPARING", "CANCELLED"],
};

const ALLOWED: Record<MachineKind, Record<string, string[]>> = {
  delivery: {
    ...PRE_PAY,
    PREPARING: ["READY", "CANCELLED"],
    READY: ["COURIER_ASSIGNED", "READY_FOR_PICKUP", "CANCELLED"],
    COURIER_ASSIGNED: ["PICKED_UP", "DELIVERY_FAILED", "CANCELLED"],
    PICKED_UP: ["DELIVERED", "DELIVERY_FAILED"],
    DELIVERED: ["COMPLETED"],
    // After the over-cap pickup choice the order continues on the pickup machine.
    READY_FOR_PICKUP: ["COLLECTED", "UNCLAIMED", "CANCELLED"],
    COLLECTED: ["COMPLETED"],
  },
  pickup: {
    ...PRE_PAY,
    PREPARING: ["READY_FOR_PICKUP", "CANCELLED"],
    READY_FOR_PICKUP: ["COLLECTED", "UNCLAIMED", "CANCELLED"],
    COLLECTED: ["COMPLETED"],
  },
  booking: {
    DRAFT: ["SUMMARY_SHOWN", "EXPIRED", "CANCELLED"],
    SUMMARY_SHOWN: ["AWAITING_PAYMENT", "EXPIRED", "CANCELLED"],
    AWAITING_PAYMENT: ["BOOKED", "EXPIRED", "FAILED", "CANCELLED"],
    BOOKED: ["ON_THE_WAY", "CANCELLED", "CANCELLED_LATE", "VENDOR_CANCELLED", "NO_SHOW"],
    ON_THE_WAY: ["STARTED", "CANCELLED_LATE", "VENDOR_CANCELLED", "NO_SHOW"],
    // D-166 items 5, 19, 21 (order-booking C): a decline goes back for the one revision; a wait
    // that ends with no price agreed and paid ends in DONE with the approved call-out alone.
    // No cancel once the work started (D-185): only a dispute.
    STARTED: ["FINAL_QUOTE_PENDING", "DONE"],
    FINAL_QUOTE_PENDING: ["FINAL_APPROVED", "STARTED", "DONE"],
    FINAL_APPROVED: ["DONE"],
    DONE: ["COMPLETED"],
  },
};

const STATES: Record<MachineKind, readonly string[]> = {
  delivery: OrderStatus.options,
  pickup: OrderStatus.options,
  booking: BookingStatus.options,
};

describe("state machines (§5)", () => {
  for (const kind of ["delivery", "pickup", "booking"] as const) {
    describe(kind, () => {
      it("the table is exactly the documented one", () => {
        expect(MACHINES[kind]).toEqual(ALLOWED[kind]);
      });

      for (const from of STATES[kind]) {
        for (const to of STATES[kind]) {
          const allowed = (ALLOWED[kind][from] ?? []).includes(to);
          it(`${from} → ${to} is ${allowed ? "allowed" : "refused"}`, () => {
            expect(canMove(kind, from, to)).toBe(allowed);
            if (allowed) expect(() => move(kind, from, to)).not.toThrow();
            else expect(() => move(kind, from, to)).toThrow(/INVALID_TRANSITION|could not/);
          });
        }
      }
    });
  }

  it("a refusal carries the INVALID_TRANSITION code", () => {
    try {
      move("pickup", "COMPLETED", "CANCELLED");
      expect.unreachable();
    } catch (error) {
      expect((error as { code: string }).code).toBe("INVALID_TRANSITION");
    }
  });

  it("the terminal states lead nowhere", () => {
    for (const s of ["COMPLETED", "EXPIRED", "FAILED", "DECLINED", "AUTO_CANCELLED", "CANCELLED"]) {
      expect(MACHINES.delivery[s]).toBeUndefined();
    }
  });
});
