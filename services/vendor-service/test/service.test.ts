import { orderBookingEvents, reviewsDisputesEvents, SETTINGS_DEFAULTS } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { createHandlers } from "../src/handlers";
import {
  DAY,
  HOUR,
  START,
  addDocument,
  addStaff,
  applyAs,
  approvedVendor,
  key,
  meta,
  must,
  setup,
  verifyPhone,
} from "./helpers";
import type { T } from "./helpers";

const AT = "2026-12-03T18:00:00.000Z";

function addSlot(t: T, vendorId: string, startsAt: string, hours = 1) {
  const id = uuidv7(t.now());
  const start = new Date(startsAt);
  t.memory.state.slots.set(id, {
    id,
    vendorId,
    startsAt: start,
    endsAt: new Date(start.getTime() + hours * HOUR),
    status: "free",
  });
  return id;
}

describe("listCandidates", () => {
  it("asks the PostGIS query with the pickup distance from settings, and returns its rows", async () => {
    const t = setup();
    const row = { vendorId: uuidv7(), locationId: uuidv7(), distanceM: 1200 };
    t.memory.state.candidates = [row];
    const point = { lat: 49.9, lng: -97.1 };
    await expect(
      t.h.listCandidates({ point, kind: "product", fulfilment: "pickup", at: AT }, meta()),
    ).resolves.toEqual({ items: [row] });
    // Trades are on-site: a fulfilment given for a trade is not passed on.
    await t.h.listCandidates(
      { point, kind: "service", category: "plumbing", fulfilment: "delivery", at: AT },
      meta(),
    );
    expect(t.memory.state.candidateQueries).toEqual([
      {
        point,
        kind: "product",
        category: undefined,
        fulfilment: "pickup",
        at: new Date(AT),
        pickupMaxM: 25_000,
        now: new Date(START),
      },
      {
        point,
        kind: "service",
        category: "plumbing",
        fulfilment: undefined,
        at: new Date(AT),
        pickupMaxM: 25_000,
        now: new Date(START),
      },
    ]);
  });
});

