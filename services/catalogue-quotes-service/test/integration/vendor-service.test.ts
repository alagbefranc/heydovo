import { exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * The VENDOR_SERVICE binding against vendor-service's real Worker and a real Postgres (RLS, the
 * real migrations), through this Worker's own entrypoints with its real configuration: no fake on
 * either side. Added beside (not yet replacing) test/search.test.ts and test/finder.test.ts, which
 * check the same paths with packages/sdk's typed fake of vendor-service and the in-memory store.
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

    it("searchProducts: real candidates and profile; a paused vendor's listing never shows", async () => {
      for (const [vendorId, locationId] of [
        [ids.storeVendorId, ids.storeLocationId],
        [ids.pausedVendorId, ids.pausedLocationId],
      ] as const) {
        await call("VendorPortalApi", "upsertProduct", {
          actor: owner(vendorId, [locationId]),
          locationId,
          name: "Garri (white)",
          category: "groceries",
          priceCents: 899,
          taxCategory: "basic_grocery",
          inStock: true,
          idempotencyKey: `it-${uuidv7()}`,
        });
      }
      const out = (await call("AgentOrchestratorApi", "searchProducts", {
        query: "garri",
        userPoint: HOME,
        fulfilment: "delivery",
        limit: 5,
      })) as { items: { vendorId: string; distanceM: number }[] };
      expect(out.items.map((i) => i.vendorId)).toEqual([ids.storeVendorId]);
      // vendor-service's figures: its display name, rating and the PostGIS distance (about 1 km).
      expect(out.items[0]).toMatchObject({
        vendorName: "Real Store",
        rating: { avg: 4.5, count: 12 },
        locationId: ids.storeLocationId,
      });
      expect(out.items[0]?.distanceM).toBeGreaterThan(900);
      expect(out.items[0]?.distanceM).toBeLessThan(1200);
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
  },
);
