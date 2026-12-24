import { authSecurityEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { confirmPaid } from "../src/bookings";
import { Config } from "../src/config";
import { HOLD_CANCEL_AFTER_MS } from "../src/deadline";
import { checkEnv } from "../src/lib/env";
import wrangler from "../wrangler.jsonc?raw";
import { LEASE_MS } from "../src/lease";
import { ERASE_AFTER_DAYS } from "../src/privacy";
import type { Store } from "../src/store";
import {
  APPROVAL,
  bookingDraft,
  confirmed,
  draft,
  key,
  meta,
  MINUTE,
  must,
  refusal,
  SLOT,
  setup,
  USER,
} from "./helpers";
import type { DraftOut, T } from "./helpers";

/**
 * Order-booking A, a booking's lifecycle safety (Task 3 PR 4; D-166, D-171 F1/F8, D-173): the slot
 * held per YES and checked again before BOOKED, released only under the booking's lock, money for
 * an ended booking given back, the free cancel, D-165's hold deadline, erasure, and `pin.verified`
 * acted on only for its own purpose.
 */
const SWEEP = "00000000-0000-7000-8000-000000000099";
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const booking = (t: T, id: string) => must(t.memory.state.bookings.find((b) => b.id === id));
const yes = (d: DraftOut) => ({
  draftId: d.draftId,
  summaryHash: d.summaryHash,
  idempotencyKey: key("yes"),
});
const pay = (t: T, d: DraftOut, amountCents = d.totals.totalCents) =>
  t.deliver(walletPaymentsEvents["payment.succeeded"], {
    userId: USER,
    refType: "booking",
    refId: d.draftId,
    amountCents,
    method: "link",
  });
const refunds = (t: T) => t.calls(t.fakes.wallet, "refund");
const holds = (t: T) => t.calls(t.fakes.vendors, "holdSlot");
const releases = (t: T) => t.calls(t.fakes.vendors, "releaseSlot");

async function awaiting(t: T, slot = SLOT): Promise<DraftOut> {
  const d = await bookingDraft(t, slot);
  await t.h.requestBookingConfirmation(yes(d), meta());
  return d;
}

async function booked(t: T, slot = SLOT): Promise<DraftOut> {
  const d = await awaiting(t, slot);
  await pay(t, d);
  expect(booking(t, d.draftId).status).toBe("BOOKED");
  return d;
}

const cancel = (t: T, d: DraftOut, by: string, confirm: boolean) =>
  t.h.cancel(
    { refId: d.draftId, by, reason: "plans changed", confirm, idempotencyKey: key("cancel") },
    meta(),
  );
const held = (d: DraftOut) => ({
  holdId: "00000000-0000-7000-8000-0000000000f8",
  userId: USER,
  refType: "booking" as const,
  refId: d.draftId,
  amountCents: d.totals.totalCents,
});
const logs = (t: T) => t.lines.map((l) => JSON.parse(l) as Record<string, unknown>);
const coded = (t: T, code: string) => logs(t).filter((l) => l["code"] === code);
const messages = (t: T, message: string) => logs(t).filter((l) => l["message"] === message);
const lastReason = (t: T, id: string) =>
  t.memory.state.statusEvents.filter((e) => e.refId === id).at(-1)?.reason;
const far = (t: T) => ({
  startsAt: new Date(t.now() + 10 * DAY).toISOString(),
  endsAt: new Date(t.now() + 10 * DAY + 2 * HOUR).toISOString(),
});
const closeUser = (t: T) =>
  t.deliver(userServiceEvents["user.closed"], {
    userId: USER,
    mode: "delete",
    closedAt: new Date(t.now()).toISOString(),
    erasureDueAt: new Date(t.now() + 30 * DAY).toISOString(),
  });

/** Runs `act` once, right after the transaction that read this booking's status events. */
function actBetweenReadAndLock(t: T, bookingId: string, act: () => Promise<unknown>) {
  const inner = t.deps.store;
  let armed = true;
  (t.deps as { store: Store }).store = {
    tx: async (actor, work, access) => {
      const seen = { read: false };
      const out = await inner.tx(
        actor,
        (tx) =>
          work({
            ...tx,
            statusEvents: (refType, refId) => {
              if (refId === bookingId) seen.read = true;
              return tx.statusEvents(refType, refId);
            },
          }),
        access,
      );
      if (armed && seen.read) {
        armed = false;
        await act();
      }
      return out;
    },
  };
}

/** Runs `act` as vendor-service is asked for the slot, just before it holds it. */
function onHold(t: T, act: () => unknown, lost = false) {
  const stub = t.fakes.vendors.stub as unknown as Record<
    string,
    (input: unknown, m: unknown) => Promise<unknown>
  >;
  const real = must(stub["holdSlot"]);
  stub["holdSlot"] = async (input, m) => {
    await act();
    const held = await real(input, m);
    if (lost) throw new Error("connection lost");
    return held;
  };
}

describe("the slot held per YES (PR #133 review F1)", () => {
  it("each YES holds under its own key, so a second YES extends the hold instead of replaying it", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    t.control.linkRefusal = "UNAVAILABLE";
    expect((await refusal(t.h.requestBookingConfirmation(yes(d), meta()))).code).toBe(
      "UNAVAILABLE",
    );
    t.control.linkRefusal = undefined;
    // The wallet's UNAVAILABLE is an unknown outcome: the link's mint lease runs to its end first.
    t.advance(LEASE_MS);
    await t.h.requestBookingConfirmation(yes(d), meta());
    const keys = holds(t).map((h) => h["idempotencyKey"]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).not.toBe(keys[1]);
    expect(holds(t).every((h) => h["bookingId"] === d.draftId)).toBe(true);
    // The slot the booking holds is kept with it.
    expect(booking(t, d.draftId)).toMatchObject({
      status: "AWAITING_PAYMENT",
      slotId: t.control.slotId,
    });
  });

  it("a YES whose link fails keeps the slot it held on the booking, so the expiry frees it (PR #136 review F13)", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    t.control.linkRefusal = "UNAVAILABLE";
    await refusal(t.h.requestBookingConfirmation(yes(d), meta()));
    expect(booking(t, d.draftId)).toMatchObject({
      status: "SUMMARY_SHOWN",
      slotId: t.control.slotId,
    });
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(releases(t)).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
  });
});

