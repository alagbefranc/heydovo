import { vendorServiceEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { describe, expect, inject, it } from "vitest";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { PHONE_JPEG } from "../pictures";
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

    /** One vendor-service event through this Worker's real queue handler (the batch is hand-built). */
    const deliver = async (event: unknown) => {
      const outcomes: string[] = [];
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
    const about = () => ({
      actor: { kind: "system" as const },
      correlationId: uuidv7(),
      idempotencyKey: `it-${uuidv7()}`,
    });
    const pause = (vendorId: string, kind: "product" | "service") =>
      deliver(
        buildEnvelope(
          vendorServiceEvents["vendor.status_changed"],
          { data: { vendorId, kind, status: "paused", previous: "approved" }, ...about() },
          () => Date.now(),
        ),
      );
    const approve = (vendorId: string, kind: "product" | "service") =>
      deliver(
        buildEnvelope(
          vendorServiceEvents["vendor.approved"],
          { data: { vendorId, kind, status: "approved" }, ...about() },
          () => Date.now(),
        ),
      );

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
      // queue handler: its own RLS hides it, though listCandidates lists it.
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

    it("a store the catalogue has not heard of is not found; vendor.approved, through the real queue handler, makes its listing findable", async () => {
      const found = async () =>
        (
          (await call("AgentOrchestratorApi", "searchProducts", {
            query: "kilishi",
            userPoint: HOME,
            fulfilment: "delivery",
            limit: 5,
          })) as { items: { productId: string }[] }
        ).items.map((i) => i.productId);
      const { productId } = await list(ids.newVendorId, ids.newLocationId, { name: "Kilishi" });
      expect(await found()).toEqual([]);
      await approve(ids.newVendorId, "product");
      expect(await found()).toEqual([productId]);
    });

    it("D-209: an owner whose staff record names no location adds, lists and reads a product; another store's location is NOT_FOUND (real getVendor)", async () => {
      const actor = owner(ids.storeVendorId, []);
      const { productId } = await list(ids.storeVendorId, ids.storeLocationId, {
        actor,
        name: "Plantain chips",
        sizeLabel: "200 g",
      });
      const page = (await call("VendorPortalApi", "listVendorProducts", { actor })) as {
        items: { productId: string; sizeLabel?: string }[];
      };
      expect(page.items.find((i) => i.productId === productId)).toMatchObject({
        sizeLabel: "200 g",
      });
      await expect(
        call("VendorPortalApi", "getVendorProduct", { actor, productId }),
      ).resolves.toMatchObject({
        productId,
        locationId: ids.storeLocationId,
        name: "Plantain chips",
        taxCategory: "basic_grocery",
        imageKeys: [],
      });
      await expect(
        list(ids.storeVendorId, ids.farLocationId, { actor, name: "Elsewhere" }),
      ).rejects.toMatchObject({ code: "NOT_FOUND" });
    });

    it("D-209: a staff member marks a product sold out and back, under RLS; the customer's search follows", async () => {
      const { productId } = await list(ids.storeVendorId, ids.storeLocationId, {
        name: "Zobo drink",
        stockQty: 0,
      });
      const staff = { ...owner(ids.storeVendorId, [ids.storeLocationId]), role: "staff" };
      const set = (inStock: boolean) =>
        call("VendorPortalApi", "setProductStock", {
          actor: staff,
          productId,
          inStock,
          idempotencyKey: `it-${uuidv7()}`,
        });
      const live = async () =>
        (
          (await call("OrderBookingApi", "getProducts", { ids: [productId] })) as {
            items: Record<string, unknown>[];
          }
        ).items[0];
      await expect(set(false)).resolves.toEqual({ productId, inStock: false });
      expect(await live()).toMatchObject({ inStock: false, stockQty: 0 });
      await expect(set(true)).resolves.toEqual({ productId, inStock: true });
      expect(await live()).toMatchObject({ inStock: true });
      expect(await live()).not.toHaveProperty("stockQty");
      await expect(
        call("VendorPortalApi", "getVendorProduct", { actor: staff, productId }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    });

    it("D-209: a photo through the real bindings: re-encoded, kept in the bucket, read back small, removed with the listing's change", async () => {
      const actor = owner(ids.storeVendorId, []);
      const { productId } = await list(ids.storeVendorId, ids.storeLocationId, {
        name: "Suya spice",
      });
      const upload = {
        actor,
        productId,
        contentType: "image/jpeg",
        contentBase64: PHONE_JPEG,
        idempotencyKey: `it-${uuidv7()}`,
      };
      const added = (await call("VendorPortalApi", "uploadProductImage", upload)) as {
        imageKey: string;
        imageKeys: string[];
      };
      await expect(call("VendorPortalApi", "uploadProductImage", upload)).resolves.toEqual(added);
      const folder = `vendors/${ids.storeVendorId}/products/${productId}/`;
      const files = async () =>
        (await env.PRODUCT_IMAGES.list({ prefix: folder })).objects.map((o) => o.key);
      expect(await files()).toHaveLength(2);
      const kept = await (await env.PRODUCT_IMAGES.get(added.imageKey))?.text();
      expect(kept).not.toContain("SecretCam");
      const shown = (await call("VendorPortalApi", "getProductImages", {
        actor,
        images: [{ productId, imageKey: added.imageKey }],
      })) as { items: { imageKey: string; contentBase64: string }[] };
      expect(shown.items).toHaveLength(1);
      expect(shown.items[0]?.contentBase64.startsWith("/9j/")).toBe(true);

      const listing = (await call("VendorPortalApi", "getVendorProduct", {
        actor,
        productId,
      })) as Record<string, unknown>;
      expect(listing["imageKeys"]).toEqual([added.imageKey]);
      const { updatedAt: _at, ...fields } = listing;
      await call("VendorPortalApi", "upsertProduct", {
        actor,
        ...fields,
        imageKeys: [],
        idempotencyKey: `it-${uuidv7()}`,
      });
      expect(await files()).toEqual([]);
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
