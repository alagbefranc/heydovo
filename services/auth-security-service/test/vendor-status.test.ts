import type { VendorStatus } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import {
  applyVendorStatusEvent as applyAt,
  HELD_STATUSES,
  MAX_FUTURE_MS,
} from "../src/vendor-status";
import type { VendorStatusRow } from "../src/vendor-status";
import { NOW } from "./helpers";

const vendorId = uuidv7();
const applyVendorStatusEvent = (
  current: Parameters<typeof applyAt>[0],
  e: Parameters<typeof applyAt>[1],
) => applyAt(current, e, NOW + 3_600_000);
const at = (offsetS: number) => new Date(NOW + offsetS * 1000);
const row = (status: VendorStatus, offsetS = 0): VendorStatusRow => ({
  vendorId,
  status,
  statusAt: at(offsetS),
  eventId: uuidv7(),
});
const event = (status: VendorStatus, offsetS = 0, eventId = uuidv7()) => ({
  eventId,
  occurredAt: at(offsetS),
  vendorId,
  status,
});

describe("applyVendorStatusEvent (D-084 item 5)", () => {
  it("fills an unknown vendor from its first event, vendor.applied included", () => {
    const e = event("applied");
    expect(applyVendorStatusEvent(undefined, e)).toEqual({
      vendorId,
      status: "applied",
      statusAt: e.occurredAt,
      eventId: e.eventId,
    });
  });

  it("applies a newer event", () => {
    expect(applyVendorStatusEvent(row("applied"), event("approved", 10))?.status).toBe("approved");
    expect(applyVendorStatusEvent(row("approved"), event("paused", 10))?.status).toBe("paused");
    expect(applyVendorStatusEvent(row("paused"), event("approved", 10))?.status).toBe("approved");
  });

  it("never lets a late approved overwrite a later pause, rejection or closing", () => {
    for (const held of ["paused", "rejected", "closed"] as const) {
      expect(applyVendorStatusEvent(row(held, 10), event("approved", 5))).toBeUndefined();
    }
  });

  it("ignores every older event, whatever its status", () => {
    expect(applyVendorStatusEvent(row("approved", 10), event("closed", 5))).toBeUndefined();
  });

  it("at the same instant never moves back from a held status", () => {
    for (const held of HELD_STATUSES) {
      for (const other of ["applied", "under_review", "approved"] as const) {
        expect(applyVendorStatusEvent(row(held), event(other))).toBeUndefined();
      }
    }
    expect(applyVendorStatusEvent(row("closed"), event("paused"))).toBeUndefined();
  });

  it("at the same instant lets the more restrictive status win", () => {
    expect(applyVendorStatusEvent(row("approved"), event("paused"))?.status).toBe("paused");
    expect(applyVendorStatusEvent(row("paused"), event("closed"))?.status).toBe("closed");
    expect(applyVendorStatusEvent(row("under_review"), event("approved"))).toBeUndefined();
  });

  it("treats the same event again as a no-op", () => {
    const current = row("approved");
    expect(applyVendorStatusEvent(current, event("paused", 10, current.eventId))).toBeUndefined();
  });

  it("refuses an event for another vendor or with an unreadable time", () => {
    expect(
      applyVendorStatusEvent(row("approved"), { ...event("closed", 10), vendorId: uuidv7() }),
    ).toBeUndefined();
    expect(
      applyVendorStatusEvent(row("approved"), { ...event("closed"), occurredAt: new Date("x") }),
    ).toBeUndefined();
    expect(
      applyVendorStatusEvent(undefined, { ...event("closed"), occurredAt: new Date("x") }),
    ).toBeUndefined();
  });

  it("ignores an event dated more than 5 minutes in the future, so it cannot pin a status", () => {
    expect(MAX_FUTURE_MS).toBe(5 * 60_000);
    const now = NOW;
    const future = { ...event("closed"), occurredAt: new Date(now + MAX_FUTURE_MS + 1) };
    expect(applyAt(undefined, future, now)).toBeUndefined();
    expect(applyAt(row("approved"), future, now)).toBeUndefined();
    const nearFuture = { ...event("paused"), occurredAt: new Date(now + MAX_FUTURE_MS) };
    expect(applyAt(row("approved"), nearFuture, now)?.status).toBe("paused");
  });
});
