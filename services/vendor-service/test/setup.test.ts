import { describe, expect, it } from "vitest";

import {
  actorOf,
  addStaff,
  applyAs,
  approvedVendor,
  key,
  locationOf,
  meta,
  must,
  setup,
} from "./helpers";
import { uuidv7 } from "../src/lib/ids";
import type { T } from "./helpers";

/** Get started step 2 for a store not yet approved (D-191): saveSetup and getSetup. */

const HOURS = [
  { weekday: 1, opens: "09:00", closes: "18:00" },
  { weekday: 6, opens: "10:00", closes: "23:59" },
];

const save = (t: T, actor: unknown, body: Record<string, unknown>) =>
  t.h.saveSetup({ actor, hours: HOURS, idempotencyKey: key(), ...body }, meta());

describe("saveSetup and getSetup", () => {
  it("an applied store saves its ways, prep time and hours, reads them back, and vendor.updated says so", async () => {
    const t = setup();
    const v = await applyAs(t);
    const actor = actorOf(t, v.ownerStaffId);
    const location = locationOf(t, v.vendorId);
    const saved = await save(t, actor, { ways: ["delivery", "pickup"], prepMinutes: 20 });
    const expected = {
      locationId: location.id,
      ways: ["pickup", "delivery"],
      prepMinutes: 20,
      hours: HOURS,
    };
    expect(saved).toEqual(expected);
    expect(await t.h.getSetup({ actor }, meta())).toEqual(expected);
    expect(t.events("vendor.updated").at(-1)?.data["changedFields"]).toEqual(["location", "hours"]);
  });

  it("a trade under review saves both places with a travel radius; a second save replaces the first", async () => {
    const t = setup();
    const v = await applyAs(t, { kind: "service", categories: ["plumbing"] });
    must(t.memory.state.vendors.get(v.vendorId)).status = "under_review";
    const actor = actorOf(t, v.ownerStaffId);
    await save(t, actor, { ways: ["customer_place", "vendor_place"], travelRadiusM: 15_000 });
    const out = await save(t, actor, {
      ways: ["vendor_place"],
      hours: [{ weekday: 2, opens: "08:00", closes: "12:00" }],
    });
    expect(out).toEqual({
      locationId: locationOf(t, v.vendorId).id,
      ways: ["vendor_place"],
      hours: [{ weekday: 2, opens: "08:00", closes: "12:00" }],
    });
  });

  it("nothing saved yet reads as no ways and no hours", async () => {
    const t = setup();
    const v = await applyAs(t);
    expect(await t.h.getSetup({ actor: actorOf(t, v.ownerStaffId) }, meta())).toEqual({
      locationId: locationOf(t, v.vendorId).id,
      ways: [],
      hours: [],
    });
  });

  it("a way, prep time or radius that does not fit the kind, a customer's place without a radius, or bad hours: VALIDATION_FAILED", async () => {
    const t = setup();
    const store = actorOf(t, (await applyAs(t)).ownerStaffId);
    const trade = actorOf(t, (await applyAs(t, { kind: "service" })).ownerStaffId);
    for (const [actor, body] of [
      [store, { ways: ["vendor_place"] }],
      [store, { ways: ["pickup"], travelRadiusM: 5000 }],
      [trade, { ways: ["pickup"] }],
      [trade, { ways: ["vendor_place"], prepMinutes: 20 }],
      [trade, { ways: ["customer_place"] }],
      [store, { ways: ["pickup"], hours: [{ weekday: 1, opens: "18:00", closes: "09:00" }] }],
      [store, { ways: ["pickup"], hours: [HOURS[0], HOURS[0]] }],
    ] as const) {
      await expect(save(t, actor, body)).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  });

  it("approved, paused, rejected and closed stores are FORBIDDEN on both (an approved store uses updateProfile)", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    for (const status of ["approved", "paused", "rejected", "closed"] as const) {
      must(t.memory.state.vendors.get(v.vendorId)).status = status;
      const actor = actorOf(t, v.ownerStaffId);
      await expect(save(t, actor, { ways: ["pickup"] })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(t.h.getSetup({ actor }, meta())).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
    expect(t.memory.state.hours).toEqual([]);
  });

  it("a session still saying under review after staff moved the store on is FORBIDDEN: the row decides", async () => {
    const t = setup();
    const v = await applyAs(t);
    const stale = { ...actorOf(t, v.ownerStaffId), vendorStatus: "under_review" };
    for (const status of ["approved", "paused", "rejected"] as const) {
      must(t.memory.state.vendors.get(v.vendorId)).status = status;
      await expect(save(t, stale, { ways: ["pickup"] })).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(t.h.getSetup({ actor: stale }, meta())).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    }
    expect(t.memory.state.hours).toEqual([]);
  });

  it("the staff role cannot save; a manager only at their location", async () => {
    const t = setup();
    const v = await applyAs(t);
    const location = locationOf(t, v.vendorId).id;
    await expect(
      save(t, actorOf(t, addStaff(t, v.vendorId, "staff", [location])), { ways: ["pickup"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      save(t, actorOf(t, addStaff(t, v.vendorId, "manager", [])), { ways: ["pickup"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      save(t, actorOf(t, addStaff(t, v.vendorId, "manager", [location])), { ways: ["pickup"] }),
    ).resolves.toMatchObject({ ways: ["pickup"] });
  });

  it("the store is the actor's: another applicant's store is never touched, a store with no location is NOT_FOUND", async () => {
    const t = setup();
    const a = await applyAs(t);
    const b = await applyAs(t);
    await save(t, actorOf(t, a.ownerStaffId), { ways: ["pickup"] });
    expect(t.memory.state.hours.every((h) => h.locationId === locationOf(t, a.vendorId).id)).toBe(
      true,
    );
    expect(await t.h.getSetup({ actor: actorOf(t, b.ownerStaffId) }, meta())).toMatchObject({
      locationId: locationOf(t, b.vendorId).id,
      hours: [],
    });
    const ghost = { ...actorOf(t, a.ownerStaffId), vendorId: uuidv7() };
    await expect(save(t, ghost, { ways: ["pickup"] })).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("a retry with the same key answers the same; another body under it is refused", async () => {
    const t = setup();
    const actor = actorOf(t, (await applyAs(t)).ownerStaffId);
    const body = { actor, ways: ["pickup"], hours: HOURS, idempotencyKey: key() };
    const first = await t.h.saveSetup(body, meta());
    expect(await t.h.saveSetup(body, meta())).toEqual(first);
    await expect(t.h.saveSetup({ ...body, ways: ["delivery"] }, meta())).rejects.toMatchObject({
      code: "IDEMPOTENCY_KEY_REUSED",
    });
  });
});