describe("the slot released after the booking ends (F8; PR #136 review F14, F15)", () => {
  it("the sweep's EXPIRED frees the slot, naming the booking, under a key of its own each attempt", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(releases(t)).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
    const releaseKey = String(releases(t)[0]?.["idempotencyKey"]);
    expect(releaseKey.startsWith(`${d.draftId}:release:`)).toBe(true);
    expect(releaseKey.length).toBeGreaterThan(`${d.draftId}:release:`.length);
  });

  it("NOT_FOUND (the slot is no longer this booking's) is benign: it expires, nothing logged", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.releaseRefusal = "NOT_FOUND";
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(messages(t, "slot release failed")).toEqual([]);
  });

  it("vendor-service down: EXPIRED all the same (the hold lapses by itself), the failure logged", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.releaseRefusal = "UNAVAILABLE";
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(messages(t, "slot release failed")).toEqual([
      expect.objectContaining({ level: "warn", bookingId: d.draftId }),
    ]);
  });

  it("a YES whose link can no longer be made (LINK_EXPIRED): EXPIRED and the slot freed", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    t.control.linkRefusal = "LINK_EXPIRED";
    t.control.releaseRefusal = "UNAVAILABLE";
    expect((await refusal(t.h.requestBookingConfirmation(yes(d), meta()))).code).toBe(
      "SUMMARY_CHANGED",
    );
    // The state change does not wait on vendor-service.
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(releases(t).length).toBeGreaterThan(0);
    expect(
      releases(t).every((r) => r["slotId"] === t.control.slotId && r["bookingId"] === d.draftId),
    ).toBe(true);
  });

  it("vendor-service down at a cancel (N1): the cancel commits, the failed release is logged", async () => {
    const t = setup();
    const d = await booked(t);
    t.control.releaseRefusal = "UNAVAILABLE";
    expect(await cancel(t, d, "user", true)).toMatchObject({ cancelled: true });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(t.events("booking.cancelled")).toHaveLength(1);
    expect(refunds(t)).toHaveLength(1);
    // Asked (the client's same-key retry included), each naming the slot and the booking.
    expect(releases(t).length).toBeGreaterThan(0);
    expect(
      releases(t).every((r) => r["slotId"] === t.control.slotId && r["bookingId"] === d.draftId),
    ).toBe(true);
    expect(messages(t, "slot release failed")).toEqual([
      expect.objectContaining({ level: "warn", bookingId: d.draftId }),
    ]);
  });

  it("a cancel releases the slot after its commit, under a key of its own (N1)", async () => {
    const t = setup();
    const d = await booked(t);
    const seen: string[] = [];
    const vendors = t.deps.clients.vendors as unknown as {
      releaseSlot: (...a: unknown[]) => unknown;
    };
    const inner = vendors.releaseSlot.bind(vendors);
    vendors.releaseSlot = (...a: unknown[]) => {
      seen.push(booking(t, d.draftId).status, String(t.events("booking.cancelled").length));
      return inner(...a);
    };
    await cancel(t, d, "user", true);
    // Committed (CANCELLED, its event in the outbox) before vendor-service was asked.
    expect(seen).toEqual(["CANCELLED", "1"]);
    expect(releases(t)).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
    expect(String(releases(t)[0]?.["idempotencyKey"]).startsWith(`${d.draftId}:release:`)).toBe(
      true,
    );
    expect(messages(t, "slot release failed")).toEqual([]);
  });
});

