import { vendorServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * The VENDOR_SERVICE binding against vendor-service's real Worker and a real Postgres (RLS, the
 * real migrations), through this Worker's own entrypoints with its real configuration: no fake on
 * either side. It replaced the stand-in tests in test/finder.test.ts that checked the same
 * behaviour with packages/sdk's typed fake of vendor-service and the in-memory store (D-126 item 3).
 */

const setup: Integration = inject("integration");
const HOME = { lat: 49.8951, lng: -97.1384 };
/** Vancouver: no seeded vendor serves it. */
const FAR = { lat: 49.2827, lng: -123.1207 };

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub>;
const meta = () => ({ correlationId: uuidv7() });
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no ${entrypoint}.${method}`);
  return await fn(input, meta());
}

describe.skipIf(setup.skip !== undefined)(
  `vendor-service binding, real Worker and database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;
    const owner = (vendorId: string, locationIds: string[]) => ({
      kind: "vendor",
      id: uuidv7(),
      vendorId,
      role: "owner",
      locationIds,
      vendorStatus: "approved",
      via: "portal",
    });

    /** vendor-service's `vendor.status_changed` to paused, through this Worker's real queue handler. */
    const pause = async (vendorId: string, kind: "product" | "service") => {
      const outcomes: string[] = [];
      const event = buildEnvelope(
        vendorServiceEvents["vendor.status_changed"],
        {
          data: { vendorId, kind, status: "paused", previous: "approved" },
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: `it-${uuidv7()}`,
        },
        () => Date.now(),
      );
      await worker.queue(
        {
          queue: "it",
          messages: [
            {
              id: uuidv7(),
              timestamp: new Date(),
              body: JSON.parse(JSON.stringify(event)) as unknown,
              attempts: 1,
              ack: () => outcomes.push("ack"),
              retry: () => outcomes.push("retry"),
            },
          ],
          ackAll: () => undefined,
          retryAll: () => undefined,
        } as never,
        env,
      );
      expect(outcomes).toEqual(["ack"]);
    };

    const list = async (vendorId: string, locationId: string, over: Record<string, unknown> = {}) =>
      (await call("VendorPortalApi", "upsertProduct", {
        actor: owner(vendorId, [locationId]),
        locationId,
        name: "Garri (white)",
        category: "groceries",
        priceCents: 899,
        taxCategory: "basic_grocery",
        inStock: true,
        idempotencyKey: `it-${uuidv7()}`,
        ...over,
      })) as { productId: string };

    it("searchProducts: real candidates and profile; hides a paused vendor, a store out of range, inactive and out-of-stock listings", async () => {
      const shown = await list(ids.storeVendorId, ids.storeLocationId);
      await list(ids.storeVendorId, ids.storeLocationId, { name: "Garri old", active: false });
      await list(ids.storeVendorId, ids.storeLocationId, { name: "Garri yellow", inStock: false });
      await list(ids.pausedVendorId, ids.pausedLocationId);
      await list(ids.farVendorId, ids.farLocationId);
      // Listed while approved, then paused by vendor-service's event through this Worker's real
      // queue handler (no Queue is bound yet): its own RLS hides it, though listCandidates lists it.
      await list(ids.cachedPausedVendorId, ids.cachedPausedLocationId);
      await pause(ids.cachedPausedVendorId, "product");
      const out = (await call("AgentOrchestratorApi", "searchProducts", {
        query: "garri",
        userPoint: HOME,
        fulfilment: "delivery",
        limit: 5,
      })) as { items: { productId: string; distanceM: number }[] };
      expect(out.items.map((i) => i.productId)).toEqual([shown.productId]);
      // vendor-service's figures: its display name, rating and the PostGIS distance (about 1 km).
      expect(out.items[0]).toMatchObject({
        vendorName: "Real Store",
        rating: { avg: 4.5, count: 12 },
        locationId: ids.storeLocationId,
      });
      expect(out.items[0]?.distanceM).toBeGreaterThan(900);
      expect(out.items[0]?.distanceM).toBeLessThan(1200);
      // One hit per store, so the inactive and out-of-stock listings are searched by their own
      // words: nothing (an active listing found by its own word shows the search does match).
      const only = async (query: string) =>
        (
          (await call("AgentOrchestratorApi", "searchProducts", {
            query,
            userPoint: HOME,
            fulfilment: "delivery",
            limit: 5,
          })) as { items: { productId: string }[] }
        ).items.map((i) => i.productId);
      const rice = await list(ids.storeVendorId, ids.storeLocationId, { name: "Ofada rice" });
      expect(await only("ofada")).toEqual([rice.productId]);
      expect(await only("old")).toEqual([]);
      expect(await only("yellow")).toEqual([]);
    });

    it("searchProducts where no vendor serves the point is NOT_SERVED (real listCandidates)", async () => {
      await expect(
        call("McpConnectorApi", "searchProducts", {
          query: "garri",
          userPoint: FAR,
          fulfilment: "delivery",
          limit: 5,
        }),
      ).rejects.toMatchObject({ code: "NOT_SERVED" });
    });

    it("searchServices where no trade serves the point is NOT_SERVED (real listCandidates)", async () => {
      await expect(
        call("AgentOrchestratorApi", "searchServices", {
          need: "leak repair",
          userPoint: FAR,
          at: new Date().toISOString(),
          emergency: false,
        }),
      ).rejects.toMatchObject({ code: "NOT_SERVED" });
    });

    it("searchServices: the trade from listCandidates, its first free slot from getAvailability", async () => {
      await call("VendorPortalApi", "upsertService", {
        actor: owner(ids.tradeVendorId, []),
        category: "plumbing",
        name: "Leak repair",
        pricingType: "hourly",
        hourlyRateCents: 9000,
        calloutFeeCents: 5000,
        idempotencyKey: `it-${uuidv7()}`,
      });
      const at = new Date(Date.parse(ids.slotStartsAt) - 30 * 60_000).toISOString();
      const out = (await call("AgentOrchestratorApi", "searchServices", {
        need: "leak repair",
        category: "plumbing",
        userPoint: HOME,
        at,
        emergency: false,
      })) as { items: Record<string, unknown>[] };
      expect(out.items).toHaveLength(1);
      expect(out.items[0]).toMatchObject({
        vendorId: ids.tradeVendorId,
        vendorName: "Real Plumbing",
        arrivalAt: ids.slotStartsAt,
      });
    });

    // Last: it pauses the trade vendor, which the searchServices test above needs approved.
    it("getService (D-138): a booking summary's fees from the real database; NOT_FOUND for unknown or inactive; a paused vendor reported", async () => {
      const upsert = async (over: Record<string, unknown>) =>
        (await call("VendorPortalApi", "upsertService", {
          actor: owner(ids.tradeVendorId, []),
          category: "plumbing",
          name: "Réparation de fuite",
          pricingType: "hourly",
          hourlyRateCents: 9000,
          calloutFeeCents: 5000,
          idempotencyKey: `it-${uuidv7()}`,
          ...over,
        })) as { serviceId: string };
      const withEmergency = await upsert({ emergencyCalloutFeeCents: 12000 });
      const plain = await upsert({ name: "Drain cleaning" });
      const inactive = await upsert({ name: "Old listing", active: false });
      await expect(
        call("OrderBookingApi", "getService", { serviceId: withEmergency.serviceId }),
      ).resolves.toEqual({
        serviceId: withEmergency.serviceId,
        vendorId: ids.tradeVendorId,
        name: "Réparation de fuite",
        calloutFeeCents: 5000,
        emergencyCalloutFeeCents: 12000,
        vendorApproved: true,
      });
      await expect(
        call("OrderBookingApi", "getService", { serviceId: plain.serviceId }),
      ).resolves.toMatchObject({ name: "Drain cleaning", emergencyCalloutFeeCents: null });
      for (const serviceId of [inactive.serviceId, uuidv7()]) {
        await expect(call("OrderBookingApi", "getService", { serviceId })).rejects.toMatchObject({
          code: "NOT_FOUND",
        });
      }
      await pause(ids.tradeVendorId, "service");
      await expect(
        call("OrderBookingApi", "getService", { serviceId: plain.serviceId }),
      ).resolves.toMatchObject({ vendorApproved: false });
    });
  },
);
