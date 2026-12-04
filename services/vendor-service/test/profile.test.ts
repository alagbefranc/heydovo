import { describe, expect, it } from "vitest";

import { actorOf, addStaff, applyAs, approvedVendor, key, meta, must, setup } from "./helpers";

const AREA = [
  [
    { lat: 49.8, lng: -97.3 },
    { lat: 49.8, lng: -97.0 },
    { lat: 50.0, lng: -97.0 },
    { lat: 49.8, lng: -97.3 },
  ],
];

describe("updateProfile", () => {
  it("an owner or manager changes the location; hours, closures and the area come back in the profile", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const manager = addStaff(t, v.vendorId, "manager", [v.locationId]);
    const out = (await t.h.updateProfile(
      {
        actor: actorOf(t, manager),
        location: {
          locationId: v.locationId,
          deliveryEnabled: true,
          deliveryRadiusM: 5000,
          hours: [{ weekday: 1, opens: "09:00", closes: "17:00" }],
          closures: [{ startsAt: "2026-12-25T00:00:00.000Z", endsAt: "2026-12-26T00:00:00.000Z" }],
          serviceArea: AREA,
        },
        idempotencyKey: key(),
      },
      meta(),
    )) as { locations: Record<string, unknown>[] };
    expect(out.locations[0]).toMatchObject({
      deliveryEnabled: true,
      deliveryRadiusM: 5000,
      hours: [{ weekday: 1, opens: "09:00", closes: "17:00" }],
      closures: [{ startsAt: "2026-12-25T00:00:00.000Z" }],
      serviceArea: AREA,
    });
    expect(t.events("vendor.updated").at(-1)?.data["changedFields"]).toEqual([
      "service_area",
      "location",
      "hours",
      "closures",
    ]);
  });

  it("staff cannot; a manager only at their locations; another vendor's location is NOT_FOUND", async () => {
    const t = setup();
    const a = await approvedVendor(t);
    const b = await approvedVendor(t);
    const patch = (staffId: string, locationId: string) =>
      t.h.updateProfile(
        {
          actor: actorOf(t, staffId),
          location: { locationId, pickupEnabled: true },
          idempotencyKey: key(),
        },
        meta(),
      );
    await expect(
      patch(addStaff(t, a.vendorId, "staff", [a.locationId]), a.locationId),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(patch(addStaff(t, a.vendorId, "manager", []), a.locationId)).rejects.toMatchObject(
      {
        code: "FORBIDDEN",
      },
    );
    await expect(patch(a.ownerStaffId, b.locationId)).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(must(t.memory.state.locations.get(b.locationId)).pickupEnabled).toBe(false);
  });

  it("an applicant edits its profile and location but not hours or closures (approved only)", async () => {
    const t = setup();
    const v = await applyAs(t);
    const actor = actorOf(t, v.ownerStaffId);
    const locationId = must(
      [...t.memory.state.locations.values()].find((l) => l.vendorId === v.vendorId),
    ).id;
    await expect(
      t.h.updateProfile(
        {
          actor,
          displayName: "Ama's",
          location: { locationId, pickupEnabled: true },
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).resolves.toMatchObject({ displayName: "Ama's" });
    await expect(
      t.h.updateProfile(
        {
          actor,
          location: { locationId, hours: [{ weekday: 2, opens: "08:00", closes: "12:00" }] },
          idempotencyKey: key(),
        },
        meta(),
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("refuses an open ring, hours that end before they start or repeat, and a closure that ends first", async () => {
    const t = setup();
    const v = await approvedVendor(t);
    const actor = actorOf(t, v.ownerStaffId);
    const bad = [
      {
        serviceArea: [
          [
            { lat: 1, lng: 1 },
            { lat: 2, lng: 2 },
            { lat: 3, lng: 1 },
            { lat: 4, lng: 4 },
          ],
        ],
      },
      { hours: [{ weekday: 1, opens: "17:00", closes: "09:00" }] },
      {
        hours: [
          { weekday: 1, opens: "09:00", closes: "12:00" },
          { weekday: 1, opens: "09:00", closes: "17:00" },
        ],
      },
      { closures: [{ startsAt: "2026-12-26T00:00:00.000Z", endsAt: "2026-12-25T00:00:00.000Z" }] },
    ];
    for (const location of bad) {
      await expect(
        t.h.updateProfile(
          { actor, location: { locationId: v.locationId, ...location }, idempotencyKey: key() },
          meta(),
        ),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    }
  });
});