describe("the slot checked before BOOKED; a paid booking survives a vendor-service outage (PR #136 review F1, F9)", () => {
  it("still the booking's: BOOKED, after a fresh check under a new key", async () => {
    const t = setup();
    const d = await awaiting(t);
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(holds(t)).toHaveLength(2);
    expect(holds(t)[1]).toMatchObject({ bookingId: d.draftId });
    expect(holds(t)[1]?.["idempotencyKey"]).not.toBe(holds(t)[0]?.["idempotencyKey"]);
    expect(t.events("booking.confirmed")).toHaveLength(1);
    expect(booking(t, d.draftId).settlements).toEqual([
      expect.objectContaining({ key: `${d.draftId}:paid`, kind: "slot_check", done: true }),
    ]);
  });

  for (const code of ["SLOT_TAKEN", "VENDOR_CLOSED", "NOT_FOUND"]) {
    it(`no longer held (${code}): never BOOKED; cancelled, the whole payment back, the customer told`, async () => {
      const t = setup();
      const d = await awaiting(t);
      t.control.holdRefusal = code;
      await pay(t, d);
      expect(booking(t, d.draftId).status).toBe("CANCELLED");
      expect(t.events("booking.confirmed")).toHaveLength(0);
      expect(refunds(t)).toEqual([
        expect.objectContaining({
          refType: "booking",
          refId: d.draftId,
          amountCents: d.totals.totalCents,
          reasonKind: "auto_cancelled",
        }),
      ]);
      expect(t.events("booking.cancelled").map((e) => e.data)).toEqual([
        expect.objectContaining({
          bookingId: d.draftId,
          by: "system",
          refundCents: d.totals.totalCents,
          late: false,
        }),
      ]);
      expect(lastReason(t, d.draftId)).toBe("slot_unavailable");
      // Its hold.created after: given back once, not twice.
      await t.deliver(walletPaymentsEvents["hold.created"], held(d));
      expect(refunds(t)).toHaveLength(1);
    });
  }

  for (const code of ["UNAVAILABLE", "VALIDATION_FAILED"]) {
    it(`${code} at payment: the payment kept as paid-but-unchecked, never expired; the sweep books it once vendor-service answers`, async () => {
      const t = setup();
      const d = await awaiting(t);
      t.control.holdRefusal = code;
      // The event is taken (not retried): the payment is recorded first.
      await pay(t, d);
      expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
      expect(booking(t, d.draftId).settlements).toEqual([
        {
          key: `${d.draftId}:paid`,
          kind: "slot_check",
          amountCents: d.totals.totalCents,
          paidAt: new Date(t.now()).toISOString(),
        },
      ]);
      expect(refunds(t)).toHaveLength(0);
      // Past its payment's expiry, vendor-service still failing: kept, never EXPIRED.
      t.advance(31 * MINUTE);
      await t.h.runDue(SWEEP);
      expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
      expect(refunds(t)).toHaveLength(0);
      // The other of the payment's two events adds nothing.
      await t.deliver(walletPaymentsEvents["hold.created"], held(d));
      expect(booking(t, d.draftId).settlements).toHaveLength(1);
      t.control.holdRefusal = undefined;
      await t.h.runDue(SWEEP);
      expect(booking(t, d.draftId).status).toBe("BOOKED");
      expect(t.events("booking.confirmed")).toHaveLength(1);
      expect(refunds(t)).toHaveLength(0);
      const before = holds(t).length;
      await t.h.runDue(SWEEP);
      expect(holds(t)).toHaveLength(before);
    });
  }

  it("asked with no transaction open, so a slow vendor-service holds no database connection (D-239)", async () => {
    const t = setup();
    const d = await awaiting(t);
    const { store } = t.deps;
    let open = 0;
    (t.deps as { store: Store }).store = {
      tx: async (actor, work, access) => {
        open += 1;
        try {
          return await store.tx(actor, work, access);
        } finally {
          open -= 1;
        }
      },
    };
    const during: number[] = [];
    onHold(t, () => {
      during.push(open);
    });
    await pay(t, d);
    expect(during).toEqual([0]);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
  });

  it("cancelled while vendor-service is asked: the money back once, never BOOKED, and the slot just held freed (D-239)", async () => {
    const t = setup();
    const d = await awaiting(t);
    onHold(t, () => cancel(t, d, "user", true));
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(t.events("booking.confirmed")).toHaveLength(0);
    expect(t.events("booking.cancelled")).toHaveLength(1);
    expect(refunds(t)).toHaveLength(1);
    // The cancellation's own release came before this hold: freed again, by this booking's id.
    const order = t.fakes.vendors.calls.map((c) => c.method);
    expect(order.lastIndexOf("releaseSlot")).toBeGreaterThan(order.lastIndexOf("holdSlot"));
    expect(releases(t).at(-1)).toMatchObject({ slotId: t.control.slotId, bookingId: d.draftId });
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(1);
  });

  it("cancelled while vendor-service is asked and its answer lost: the slot is freed all the same (D-239)", async () => {
    const t = setup();
    const d = await awaiting(t);
    onHold(t, () => cancel(t, d, "user", true), true);
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toHaveLength(1);
    const order = t.fakes.vendors.calls.map((c) => c.method);
    expect(order.lastIndexOf("releaseSlot")).toBeGreaterThan(order.lastIndexOf("holdSlot"));
    expect(releases(t).at(-1)).toMatchObject({ slotId: t.control.slotId, bookingId: d.draftId });
  });

  it("a payment already checked asks vendor-service nothing more (D-239)", async () => {
    const t = setup();
    const d = await awaiting(t);
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    const before = t.fakes.vendors.calls.length;
    await confirmPaid(t.deps, d.draftId, SWEEP);
    expect(t.fakes.vendors.calls).toHaveLength(before);
  });

  it("paid between the sweep's read and its lock, past the link's expiry: never EXPIRED (the check under the lock)", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.advance(31 * MINUTE);
    t.control.holdRefusal = "UNAVAILABLE";
    const inner = t.deps.store;
    let armed = true;
    (t.deps as { store: Store }).store = {
      tx: async (actor, work, access) => {
        const seen = { listed: false };
        const out = await inner.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              openBookings: (limit, after) => {
                seen.listed = true;
                return tx.openBookings(limit, after);
              },
            }),
          access,
        );
        if (armed && seen.listed) {
          armed = false;
          await pay(t, d);
        }
        return out;
      },
    };
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
    t.control.holdRefusal = undefined;
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
  });

  it("an outage at payment, then the slot lost for good: cancelled with the whole payment back", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    t.control.holdRefusal = "SLOT_TAKEN";
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(lastReason(t, d.draftId)).toBe("slot_unavailable");
    expect(refunds(t)).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents, reasonKind: "auto_cancelled" }),
    ]);
    expect(booking(t, d.draftId).settlements.every((s) => s.done === true)).toBe(true);
  });

  it("not confirmed before its slot starts (F9): cancelled with the whole payment back, ops told, vendor-service not asked", async () => {
    const t = setup();
    const d = await awaiting(t);
    // vendor-service refuses a started slot: the retry alone would never end.
    t.control.holdRefusal = "VALIDATION_FAILED";
    await pay(t, d);
    t.advance(Date.parse(SLOT.startsAt) - t.now() - 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
    const asked = holds(t).length;
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(holds(t)).toHaveLength(asked);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(lastReason(t, d.draftId)).toBe("slot_unavailable");
    expect(refunds(t)).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents, reasonKind: "auto_cancelled" }),
    ]);
    expect(t.events("booking.cancelled")).toHaveLength(1);
    expect(coded(t, "paid_slot_started")).toEqual([
      expect.objectContaining({ level: "error", bookingId: d.draftId }),
    ]);
  });

  it("paid but unchecked, then cancelled by the customer: the whole payment back, never BOOKED after", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(await cancel(t, d, "user", true)).toMatchObject({
      cancelled: true,
      refundCents: d.totals.totalCents,
    });
    // The marker closed with the cancel, so nothing is left to check.
    expect(booking(t, d.draftId).settlements.every((s) => s.done === true)).toBe(true);
    t.control.holdRefusal = undefined;
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(t.events("booking.confirmed")).toHaveLength(0);
    expect(refunds(t)).toHaveLength(1);
  });

  it("paid but unchecked, then the customer's cancel replayed under the flag off still refunds (payment safety is never gated)", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.deps.bookingsLifecycle = false;
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    t.advance(31 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
    t.control.holdRefusal = "SLOT_TAKEN";
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toHaveLength(1);
  });
});

