import { reviewsDisputesEvents } from "@heydovo/contracts";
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
    await expect(hold()).resolves.toEqual({
      slotId: slot,
      holdExpiresAt: new Date(t.now() + 30 * 60_000).toISOString(),
    });
    await expect(hold()).rejects.toMatchObject({ code: "SLOT_TAKEN" });
    t.advance(10 * 60_000);
    await expect(hold(must(t.memory.state.slots.get(slot)).bookingId)).resolves.toEqual({
      slotId: slot,
      holdExpiresAt: new Date(t.now() + 30 * 60_000).toISOString(),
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
    t.advance(31 * 60_000);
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
