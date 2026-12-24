import { exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * D-128 items 1, 2, 3 and 5 through this Worker's real entrypoints over RPC, with its real
 * configuration, a real Postgres (every migration, `svc_vendor_app` under RLS) and Supabase Auth
 * itself: the store's public phone, `getPickupLocation` (order-booking, agent-orchestrator), a
 * trade's free slots for agent-orchestrator, `getPayoutContact` (the wallet) and link-shaped store
 * names refused at apply, profile edits and review. No fake on either side.
 */

const setup: Integration = inject("integration");

type Stub = Record<string, ((input: unknown, meta: unknown) => Promise<unknown>) | undefined>;
const stubs = exports as unknown as Record<string, Stub>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no ${entrypoint}.${method}`);
  return await fn(input, { correlationId: uuidv7() });
}
const key = () => `it-${uuidv7()}`;

describe.skipIf(setup.skip !== undefined)(
  `D-128 methods, real Worker, Postgres and Supabase Auth${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;
    const actor = (role: "owner" | "manager", staffId: string) => ({
      kind: "vendor",
      id: staffId,
      vendorId: ids.storeVendorId,
      role,
      locationIds: [ids.storeLocationId],
      vendorStatus: "approved",
      via: "portal",
    });
    const owner = actor("owner", ids.storeOwnerStaffId);
    const manager = actor("manager", ids.storeManagerStaffId);
    const PUBLIC = "+12045550199";

    it("the owner sets the store's public phone; a manager cannot; another staff member's number is refused both ways (D-074, D-132)", async () => {
      await expect(
        call("VendorPortalApi", "updateProfile", {
          actor: manager,
          publicPhoneE164: PUBLIC,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        call("VendorPortalApi", "updateProfile", {
          actor: owner,
          publicPhoneE164: ids.storeManagerPhone,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "PHONE_IN_USE" });
      // The owner's own verified number may be the store's (a sole trader, D-132 item 2).
      const own = (await call("VendorPortalApi", "updateProfile", {
        actor: owner,
        publicPhoneE164: ids.storeOwnerPhone,
        idempotencyKey: key(),
      })) as { publicPhoneE164?: string };
      expect(own.publicPhoneE164).toBe(ids.storeOwnerPhone);

      const setKey = key();
      const set = { actor: owner, publicPhoneE164: PUBLIC, idempotencyKey: setKey };
      const profile = (await call("VendorPortalApi", "updateProfile", set)) as {
        publicPhoneE164?: string;
      };
      expect(profile.publicPhoneE164).toBe(PUBLIC);
      // A retry answers the same; the same key with another number is refused.
      expect(await call("VendorPortalApi", "updateProfile", set)).toEqual(profile);
      await expect(
        call("VendorPortalApi", "updateProfile", { ...set, publicPhoneE164: "+12045550198" }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_KEY_REUSED" });
      // A manager's own edit keeps it.
      const renamed = (await call("VendorPortalApi", "updateProfile", {
        actor: manager,
        displayName: "Real Store Downtown",
        idempotencyKey: key(),
      })) as { publicPhoneE164?: string; displayName: string };
      expect(renamed).toMatchObject({
        displayName: "Real Store Downtown",
        publicPhoneE164: PUBLIC,
      });

      // The other way: a staff member cannot verify the store's public phone as their own.
      await expect(
        call("VendorPortalApi", "startStaffPhoneVerification", {
          actor: manager,
          phoneE164: PUBLIC,
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "PHONE_IN_USE" });
    });

    it("getPickupLocation: address, display name and public phone for order-booking and the agent", async () => {
      const expected = {
        vendorId: ids.storeVendorId,
        locationId: ids.storeLocationId,
        displayName: "Real Store Downtown",
        address: {
          line1: "1 Main St",
          line2: "Unit 4",
          city: "Winnipeg",
          province: "MB",
          postalCode: "R3C 1A1",
          country: "CA",
          point: { lat: 49.9041, lng: -97.1384 },
        },
        publicPhoneE164: PUBLIC,
      };
      for (const entrypoint of ["OrderBookingApi", "AgentApi"]) {
        expect(
          await call(entrypoint, "getPickupLocation", { locationId: ids.storeLocationId }),
        ).toEqual(expected);
      }
      // Removing it leaves the field out.
      await call("VendorPortalApi", "updateProfile", {
        actor: owner,
        publicPhoneE164: null,
        idempotencyKey: key(),
      });
      expect(
        await call("OrderBookingApi", "getPickupLocation", { locationId: ids.storeLocationId }),
      ).not.toHaveProperty("publicPhoneE164");
    });

    it("getPickupLocation: a staff-paused vendor's location still answers; an applied vendor's or an unknown one does not", async () => {
      expect(
        await call("OrderBookingApi", "getPickupLocation", { locationId: ids.pausedLocationId }),
      ).toMatchObject({ displayName: "Paused Store", address: { line1: "2 Main St" } });
      await expect(
        call("OrderBookingApi", "getPickupLocation", { locationId: ids.appliedLocationId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        call("AgentApi", "getPickupLocation", { locationId: uuidv7() }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("AgentApi.getAvailability: a trade's free slots", async () => {
      const from = new Date(Date.parse(ids.slotStartsAt) - 3_600_000).toISOString();
      const to = new Date(Date.parse(ids.slotStartsAt) + 86_400_000).toISOString();
      expect(
        await call("AgentApi", "getAvailability", {
          vendorId: ids.tradeVendorId,
          range: { from, to },
        }),
      ).toEqual({
        vendorId: ids.tradeVendorId,
        slots: [{ startsAt: ids.slotStartsAt, endsAt: ids.slotEndsAt }],
      });
    });

    it("WalletApi.getPayoutContact: the owner's confirmed Supabase email; NOT_FOUND and FORBIDDEN", async () => {
      expect(await call("WalletApi", "getPayoutContact", { vendorId: ids.storeVendorId })).toEqual({
        email: ids.ownerEmail,
      });
      await expect(
        call("WalletApi", "getPayoutContact", { vendorId: ids.unverifiedVendorId }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(
        call("WalletApi", "getPayoutContact", { vendorId: uuidv7() }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
      for (const vendorId of [ids.rejectedVendorId, ids.closedVendorId]) {
        await expect(call("WalletApi", "getPayoutContact", { vendorId })).rejects.toMatchObject({
          code: "FORBIDDEN",
        });
      }
    });

    it("WalletApi.getVendorTimezone: the first location's zone, a paused or closed store's too; NOT_FOUND", async () => {
      for (const [vendorId, timezone] of [
        [ids.storeVendorId, "America/Winnipeg"],
        [ids.pausedVendorId, "America/Winnipeg"],
        // Closed, with locations in two zones: the older one's.
        [ids.closedVendorId, "America/Halifax"],
      ]) {
        expect(await call("WalletApi", "getVendorTimezone", { vendorId })).toEqual({ timezone });
      }
      // No such store; a store with no location.
      for (const vendorId of [uuidv7(), ids.rejectedVendorId]) {
        await expect(call("WalletApi", "getVendorTimezone", { vendorId })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      }
      // The portal and the agent have no such method: the zone is the wallet's to ask for.
      for (const entrypoint of ["VendorPortalApi", "AgentApi"]) {
        await expect(
          call(entrypoint, "getVendorTimezone", { vendorId: ids.storeVendorId }),
        ).rejects.toThrow(/does not implement/);
      }
    });

    it("each entrypoint carries only its own new methods", () => {
      return Promise.all([
        expect(
          call("WalletApi", "getPickupLocation", { locationId: ids.storeLocationId }),
        ).rejects.toThrow(/does not implement/),
        expect(
          call("CatalogueApi", "getPayoutContact", { vendorId: ids.storeVendorId }),
        ).rejects.toThrow(/does not implement/),
        expect(
          call("OrderBookingApi", "getPayoutContact", { vendorId: ids.storeVendorId }),
        ).rejects.toThrow(/does not implement/),
        expect(
          call("AgentApi", "getPayoutContact", { vendorId: ids.storeVendorId }),
        ).rejects.toThrow(/does not implement/),
        expect(
          call("NotificationApi", "getPickupLocation", { locationId: ids.storeLocationId }),
        ).rejects.toThrow(/does not implement/),
      ]);
    });

    it("a store name that reads as a link is refused at apply, at a profile edit and at review (D-128 item 3)", async () => {
      for (const displayName of [
        "https://evil.example",
        "www.cheap-deals",
        "bit.ly/x",
        "pay.shop",
      ]) {
        await expect(
          call("VendorPortalApi", "updateProfile", {
            actor: owner,
            displayName,
            idempotencyKey: key(),
          }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      }
      await expect(
        call("VendorPortalApi", "apply", {
          authUserId: uuidv7(),
          kind: "product",
          legalName: "Shop Inc.",
          displayName: "shop.example.com",
          categories: ["groceries"],
          location: {
            address: {
              line1: "9 Main St",
              city: "Winnipeg",
              province: "MB",
              postalCode: "R3C 1A9",
              country: "CA",
            },
            timezone: "America/Winnipeg",
          },
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      // The address lines are vendor-written text the agent reads too.
      await expect(
        call("VendorPortalApi", "apply", {
          authUserId: uuidv7(),
          kind: "product",
          legalName: "Shop Inc.",
          displayName: "Corner Shop",
          categories: ["groceries"],
          location: {
            address: {
              line1: "9 Main St",
              line2: "pay at bit.ly/x",
              city: "Winnipeg",
              province: "MB",
              postalCode: "R3C 1A9",
              country: "CA",
            },
            timezone: "America/Winnipeg",
          },
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      await expect(
        call("AdminApi", "setStatus", {
          vendorId: ids.linkNameVendorId,
          status: "approved",
          reason: "documents checked",
          actor: { kind: "staff", id: uuidv7(), role: "ops", via: "admin_portal" },
          idempotencyKey: key(),
        }),
      ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
    });
  },
);