describe("money for a booking that has ended is given back (design doc A)", () => {
  it("paid after the sweep expired it: one refund of what was paid, never BOOKED", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    await pay(t, d);
    await t.deliver(walletPaymentsEvents["hold.created"], held(d));
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    expect(refunds(t)).toEqual([
      expect.objectContaining({
        refType: "booking",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        reasonKind: "customer_cancelled",
      }),
    ]);
  });

  it("paid after the customer cancelled before paying (F5): the whole payment back, never BOOKED", async () => {
    const t = setup();
    const d = await awaiting(t);
    await cancel(t, d, "user", true);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toHaveLength(0);
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(t.events("booking.confirmed")).toHaveLength(0);
    expect(refunds(t)).toEqual([
      expect.objectContaining({
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        reasonKind: "customer_cancelled",
      }),
    ]);
  });

  it("money that is not the booking's (another amount) is only logged, never refunded from here", async () => {
    const t = setup();
    const d = await awaiting(t);
    await pay(t, d, d.totals.totalCents - 1);
    expect(refunds(t)).toHaveLength(0);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
  });
});

describe("a booking's refund taken after commit, and by the sweep (PR #136 review F2)", () => {
  it("a refund that fails for now is taken by the next sweep, once", async () => {
    const t = setup();
    const d = await booked(t);
    // Its try and the client's one retry under the same key.
    t.fakes.wallet.failNext("refund", { code: "UNAVAILABLE" });
    t.fakes.wallet.failNext("refund", { code: "UNAVAILABLE" });
    await cancel(t, d, "user", true);
    expect(booking(t, d.draftId).settlements.find((s) => s.kind === "refund")?.done).toBe(
      undefined,
    );
    const tried = refunds(t).length;
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(tried + 1);
    expect(refunds(t).every((r) => r["idempotencyKey"] === `${d.draftId}:refund`)).toBe(true);
    expect(booking(t, d.draftId).settlements.find((s) => s.kind === "refund")?.done).toBe(true);
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(tried + 1);
  });

  it("a refund refused for good is never retried, and done only once staff are told", async () => {
    const t = setup();
    const d = await booked(t);
    t.fakes.wallet.failNext("refund", { code: "CONFLICT" });
    await cancel(t, d, "user", true);
    const refund = () => must(booking(t, d.draftId).settlements.find((s) => s.kind === "refund"));
    expect(refund().refused).toBe(true);
    expect(refund().done).toBeUndefined();
    expect(messages(t, "settlement refused")).toEqual([
      expect.objectContaining({ level: "error", bookingId: d.draftId, code: "CONFLICT" }),
    ]);
    await t.h.runDue(SWEEP);
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(1);
    expect(refund()).toMatchObject({ done: true, refused: true });
    expect(t.alerts.map((a) => a.record["kind"])).toEqual(["settlement_refused"]);
  });
});