describe("slots", () => {
  it("a free slot is held for the confirmation window, then taken; its own booking extends it; an expired hold is free again", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const slot = addSlot(t, v.vendorId, AT);
    const hold = (bookingId = uuidv7()) =>
      t.h.holdSlot(
        {
          vendorId: v.vendorId,
          startsAt: AT,
          endsAt: "2026-12-03T19:00:00.000Z",
          bookingId,
          idempotencyKey: key(),
        },
        meta(),
      );
    // The pay link's 30 minutes plus 5 (D-166 items 11, 20): a payment never outlives its hold.
    await expect(hold()).resolves.toEqual({
      slotId: slot,
      holdExpiresAt: new Date(t.now() + 35 * 60_000).toISOString(),
    });
    await expect(hold()).rejects.toMatchObject({ code: "SLOT_TAKEN" });
    t.advance(10 * 60_000);
    await expect(hold(must(t.memory.state.slots.get(slot)).bookingId)).resolves.toEqual({
      slotId: slot,
      holdExpiresAt: new Date(t.now() + 35 * 60_000).toISOString(),
    });
    await expect(
      t.h.getAvailability(
        {
          vendorId: v.vendorId,
          range: { from: "2026-12-03T00:00:00.000Z", to: "2026-12-04T00:00:00.000Z" },
        },
        meta(),
      ),
    ).resolves.toEqual({ vendorId: v.vendorId, slots: [] });
    t.advance(36 * 60_000);
    await expect(hold()).resolves.toMatchObject({ slotId: slot });
    await expect(t.h.releaseSlot({ slotId: slot, idempotencyKey: key() }, meta())).resolves.toEqual(
      {
        slotId: slot,
        released: true,
      },
    );
    expect(must(t.memory.state.slots.get(slot)).status).toBe("free");
    await expect(
      t.h.releaseSlot({ slotId: uuidv7(), idempotencyKey: key() }, meta()),
    ).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("the hold outlasts the longer of the pay link and the PIN-approve link by 5 minutes", async () => {
    const t = setup();
    t.deps.settings = () =>
      Promise.resolve({
        ...SETTINGS_DEFAULTS,
        linkTtl: { ...SETTINGS_DEFAULTS.linkTtl, pinApproveMin: 30 },
      });
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    addSlot(t, v.vendorId, AT);
    await expect(
      createHandlers(t.deps).holdSlot(
        {
          vendorId: v.vendorId,
          startsAt: AT,
          endsAt: "2026-12-03T19:00:00.000Z",
          bookingId: uuidv7(),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).resolves.toMatchObject({ holdExpiresAt: new Date(t.now() + 35 * 60_000).toISOString() });
  });

  it("releaseSlot with the booking frees only that booking's slot, held or booked (D-166 item 22)", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const slot = addSlot(t, v.vendorId, AT);
    const [a, b] = [uuidv7(), uuidv7()];
    const release = (bookingId?: string) =>
      t.h.releaseSlot({ slotId: slot, bookingId, idempotencyKey: key() }, meta());
    const set = (status: "held" | "booked", bookingId: string) =>
      Object.assign(must(t.memory.state.slots.get(slot)), {
        status,
        bookingId,
        holdExpiresAt: status === "held" ? new Date(t.now() + HOUR) : undefined,
      });
    // Another booking holds it now: A's late release changes nothing.
    set("held", b);
    await expect(release(a)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(must(t.memory.state.slots.get(slot))).toMatchObject({ status: "held", bookingId: b });
    set("booked", b);
    await expect(release(a)).rejects.toMatchObject({ code: "NOT_FOUND" });
    // Without the booking (an older caller) a booked slot stays booked.
    await expect(release()).resolves.toEqual({ slotId: slot, released: true });
    expect(must(t.memory.state.slots.get(slot)).status).toBe("booked");
    // Its own booking frees it, booked or held; an already free slot answers released.
    await expect(release(b)).resolves.toEqual({ slotId: slot, released: true });
    expect(must(t.memory.state.slots.get(slot))).toMatchObject({
      status: "free",
      bookingId: undefined,
    });
    set("held", a);
    await expect(release(a)).resolves.toEqual({ slotId: slot, released: true });
    expect(must(t.memory.state.slots.get(slot)).status).toBe("free");
    await expect(release(a)).resolves.toEqual({ slotId: slot, released: true });
  });

  it("no slot with that start and end is NOT_FOUND; a vendor not approved is VENDOR_CLOSED", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const input = {
      vendorId: v.vendorId,
      startsAt: AT,
      endsAt: "2026-12-03T19:00:00.000Z",
      bookingId: uuidv7(),
    };
    await expect(t.h.holdSlot({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    addSlot(t, v.vendorId, AT);
    must(t.memory.state.vendors.get(v.vendorId)).status = "paused";
    await expect(t.h.holdSlot({ ...input, idempotencyKey: key() }, meta())).rejects.toMatchObject({
      code: "VENDOR_CLOSED",
    });
  });

  it("a slot that has started cannot be held (VALIDATION_FAILED)", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const startsAt = new Date(START - HOUR).toISOString();
    addSlot(t, v.vendorId, startsAt);
    await expect(
      t.h.holdSlot(
        {
          vendorId: v.vendorId,
          startsAt,
          endsAt: new Date(START).toISOString(),
          bookingId: uuidv7(),
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });

  it("getAvailability lists free slots in the range", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    addSlot(t, v.vendorId, AT);
    addSlot(t, v.vendorId, "2026-12-05T18:00:00.000Z");
    await expect(
      t.h.getAvailability(
        {
          vendorId: v.vendorId,
          range: { from: "2026-12-03T00:00:00.000Z", to: "2026-12-04T00:00:00.000Z" },
        },
        meta(),
      ),
    ).resolves.toEqual({
      vendorId: v.vendorId,
      slots: [{ startsAt: AT, endsAt: "2026-12-03T19:00:00.000Z" }],
    });
  });
});

describe("the document expiry job", () => {
  it("reminds at 30, 7 and 1 days, each once", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    for (const d of t.memory.state.documents.values()) d.expiresAt = "2027-01-02"; // 30 days ahead
    await t.h.runDaily(uuidv7());
    await t.h.runDaily(uuidv7());
    expect(t.events("vendor.document_expiring").map((e) => e.data["daysLeft"])).toEqual([30, 30]);
    t.advance(23 * DAY); // 7 days left
    await t.h.runDaily(uuidv7());
    t.advance(5 * DAY); // 2 days left: nothing new
    await t.h.runDaily(uuidv7());
    t.advance(DAY); // 1 day left
    await t.h.runDaily(uuidv7());
    const days = t.events("vendor.document_expiring").map((e) => e.data["daysLeft"]);
    expect(days).toEqual([30, 30, 7, 7, 1, 1]);
    expect(t.events("vendor.document_expired")).toEqual([]);
    expect(v.vendorId).toBeDefined();
  });

  it("the day after the printed date it expires and pauses the categories that need it", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing", "drains"] });
    const licence = [...t.memory.state.documents.values()].find(
      (d) => d.kind === "licence_plumbing",
    );
    must(licence).expiresAt = "2026-12-03";
    await t.h.runDaily(uuidv7()); // still valid today
    expect(t.events("vendor.document_expired")).toEqual([]);
    t.advance(DAY);
    await t.h.runDaily(uuidv7());
    expect(must(t.memory.state.documents.get(must(licence).id)).status).toBe("expired");
    expect(t.events("vendor.document_expired")[0]?.data).toMatchObject({
      vendorId: v.vendorId,
      docKind: "licence_plumbing",
      pausedCategories: ["plumbing"],
    });
    const paused = t.memory.state.categories
      .filter((c) => c.pausedAt !== undefined)
      .map((c) => c.category);
    expect(paused).toEqual(["plumbing"]);
  });

  it("insurance pauses every category; a renewed document already approved pauses nothing", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing", "drains"] });
    const insurance = must(
      [...t.memory.state.documents.values()].find((d) => d.kind === "insurance_liability"),
    );
    insurance.expiresAt = "2026-12-02";
    await t.h.runDaily(uuidv7());
    expect(t.events("vendor.document_expired")[0]?.data["pausedCategories"]).toEqual([
      "plumbing",
      "drains",
    ]);

    const u = setup();
    const w = await approvedVendor(u, { kind: "service", categories: ["plumbing"] });
    const old = must(
      [...u.memory.state.documents.values()].find((d) => d.kind === "licence_plumbing"),
    );
    old.expiresAt = "2026-12-02";
    addDocument(u, w.vendorId, "licence_plumbing", "2028-01-01");
    await u.h.runDaily(uuidv7());
    expect(u.events("vendor.document_expired")[0]?.data["pausedCategories"]).toEqual([]);
    expect(v.vendorId).toBeDefined();
  });
});

describe("the expiry job with more than 50 document rows", () => {
  it("a renewal behind 50 older rows covers the category: nothing is paused", async () => {
    const t = setup();
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const old = must(
      [...t.memory.state.documents.values()].find((d) => d.kind === "licence_plumbing"),
    );
    old.expiresAt = "2026-12-02";
    for (let i = 0; i < 55; i += 1) {
      t.advance(1000);
      addDocument(t, v.vendorId, "id", undefined, "pending");
    }
    t.advance(1000);
    addDocument(t, v.vendorId, "licence_plumbing", "2028-01-01");
    await t.h.runDaily(uuidv7());
    expect(t.events("vendor.document_expired")[0]?.data["pausedCategories"]).toEqual([]);
  });
});

describe("retention (§22, D-059, D-061)", () => {
  async function closedVendor(t: T) {
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const staff = addStaff(t, v.vendorId, "staff");
    await verifyPhone(t, staff, "+12045550177");
    await t.h.setStatus(
      {
        vendorId: v.vendorId,
        status: "closed",
        reason: "left",
        actor: { kind: "staff", id: uuidv7(), role: "ops", via: "admin_portal" },
        idempotencyKey: key(),
      },
      meta(),
    );
    return v;
  }

  it("12 months after closing: R2 originals, then backup copies, then the rows and the staff phones", async () => {
    const t = setup();
    const v = await closedVendor(t);
    const keys = [...t.memory.state.documents.values()].map((d) => d.r2Key).sort();
    t.advance(364 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.calls.deleted).toEqual([]);
    t.advance(2 * DAY);
    await t.h.runDaily(uuidv7());
    expect([...t.calls.deleted].sort()).toEqual(keys);
    expect(t.calls.erased).toHaveLength(1);
    expect([...must(t.calls.erased[0]).keys].sort()).toEqual(keys);
    expect(t.memory.state.documents.size).toBe(0);
    const phones = [...t.memory.state.staff.values()].filter(
      (s) => s.vendorId === v.vendorId && s.phoneE164 !== undefined,
    );
    expect(phones).toEqual([]);
    expect(t.memory.state.phones.size).toBe(0);
  });

  it("a legal hold keeps everything; an R2 failure keeps the rows for the next day", async () => {
    const t = setup();
    const v = await closedVendor(t);
    must(t.memory.state.vendors.get(v.vendorId)).legalHold = true;
    t.advance(400 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.calls.deleted).toEqual([]);
    must(t.memory.state.vendors.get(v.vendorId)).legalHold = false;
    t.control.r2Fails = true;
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.documents.size).toBe(2);
    expect(t.calls.erased).toEqual([]);
    expect(t.lines.some((l) => l.includes("retention_failed"))).toBe(true);
  });

  it("a legal hold placed once the files are being deleted still keeps the rows", async () => {
    const t = setup();
    const v = await closedVendor(t);
    t.control.onDelete = () => {
      must(t.memory.state.vendors.get(v.vendorId)).legalHold = true;
    };
    t.advance(400 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.calls.deleted).toHaveLength(2);
    expect(t.memory.state.documents.size).toBe(2);
    expect(t.lines.some((l) => l.includes("retention_hold_after_files"))).toBe(true);
  });

  it("a vendor with more than 50 documents loses every original and every copy", async () => {
    const t = setup();
    const v = await closedVendor(t);
    for (let i = 0; i < 160; i += 1) {
      t.advance(1000);
      addDocument(t, v.vendorId, "id", undefined, "pending");
    }
    const keys = [...t.memory.state.documents.values()].map((d) => d.r2Key).sort();
    expect(keys).toHaveLength(162);
    t.advance(366 * DAY);
    await t.h.runDaily(uuidv7());
    expect([...t.calls.deleted].sort()).toEqual(keys);
    expect(t.calls.erased.map((e) => e.keys.length)).toEqual([100, 62]);
    expect(t.calls.erased.flatMap((e) => e.keys).sort()).toEqual(keys);
    expect(t.memory.state.documents.size).toBe(0);
  });

  it("an open application is never touched", async () => {
    const t = setup();
    const v = await applyAs(t);
    addDocument(t, v.vendorId, "id");
    t.advance(800 * DAY);
    await t.h.runDaily(uuidv7());
    expect(t.memory.state.documents.size).toBe(1);
  });
});

describe("ratings from reviews", () => {
  it("a published review counts once; a hidden one stops counting; others are ignored", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const review = (rating: number, status: "published" | "hidden" = "published") => ({
      reviewId: uuidv7(),
      vendorId: v.vendorId,
      refType: "order" as const,
      refId: uuidv7(),
      rating,
      status,
    });
    const five = review(5);
    const { envelope } = await t.deliver(reviewsDisputesEvents["review.created"], five);
    await expect(t.h.handleEvent(JSON.parse(JSON.stringify(envelope)))).resolves.toBe("duplicate");
    await t.deliver(reviewsDisputesEvents["review.created"], review(2));
    await t.deliver(reviewsDisputesEvents["review.created"], review(1, "hidden"));
    expect(must(t.memory.state.vendors.get(v.vendorId))).toMatchObject({
      ratingAvg: 3.5,
      ratingCount: 2,
    });
    const { status: _s, ...hidden } = five;
    await t.deliver(reviewsDisputesEvents["review.hidden"], hidden);
    expect(must(t.memory.state.vendors.get(v.vendorId))).toMatchObject({
      ratingAvg: 2,
      ratingCount: 1,
    });
    await expect(t.h.handleEvent({ type: "order.created" })).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });
});

describe("getVendor and getPayoutAccount", () => {
  it("the profile follows the contract; no payout account yet is PAYOUT_ACCOUNT_MISSING", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const profile = (await t.h.getVendor({ vendorId: v.vendorId }, meta())) as {
      locations: { locationId: string }[];
      status: string;
    };
    expect(profile.status).toBe("approved");
    expect(profile.locations.map((l) => l.locationId)).toEqual([v.locationId]);
    await expect(t.h.getPayoutAccount({ vendorId: v.vendorId }, meta())).rejects.toMatchObject({
      code: "PAYOUT_ACCOUNT_MISSING",
    });
    must(t.memory.state.vendors.get(v.vendorId)).stripeConnectAccountId = "acct_123ABC";
    await expect(t.h.getPayoutAccount({ vendorId: v.vendorId }, meta())).resolves.toEqual({
      vendorId: v.vendorId,
      connectAccountId: "acct_123ABC",
    });
    await expect(t.h.getVendor({ vendorId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("a location without a point yet is left out of the profile", async () => {
    const t = setup();
    const v = await applyAs(t);
    const location = must(
      [...t.memory.state.locations.values()].find((l) => l.vendorId === v.vendorId),
    );
    location.point = undefined;
    await expect(t.h.getVendor({ vendorId: v.vendorId }, meta())).resolves.toMatchObject({
      locations: [],
    });
  });
});

describe("getVendorTimezone: the zone a store's days are cut in (the wallet)", () => {
  it("the store's own; for a paused and a closed store too; NOT_FOUND for no such store", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    for (const status of ["approved", "paused", "closed"] as const) {
      must(t.memory.state.vendors.get(v.vendorId)).status = status;
      await expect(
        t.h.getVendorTimezone({ vendorId: v.vendorId }, meta()),
        status,
      ).resolves.toEqual({ timezone: "America/Winnipeg" });
    }
    await expect(t.h.getVendorTimezone({ vendorId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });

  it("locations in two zones: the first location's (the oldest), as the profile lists them", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const later = must(t.memory.state.locations.get(v.locationId));
    // Written after it, with an id that sorts after it: only its age makes it the first.
    const first = {
      ...later,
      id: "ffffffff-ffff-7fff-bfff-ffffffffffff",
      timezone: "America/Halifax",
      createdAt: new Date(+later.createdAt - 1000),
    };
    t.memory.state.locations.set(first.id, first);
    await expect(t.h.getVendorTimezone({ vendorId: v.vendorId }, meta())).resolves.toEqual({
      timezone: "America/Halifax",
    });
    // The profile's first location, whose hours and week the portal's Home shows (D-208).
    const profile = (await t.h.getVendor({ vendorId: v.vendorId }, meta())) as {
      locations: { timezone: string }[];
    };
    expect(profile.locations.map((l) => l.timezone)).toEqual([
      "America/Halifax",
      "America/Winnipeg",
    ]);
  });

  it("a store without a location: NOT_FOUND, never a guess", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    t.memory.state.locations.delete(v.locationId);
    await expect(t.h.getVendorTimezone({ vendorId: v.vendorId }, meta())).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});

describe("database errors", () => {
  it("an internal error (XX000) is the caller's fault only where a geometry is written", async () => {
    const t = setup();
    const failing = createHandlers({
      ...t.deps,
      store: {
        tx: () => Promise.reject(Object.assign(new Error("internal"), { code: "XX000" })),
      },
    });
    await expect(failing.getVendor({ vendorId: uuidv7() }, meta())).rejects.toMatchObject({
      code: "UNAVAILABLE",
    });
    const v = await approvedVendor(t);
    const owner = must(t.memory.state.staff.get(v.ownerStaffId));
    await expect(
      failing.updateProfile(
        {
          actor: {
            kind: "vendor",
            id: owner.id,
            vendorId: v.vendorId,
            role: "owner",
            locationIds: [],
            vendorStatus: "approved",
            via: "portal",
          },
          displayName: "New",
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
  });
});

describe("booking events keep a paid slot (D-166 items 14, 20, 22)", () => {
  const END = "2026-12-03T19:00:00.000Z";
  async function held(t: T) {
    const v = await approvedVendor(t, { kind: "service", categories: ["plumbing"] });
    const slot = addSlot(t, v.vendorId, AT);
    const bookingId = uuidv7();
    await t.h.holdSlot(
      { vendorId: v.vendorId, startsAt: AT, endsAt: END, bookingId, idempotencyKey: key() },
      meta(),
    );
    return { vendorId: v.vendorId, slot, bookingId };
  }
  const confirmed = (b: { vendorId: string; bookingId: string }) => ({
    bookingId: b.bookingId,
    ref: "B4821",
    userId: uuidv7(),
    vendorId: b.vendorId,
    slotStart: AT,
    slotEnd: END,
    emergency: false,
  });
  const cancelled = (bookingId: string) => ({
    bookingId,
    ref: "B4821",
    by: "user" as const,
    reason: "changed plans",
    refundCents: 0,
    late: false,
  });
  const hold = (t: T, vendorId: string, bookingId: string) =>
    t.h.holdSlot({ vendorId, startsAt: AT, endsAt: END, bookingId, idempotencyKey: key() }, meta());

  it("booking.confirmed books the held slot: past its hold it is never re-held, even by its booking", async () => {
    const t = setup();
    const b = await held(t);
    const { outcome } = await t.deliver(orderBookingEvents["booking.confirmed"], confirmed(b));
    expect(outcome).toBe("processed");
    expect(must(t.memory.state.slots.get(b.slot))).toMatchObject({
      status: "booked",
      bookingId: b.bookingId,
      holdExpiresAt: undefined,
    });
    t.advance(40 * 60_000);
    await expect(hold(t, b.vendorId, uuidv7())).rejects.toMatchObject({ code: "SLOT_TAKEN" });
    await expect(hold(t, b.vendorId, b.bookingId)).rejects.toMatchObject({ code: "SLOT_TAKEN" });
  });

  it("booking.confirmed books a lapsed hold still naming the booking, and never another booking's slot", async () => {
    const t = setup();
    const b = await held(t);
    t.advance(40 * 60_000);
    await t.deliver(orderBookingEvents["booking.confirmed"], confirmed(b));
    expect(must(t.memory.state.slots.get(b.slot)).status).toBe("booked");

    const t2 = setup();
    const c = await held(t2);
    const { outcome } = await t2.deliver(
      orderBookingEvents["booking.confirmed"],
      confirmed({ vendorId: c.vendorId, bookingId: uuidv7() }),
    );
    expect(outcome).toBe("processed");
    expect(must(t2.memory.state.slots.get(c.slot))).toMatchObject({
      status: "held",
      bookingId: c.bookingId,
    });
    expect(t2.lines.some((l) => JSON.stringify(l).includes("booking_slot_not_held"))).toBe(true);
  });

  it("booking.cancelled frees the booking's slot, held or booked; a confirm arriving after it books nothing", async () => {
    const t = setup();
    const b = await held(t);
    await t.deliver(orderBookingEvents["booking.confirmed"], confirmed(b));
    await t.deliver(orderBookingEvents["booking.cancelled"], cancelled(b.bookingId));
    expect(must(t.memory.state.slots.get(b.slot))).toMatchObject({
      status: "free",
      bookingId: undefined,
    });

    const t2 = setup();
    const c = await held(t2);
    await t2.deliver(orderBookingEvents["booking.cancelled"], cancelled(c.bookingId));
    await t2.deliver(orderBookingEvents["booking.confirmed"], confirmed(c));
    expect(must(t2.memory.state.slots.get(c.slot)).status).toBe("free");
  });

  it("booking.no_show leaves the slot booked; each event id is applied once", async () => {
    const t = setup();
    const b = await held(t);
    await t.deliver(orderBookingEvents["booking.confirmed"], confirmed(b));
    const { envelope, outcome } = await t.deliver(orderBookingEvents["booking.no_show"], {
      bookingId: b.bookingId,
      ref: "B4821",
      by: "user",
      arrivedAt: AT,
      graceEndsAt: "2026-12-03T18:15:00.000Z",
    });
    expect(outcome).toBe("processed");
    expect(must(t.memory.state.slots.get(b.slot)).status).toBe("booked");
    await expect(t.h.handleEvent(JSON.parse(JSON.stringify(envelope)))).resolves.toBe("duplicate");
  });
});
