import { exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * Get started step 2 (D-190) through this Worker's real `VendorPortalApi` over RPC, against a real
 * Postgres (every migration, `svc_vendor_app` under RLS): an applied kitchen and a trade under
 * review save and read back their ways and hours (locations with no point yet, as apply leaves
 * them); another store's rows are never reached; approved, paused and rejected stores, the staff
 * role and a manager elsewhere are refused; a retry answers the same. No fake on either side.
 */

const setup: Integration = inject("integration");

type Stub = Record<string, ((input: unknown, meta: unknown) => Promise<unknown>) | undefined>;
const stubs = exports as unknown as Record<string, Stub>;
async function call(method: string, input: unknown): Promise<unknown> {
  const fn = stubs["VendorPortalApi"]?.[method];
  if (fn === undefined) throw new Error(`no VendorPortalApi.${method}`);
  return await fn(input, { correlationId: uuidv7() });
}
const key = () => `it-${uuidv7()}`;
const HOURS = [
  { weekday: 1, opens: "09:00", closes: "18:00" },
  { weekday: 5, opens: "11:00", closes: "23:59" },
];

describe.skipIf(setup.skip !== undefined)(
  `Get started step 2, real Worker and Postgres${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;
    const actor = (
      vendorId: string,
      id: string,
      vendorStatus: string,
      role = "owner",
      locationIds: string[] = [],
    ) => ({ kind: "vendor", id, vendorId, role, locationIds, vendorStatus, via: "portal" });
    const kitchen = actor(ids.setupStoreVendorId, ids.setupStoreOwnerStaffId, "applied");
    const trade = actor(
      ids.setupTradeVendorId,
      ids.setupTradeManagerStaffId,
      "under_review",
      "manager",
      [ids.setupTradeLocationId],
    );

    it("an applied kitchen saves pickup, delivery, prep time and hours, and reads them back", async () => {
      const body = {
        actor: kitchen,
        ways: ["delivery", "pickup"],
        prepMinutes: 20,
        hours: HOURS,
        idempotencyKey: key(),
      };
      const expected = {
        locationId: ids.setupStoreLocationId,
        ways: ["pickup", "delivery"],
        prepMinutes: 20,
        hours: HOURS,
      };
      expect(await call("saveSetup", body)).toEqual(expected);
      expect(await call("getSetup", { actor: kitchen })).toEqual(expected);
      // A retry answers the same; the same key with another body is refused.
      expect(await call("saveSetup", body)).toEqual(expected);
      await expect(call("saveSetup", { ...body, prepMinutes: 30 })).rejects.toMatchObject({
        code: "IDEMPOTENCY_KEY_REUSED",
      });
    });

    it("a trade under review (its manager) saves both places and a radius, then only its place", async () => {
      await call("saveSetup", {
        actor: trade,
        ways: ["customer_place", "vendor_place"],
        travelRadiusM: 25_000,
        hours: HOURS,
        idempotencyKey: key(),
      });
      expect(await call("getSetup", { actor: trade })).toEqual({
        locationId: ids.setupTradeLocationId,
        ways: ["vendor_place", "customer_place"],
        travelRadiusM: 25_000,
        hours: HOURS,
      });
      const only = [{ weekday: 2, opens: "10:00", closes: "14:00" }];
      expect(
        await call("saveSetup", {
          actor: trade,
          ways: ["vendor_place"],
          hours: only,
          idempotencyKey: key(),
        }),
      ).toEqual({ locationId: ids.setupTradeLocationId, ways: ["vendor_place"], hours: only });
    });

    it("the store is the session's: an actor naming another store never reads or writes this one's rows", async () => {
      const before = await call("getSetup", { actor: kitchen });
      // A trade actor sending the kitchen's ways is refused for its own kind, not applied to the kitchen.
      await expect(
        call("saveSetup", { actor: trade, ways: ["pickup"], hours: HOURS, idempotencyKey: key() }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      // A store id that is no store: NOT_FOUND, nothing written anywhere.
      await expect(
        call("saveSetup", {
          actor: { ...kitchen, vendorId: uuidv7() },
          ways: ["pickup"],
          hours: HOURS,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      // A forged field beside the actor is refused by the contract (VALIDATION_FAILED).
      await expect(
        call("saveSetup", {
          actor: kitchen,
          vendorId: ids.setupTradeVendorId,
          ways: ["pickup"],
          hours: HOURS,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      expect(await call("getSetup", { actor: kitchen })).toEqual(before);
    });

    it("approved, paused and rejected stores, the staff role and a manager elsewhere are refused", async () => {
      for (const who of [
        actor(ids.storeVendorId, ids.storeOwnerStaffId, "approved"),
        actor(ids.pausedVendorId, uuidv7(), "paused"),
        actor(ids.rejectedVendorId, uuidv7(), "rejected"),
      ]) {
        await expect(
          call("saveSetup", { actor: who, ways: ["pickup"], hours: HOURS, idempotencyKey: key() }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(call("getSetup", { actor: who })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      // A session still saying under review for a store staff have approved, paused or rejected:
      // the row decides (RLS sees only the session's claim).
      for (const vendorId of [ids.storeVendorId, ids.pausedVendorId, ids.rejectedVendorId]) {
        const stale = actor(vendorId, uuidv7(), "under_review");
        await expect(
          call("saveSetup", {
            actor: stale,
            ways: ["pickup"],
            hours: HOURS,
            idempotencyKey: key(),
          }),
        ).rejects.toMatchObject({ code: "FORBIDDEN" });
        await expect(call("getSetup", { actor: stale })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
      await expect(
        call("saveSetup", {
          actor: { ...kitchen, role: "staff" },
          ways: ["pickup"],
          hours: HOURS,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        call("saveSetup", {
          actor: { ...trade, locationIds: [] },
          ways: ["vendor_place"],
          hours: HOURS,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });
  },
);