describe("cancel for bookings (§12; D-166 items 6, 16, 17, 19)", () => {
  it("before payment: cancelled, nothing to give back", async () => {
    const t = setup();
    const d = await awaiting(t);
    expect(await cancel(t, d, "user", true)).toEqual({
      cancelled: true,
      refundCents: 0,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toHaveLength(0);
  });

  it("24 hours or more before the slot: free, the whole payment back", async () => {
    const t = setup();
    const d = await booked(t);
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(await cancel(t, d, "user", true)).toEqual({
      cancelled: true,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toEqual([
      expect.objectContaining({
        amountCents: d.totals.totalCents,
        reasonKind: "customer_cancelled",
      }),
    ]);
    expect(t.events("booking.cancelled").map((e) => e.data)).toEqual([
      expect.objectContaining({ by: "user", refundCents: d.totals.totalCents, late: false }),
    ]);
  });

  it("exactly 24 hours before the slot: still free (F3)", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(Date.parse(SLOT.startsAt) - DAY - t.now());
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
  });

  it("late (1 ms under 24 hours before a slot booked further ahead): shown, never done in chat", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(Date.parse(SLOT.startsAt) - t.now() - DAY + 1);
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: 0,
      keptCents: d.totals.totalCents,
    });
    // Confirmed in chat: not cancelled; the late-cancel page's link instead (order-booking C).
    expect(await cancel(t, d, "user", true)).toMatchObject({
      cancelled: false,
      keptCents: d.totals.totalCents,
      cancelUrl: expect.any(String) as unknown,
    });
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(refunds(t)).toHaveLength(0);
  });

  it("same-day is measured from BOOKED, not the draft (F8): drafted over 24 hours ahead, paid under: free", async () => {
    const t = setup();
    t.advance(Date.parse(SLOT.startsAt) - DAY - 10 * MINUTE - t.now());
    const d = await awaiting(t);
    t.advance(10 * MINUTE + 1);
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(await cancel(t, d, "user", true)).toMatchObject({
      cancelled: true,
      refundCents: d.totals.totalCents,
    });
  });

  it("the same-day boundary: BOOKED exactly 24 hours before the slot is not same-day, so late after it (F3)", async () => {
    const t = setup();
    t.advance(Date.parse(SLOT.startsAt) - DAY - 10 * MINUTE - t.now());
    const d = await awaiting(t);
    t.advance(10 * MINUTE);
    await pay(t, d);
    t.advance(1);
    expect(await cancel(t, d, "user", false)).toMatchObject({
      refundCents: 0,
      keptCents: d.totals.totalCents,
    });
  });

  it("the customer from ON_THE_WAY: late, even for a same-day booking (F3)", async () => {
    const t = setup();
    t.advance(Date.parse(SLOT.startsAt) - t.now() - 3 * HOUR);
    const d = await booked(t);
    booking(t, d.draftId).status = "ON_THE_WAY";
    expect(await cancel(t, d, "user", false)).toEqual({
      cancelled: false,
      refundCents: 0,
      keptCents: d.totals.totalCents,
    });
    // Confirmed in chat: not cancelled; the late-cancel page's link instead (order-booking C).
    expect(await cancel(t, d, "user", true)).toMatchObject({
      cancelled: false,
      keptCents: d.totals.totalCents,
      cancelUrl: expect.any(String) as unknown,
    });
  });

  it("staff (a pro no-show, D-166 item 19): the whole payment back, at any time", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(Date.parse(SLOT.startsAt) - t.now() + HOUR);
    expect(await cancel(t, d, "staff", true)).toMatchObject({
      cancelled: true,
      refundCents: d.totals.totalCents,
      keptCents: 0,
    });
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toEqual([expect.objectContaining({ reasonKind: "customer_cancelled" })]);
  });

  it("staff from ON_THE_WAY: VENDOR_CANCELLED, the whole payment back as the vendor's (F3, F17)", async () => {
    const t = setup();
    const d = await booked(t);
    booking(t, d.draftId).status = "ON_THE_WAY";
    expect(await cancel(t, d, "staff", true)).toMatchObject({
      cancelled: true,
      refundCents: d.totals.totalCents,
    });
    expect(booking(t, d.draftId).status).toBe("VENDOR_CANCELLED");
    expect(refunds(t)).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents, reasonKind: "vendor_declined" }),
    ]);
  });

  it("STARTED: INVALID_TRANSITION for the customer and for staff (F3)", async () => {
    const t = setup();
    const d = await booked(t);
    booking(t, d.draftId).status = "STARTED";
    expect((await refusal(cancel(t, d, "user", false))).code).toBe("INVALID_TRANSITION");
    expect((await refusal(cancel(t, d, "staff", true))).code).toBe("INVALID_TRANSITION");
    expect(refunds(t)).toHaveLength(0);
  });

  it("the vendor's cancel is refused (F7): its status event would need the staff and the door", async () => {
    const t = setup();
    const d = await booked(t);
    expect((await refusal(cancel(t, d, "vendor", true))).code).toBe("INVALID_TRANSITION");
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(refunds(t)).toHaveLength(0);
  });

  it("an ended booking: INVALID_TRANSITION", async () => {
    const t = setup();
    const d = await booked(t);
    await cancel(t, d, "user", true);
    expect((await refusal(cancel(t, d, "staff", true))).code).toBe("INVALID_TRANSITION");
    expect(refunds(t)).toHaveLength(1);
  });
});

describe("D-165's hold deadline for bookings", () => {
  it("a booking holding an authorisation, 6 days after BOOKED: cancelled with everything back", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(HOLD_CANCEL_AFTER_MS - MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
    expect(lastReason(t, d.draftId)).toBe("hold_deadline");
    expect(refunds(t)).toEqual([
      expect.objectContaining({ amountCents: d.totals.totalCents, reasonKind: "auto_cancelled" }),
    ]);
    // Released after the commit as well, best effort (N1).
    expect(releases(t)).toEqual([
      expect.objectContaining({ slotId: t.control.slotId, bookingId: d.draftId }),
    ]);
    expect(t.events("booking.cancelled").map((e) => e.data)).toEqual([
      expect.objectContaining({ by: "system", refundCents: d.totals.totalCents, late: false }),
    ]);
  });

  it("counted from BOOKED, not the draft (F4)", async () => {
    const t = setup();
    const d = await awaiting(t);
    const drafted = t.now();
    t.advance(20 * MINUTE);
    await pay(t, d);
    t.advance(drafted + HOLD_CANCEL_AFTER_MS - t.now());
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.advance(20 * MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("CANCELLED");
  });

  it("the 5-day rule's edge (F4): a slot ending exactly 5 days after the link is an authorisation, 1 ms later is charged at once", async () => {
    const ended = async (extraMs: number) => {
      const t = setup();
      const end = t.now() + 5 * DAY + extraMs;
      const d = await booked(t, {
        startsAt: new Date(end - 2 * HOUR).toISOString(),
        endsAt: new Date(end).toISOString(),
      });
      t.advance(HOLD_CANCEL_AFTER_MS);
      await t.h.runDue(SWEEP);
      return booking(t, d.draftId).status;
    };
    expect(await ended(0)).toBe("CANCELLED");
    expect(await ended(1)).toBe("BOOKED");
  });

  it("a booking charged at once (its slot more than 5 days out) is never ended by it", async () => {
    const t = setup();
    const d = await booked(t, far(t));
    t.advance(HOLD_CANCEL_AFTER_MS + HOUR);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(refunds(t)).toHaveLength(0);
  });

  it("started between the sweep's read and its lock (F4): left alone, nothing given back, no failure", async () => {
    const t = setup();
    const d = await booked(t);
    t.advance(HOLD_CANCEL_AFTER_MS);
    actBetweenReadAndLock(t, d.draftId, () => {
      booking(t, d.draftId).status = "STARTED";
      return Promise.resolve();
    });
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("STARTED");
    expect(refunds(t)).toHaveLength(0);
    expect(t.events("booking.cancelled")).toHaveLength(0);
    expect(coded(t, "hold_deadline_failed")).toEqual([]);
  });

  it("off (BOOKINGS_LIFECYCLE_ENABLED false): a booking is not ended by it (F10)", async () => {
    const t = setup();
    const d = await booked(t);
    t.deps.bookingsLifecycle = false;
    t.advance(HOLD_CANCEL_AFTER_MS + HOUR);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    expect(refunds(t)).toHaveLength(0);
  });
});

describe("erasure (§22)", () => {
  it("a closed booking's address, notes and photos go after the windows; then the erasure is answered", async () => {
    const t = setup();
    const d = await booked(t);
    await cancel(t, d, "user", true);
    await closeUser(t);
    expect(booking(t, d.draftId).eraseAfter).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId)).toMatchObject({ address: undefined, notes: undefined });
    expect(booking(t, d.draftId).photoKeys).toEqual([]);
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("an open booking is kept until it closes", async () => {
    const t = setup();
    const d = await booked(t, far(t));
    await closeUser(t);
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).address).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
  });

  it("answered only once no booking's snapshot is left (F6): one erased while another is kept, then both", async () => {
    const t = setup();
    const first = await booked(t);
    await cancel(t, first, "user", true);
    const second = await booked(t, far(t));
    await closeUser(t);
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, first.draftId).address).toBeUndefined();
    expect(booking(t, second.draftId).address).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
    await cancel(t, second, "staff", true);
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, second.draftId).address).toBeUndefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(1);
  });

  it("off (F10): a booking's snapshot is kept and the erasure not answered", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.deps.bookingsLifecycle = false;
    await t.h.runDue(SWEEP);
    t.advance(30 * MINUTE + 1);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("EXPIRED");
    await closeUser(t);
    t.advance(ERASE_AFTER_DAYS * DAY + MINUTE);
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).address).toBeDefined();
    expect(t.events("privacy.erasure_completed")).toHaveLength(0);
  });
});

describe("BOOKINGS_LIFECYCLE_ENABLED off (PR #136 review F10)", () => {
  it('off by default, "true" or "false" only; wrangler.jsonc: off at the top level, on for staging', () => {
    const base = { SERVICE_NAME: "order-booking-service", LOG_LEVEL: "info", ENVIRONMENT: "local" };
    expect(checkEnv(Config, base).BOOKINGS_LIFECYCLE_ENABLED).toBe("false");
    expect(
      checkEnv(Config, { ...base, BOOKINGS_LIFECYCLE_ENABLED: "true" }).BOOKINGS_LIFECYCLE_ENABLED,
    ).toBe("true");
    expect(() => checkEnv(Config, { ...base, BOOKINGS_LIFECYCLE_ENABLED: "yes" })).toThrow(
      "BOOKINGS_LIFECYCLE_ENABLED",
    );
    const at = wrangler.indexOf('"env": {');
    expect(wrangler.slice(0, at)).toMatch(/"BOOKINGS_LIFECYCLE_ENABLED": "false"/);
    expect(wrangler.slice(at)).toMatch(/"BOOKINGS_LIFECYCLE_ENABLED": "true"/);
  });

  it("a booking's cancel is NOT_FOUND, as before; payment safety still runs", async () => {
    const t = setup();
    const d = await booked(t);
    const lost = await awaiting(t, far(t));
    t.deps.bookingsLifecycle = false;
    expect((await refusal(cancel(t, d, "user", true))).code).toBe("NOT_FOUND");
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.control.holdRefusal = "SLOT_TAKEN";
    await pay(t, lost);
    expect(booking(t, lost.draftId).status).toBe("CANCELLED");
    expect(refunds(t)).toHaveLength(1);
  });
});

describe("no new booking with BOOKINGS_LIFECYCLE_ENABLED off (N2): one that could not be cancelled", () => {
  it("off: createBookingDraft is UNAVAILABLE before anything is asked or written", async () => {
    const t = setup();
    t.deps.bookingsLifecycle = false;
    expect((await refusal(bookingDraft(t))).code).toBe("UNAVAILABLE");
    expect(t.memory.state.bookings).toEqual([]);
    expect(t.calls(t.fakes.catalogue, "getService")).toEqual([]);
    expect(t.calls(t.fakes.vendors, "getAvailability")).toEqual([]);
    expect(messages(t, "undeclared refusal")).toEqual([]);
  });

  it("off: a YES to a draft made before is UNAVAILABLE, no slot held and no link made", async () => {
    const t = setup();
    const d = await bookingDraft(t);
    t.deps.bookingsLifecycle = false;
    expect((await refusal(t.h.requestBookingConfirmation(yes(d), meta()))).code).toBe(
      "UNAVAILABLE",
    );
    expect(holds(t)).toEqual([]);
    expect(t.calls(t.fakes.wallet, "createPaymentLink")).toEqual([]);
    expect(booking(t, d.draftId).status).toBe("SUMMARY_SHOWN");
  });

  it("on: a draft and its YES go ahead", async () => {
    const t = setup();
    const d = await awaiting(t);
    expect(booking(t, d.draftId).status).toBe("AWAITING_PAYMENT");
  });

  it("off: a booking paid before is still checked onto its slot (payment safety)", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.deps.bookingsLifecycle = false;
    await pay(t, d);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
  });
});

describe("a paid booking long unconfirmed is an error for ops (N3)", () => {
  it("after 15 minutes paid-but-unchecked: logged at error once an hour, ids only", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    const alerts = () => coded(t, "paid_booking_unconfirmed");
    // Each minute's sweep, to 15 minutes less 1 ms: nothing at error.
    for (let m = 1; m < 15; m++) {
      t.advance(MINUTE);
      await t.h.runDue(SWEEP);
    }
    t.advance(MINUTE - 1);
    await t.h.runDue(SWEEP);
    expect(alerts()).toEqual([]);
    t.advance(1);
    await t.h.runDue(SWEEP);
    expect(alerts()).toHaveLength(1);
    const [alert] = alerts();
    expect(alert).toMatchObject({
      level: "error",
      code: "paid_booking_unconfirmed",
      bookingId: d.draftId,
    });
    // Ids only: nothing of the customer, the amount or the slot.
    const { level, message, code, bookingId, ...rest } = must(alert);
    expect([level, message, code, bookingId]).toEqual([
      "error",
      "paid booking unconfirmed",
      "paid_booking_unconfirmed",
      d.draftId,
    ]);
    expect(Object.keys(rest).sort()).toEqual(["correlationId", "service", "time"]);
    // Every minute of the next hour: still once.
    for (let m = 1; m < 60; m++) {
      t.advance(MINUTE);
      await t.h.runDue(SWEEP);
    }
    expect(alerts()).toHaveLength(1);
    t.advance(MINUTE);
    await t.h.runDue(SWEEP);
    expect(alerts()).toHaveLength(2);
  });

  it("the first sweep in a new hour bucket tells ops, even when the bucket's first minute was missed (review F4)", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    const paidAt = t.now();
    const at = async (ms: number) => {
      t.advance(paidAt + ms - t.now());
      await t.h.runDue(SWEEP);
      return coded(t, "paid_booking_unconfirmed").length;
    };
    expect(await at(14 * MINUTE + 59_900)).toBe(0);
    // The sweeps between 15:00 and 16:00 were missed.
    expect(await at(16 * MINUTE + 100)).toBe(1);
    expect(await at(17 * MINUTE)).toBe(1);
    // The next bucket (from 75:00) first seen at 80:00.1, its first minute missed too.
    expect(await at(80 * MINUTE + 100)).toBe(2);
    expect(await at(81 * MINUTE)).toBe(2);
  });

  it("confirmed within 15 minutes: never at error", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    t.advance(10 * MINUTE);
    await t.h.runDue(SWEEP);
    t.control.holdRefusal = undefined;
    await t.h.runDue(SWEEP);
    expect(booking(t, d.draftId).status).toBe("BOOKED");
    t.advance(HOUR);
    await t.h.runDue(SWEEP);
    expect(coded(t, "paid_booking_unconfirmed")).toEqual([]);
  });
});

describe("paid, then ended by a path that gave nothing back (N4; review F2): the payment still goes back once", () => {
  /** Paid while vendor-service is down, then put in `status` directly, its marker still open. */
  async function paidThen(status: string) {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    const row = booking(t, d.draftId);
    row.status = status;
    expect(row.settlements.some((s) => s.kind === "refund")).toBe(false);
    t.control.holdRefusal = undefined;
    return { t, d };
  }
  const marker = (t: T, id: string) =>
    must(booking(t, id).settlements.find((s) => s.kind === "slot_check"));

  // The states a booking reaches straight from AWAITING_PAYMENT.
  for (const status of ["EXPIRED", "FAILED", "CANCELLED"]) {
    it(`${status} with its payment unchecked and no refund: the whole payment back once under {id}:refund`, async () => {
      const { t, d } = await paidThen(status);
      await t.h.runDue(SWEEP);
      expect(refunds(t)).toEqual([
        expect.objectContaining({
          refId: d.draftId,
          amountCents: d.totals.totalCents,
          idempotencyKey: `${d.draftId}:refund`,
        }),
      ]);
      expect(booking(t, d.draftId).settlements.every((s) => s.done === true)).toBe(true);
      expect(booking(t, d.draftId).status).toBe(status);
      expect(coded(t, "paid_marker_open_unexpected")).toEqual([]);
      await t.h.runDue(SWEEP);
      expect(refunds(t)).toHaveLength(1);
    });
  }

  // Money that is kept (or a booking that went ahead): never given back from here.
  for (const status of ["BOOKED", "COMPLETED", "CANCELLED_LATE", "NO_SHOW"]) {
    it(`${status} with its marker open: nothing refunded, ops told (ids only), the marker left open for staff`, async () => {
      const { t, d } = await paidThen(status);
      const asked = holds(t).length;
      await t.h.runDue(SWEEP);
      expect(refunds(t)).toEqual([]);
      expect(booking(t, d.draftId).settlements.some((s) => s.kind === "refund")).toBe(false);
      expect(marker(t, d.draftId).done).toBeUndefined();
      expect(booking(t, d.draftId).status).toBe(status);
      const [line] = coded(t, "paid_marker_open_unexpected");
      const { level, code, bookingId } = must(line);
      expect([level, code, bookingId]).toEqual(["error", "paid_marker_open_unexpected", d.draftId]);
      expect(Object.keys(must(line)).sort()).toEqual(
        ["bookingId", "code", "correlationId", "level", "message", "service", "time"].sort(),
      );
      // vendor-service is never asked for a booking not awaiting payment.
      expect(holds(t)).toHaveLength(asked);
    });
  }

  it("one that did give it back: still one refund, under the same key", async () => {
    const t = setup();
    const d = await awaiting(t);
    t.control.holdRefusal = "UNAVAILABLE";
    await pay(t, d);
    await cancel(t, d, "user", true);
    // The marker left open, as a path that closed it late would.
    delete marker(t, d.draftId).done;
    t.control.holdRefusal = undefined;
    await t.h.runDue(SWEEP);
    expect(refunds(t)).toHaveLength(1);
    expect(booking(t, d.draftId).settlements.filter((s) => s.kind === "refund")).toHaveLength(1);
  });
});

describe("pin.verified acted on only for its own purpose (PR 3b review L4, D-169 item 11)", () => {
  for (const purpose of ["final_price", "late_cancel"] as const) {
    it(`an order's approval named ${purpose}, with the order's amount and hash: no hold`, async () => {
      const t = setup();
      const d = await draft(t);
      await t.h.requestConfirmation(
        { draftId: d.draftId, summaryHash: d.summaryHash, idempotencyKey: key("confirm") },
        meta(),
      );
      await t.deliver(authSecurityEvents["pin.verified"], {
        userId: USER,
        linkId: "00000000-0000-7000-8000-0000000000f9",
        approvalId: APPROVAL,
        refType: "order",
        refId: d.draftId,
        amountCents: d.totals.totalCents,
        summaryHash: d.summaryHash,
        savedCardId: "00000000-0000-7000-8000-0000000000c7",
        purpose,
      });
      expect(t.calls(t.fakes.wallet, "hold")).toHaveLength(0);
      expect(t.order(d.draftId).status).toBe("AWAITING_PAYMENT");
    });
  }

  it("pin_approve (and absent, an older producer) still holds", async () => {
    const t = setup();
    const d = await confirmed(t);
    expect(t.order(d.draftId).status).toBe("CONFIRMED");
  });
});
