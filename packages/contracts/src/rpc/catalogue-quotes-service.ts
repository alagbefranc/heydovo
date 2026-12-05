import { z } from "zod";

import { Fulfilment, VendorActor } from "../common/domain";
import {
  Cents,
  IdempotencyKey,
  IsoUtc,
  page,
  Period,
  Point,
  PositiveCents,
  text,
  Uuid,
} from "../common/primitives";
import { CategorySlug } from "./vendor-service";
import { defineMethods, VendorPageRequest, viaVendorSession } from "./define";

/**
 * catalogue-quotes-service: products, services offered, quotes and ranking (docs/ALGORITHMS.md
 * §1, §2). Every name, description and quote note is vendor-written text: untrusted data that the
 * agent wraps before the model sees it.
 */

export const ServicePricingType = z.enum(["fixed", "hourly", "quote"]).meta({
  id: "ServicePricingType",
});

export const QuoteStatus = z
  .enum(["requested", "quoted", "accepted", "declined", "expired"])
  .meta({ id: "QuoteStatus" });

/** A tax category the province rules in config apply to (§3). */
const TaxCategory = z.string().regex(/^[a-z][a-z0-9_]{1,39}$/);

/** A key in the private R2 bucket (product images, customer photos). */
const R2Key = text(300);

/** The six ranking signals of §1, each weight 0..1. */
export const RankingWeights = z
  .object({
    proximity: z.number().min(0).max(1),
    eta: z.number().min(0).max(1),
    price: z.number().min(0).max(1),
    rating: z.number().min(0).max(1),
    reliability: z.number().min(0).max(1),
    familiarity: z.number().min(0).max(1),
  })
  .meta({ id: "RankingWeights" });

const Rating = z.object({ avg: z.number().min(1).max(5), count: z.int().min(0) });

const ProductHit = z.object({
  productId: Uuid,
  vendorId: Uuid,
  locationId: Uuid,
  vendorName: text(80),
  name: text(120),
  sizeLabel: text(40).optional(),
  /** The price now, sale applied. */
  priceCents: Cents,
  inStock: z.boolean(),
  distanceM: z.int().min(0),
  /** Present for the top few, which get a travel time or a courier quote (§1, step 2). */
  etaMinutes: z.int().min(0).max(1440).optional(),
  deliveryFeeCents: Cents.optional(),
  rating: Rating.optional(),
  score: z.number().min(0).max(1),
});

const ServiceHit = z.object({
  serviceId: Uuid,
  vendorId: Uuid,
  vendorName: text(80),
  name: text(120),
  category: CategorySlug,
  pricingType: ServicePricingType,
  priceCents: Cents.optional(),
  hourlyRateCents: Cents.optional(),
  /** The emergency call-out fee when the search was for an emergency. */
  calloutFeeCents: Cents,
  arrivalAt: IsoUtc.optional(),
  distanceM: z.int().min(0),
  rating: Rating.optional(),
  score: z.number().min(0).max(1),
});

const LiveProduct = z.object({
  productId: Uuid,
  vendorId: Uuid,
  locationId: Uuid,
  name: text(120),
  priceCents: Cents,
  taxCategory: TaxCategory,
  inStock: z.boolean(),
  stockQty: z.int().min(0).max(100_000).optional(),
  active: z.boolean(),
});

const QuoteResult = z.object({
  quoteId: Uuid,
  status: QuoteStatus,
  vendorId: Uuid,
  serviceId: Uuid.optional(),
  amountCents: PositiveCents,
  validUntil: IsoUtc,
});

export const catalogueQuotesMethods = defineMethods("catalogue-quotes-service", {
  searchProducts: {
    kind: "read",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({
      query: text(200),
      userPoint: Point,
      fulfilment: Fulfilment,
      limit: z.int().min(1).max(20),
    }),
    output: z.object({ items: z.array(ProductHit).max(20) }),
    errors: ["VALIDATION_FAILED", "NOT_SERVED"],
    shape: "mixed",
  },

  searchServices: {
    kind: "read",
    callers: ["agent-orchestrator", "mcp-connector-service"],
    input: z.strictObject({
      need: text(300),
      category: CategorySlug.optional(),
      userPoint: Point,
      at: IsoUtc,
      emergency: z.boolean(),
    }),
    output: z.object({ items: z.array(ServiceHit).max(10) }),
    errors: ["VALIDATION_FAILED", "NOT_SERVED"],
    shape: "mixed",
  },

  getProducts: {
    kind: "read",
    callers: ["order-booking-service"],
    input: z.strictObject({ ids: z.array(Uuid).min(1).max(50) }),
    /** Live price and stock for draft re-checks. An unknown id is left out of `items`. */
    output: z.object({ items: z.array(LiveProduct).max(50) }),
    errors: ["VALIDATION_FAILED"],
    shape: "mixed",
  },

  getService: {
    kind: "read",
    callers: ["order-booking-service"],
    input: z.strictObject({ serviceId: Uuid }),
    /** What a booking summary needs; `name` is vendor-written (one name, as the vendor typed it). */
    output: z.object({
      serviceId: Uuid,
      vendorId: Uuid,
      name: text(120),
      calloutFeeCents: Cents,
      /** null when the trade set no emergency call-out fee. */
      emergencyCalloutFeeCents: Cents.nullable(),
      /** false while the vendor is not approved (paused, closed...): order-booking refuses (D-040). */
      vendorApproved: z.boolean(),
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "D-138 (added after v1). On the `OrderBookingApi` entrypoint. NOT_FOUND for an unknown service or an inactive listing. A vendor not approved is answered with `vendorApproved: false`: order-booking must refuse the booking (D-040). `name` is vendor-written, untrusted data.",
  },

  upsertProduct: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      /** Absent to create. */
      productId: Uuid.optional(),
      locationId: Uuid,
      name: text(120),
      description: text(1000).optional(),
      category: CategorySlug,
      brand: text(80).optional(),
      sizeLabel: text(40).optional(),
      unit: text(20).optional(),
      priceCents: PositiveCents,
      salePriceCents: PositiveCents.optional(),
      saleStartsAt: IsoUtc.optional(),
      saleEndsAt: IsoUtc.optional(),
      taxCategory: TaxCategory,
      inStock: z.boolean(),
      stockQty: z.int().min(0).max(100_000).optional(),
      imageKeys: z.array(R2Key).max(10).optional(),
      active: z.boolean().default(true),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ productId: Uuid, created: z.boolean() }),
    errors: ["NOT_FOUND", "RESTRICTED_ITEM", "VALIDATION_FAILED"],
    shape: "designed",
    note: "The service checks that the sale price is below the price and that the location belongs to the vendor. [CONFIRM] how product images are uploaded (no catalogue upload method exists).",
  },

  bulkUpload: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      locationId: Uuid,
      format: z.enum(["csv", "xlsx"]),
      contentBase64: z
        .string()
        .regex(/^[A-Za-z0-9+/]+={0,2}$/)
        .max(4_000_000),
      idempotencyKey: IdempotencyKey,
    }),
    /** All or nothing: with any row error nothing is applied (`applied: false`). */
    output: z.object({
      applied: z.boolean(),
      created: z.int().min(0),
      updated: z.int().min(0),
      errors: z
        .array(
          z.object({
            row: z.int().min(1),
            field: text(60).optional(),
            message: text(200),
          }),
        )
        .max(500),
    }),
    errors: ["VALIDATION_FAILED", "NOT_FOUND"],
    shape: "designed",
    note: "Designed: the file travels inline (about 3 MB at most) and the upload is all or nothing. [CONFIRM] the size limit and the template columns.",
  },

  upsertService: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      /** Absent to create. */
      serviceId: Uuid.optional(),
      category: CategorySlug,
      name: text(120),
      description: text(1000).optional(),
      pricingType: ServicePricingType,
      priceCents: PositiveCents.optional(),
      hourlyRateCents: PositiveCents.optional(),
      minHours: z.number().multipleOf(0.25).min(0).max(24).optional(),
      calloutFeeCents: Cents,
      emergencyCalloutFeeCents: Cents.optional(),
      /** 15000 = 1.5× after hours. */
      afterHoursMultiplierBps: z.int().min(10_000).max(30_000).optional(),
      active: z.boolean().default(true),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ serviceId: Uuid, created: z.boolean() }),
    errors: ["NOT_FOUND", "VALIDATION_FAILED", "NOT_ELIGIBLE"],
    shape: "designed",
    note: "NOT_ELIGIBLE: the vendor has no valid licence for this category (§1).",
  },

  listVendorProducts: {
    kind: "read",
    callers: [],
    // Staff may see the catalogue (to update stock, AUTH.md §7); the vendor comes from the actor.
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      status: z
        .array(z.enum(["active", "inactive", "out_of_stock"]))
        .min(1)
        .max(3)
        .optional(),
      locationId: Uuid.optional(),
      /** Updated on or after / before (vendor's calendar days). */
      period: Period.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    output: page(
      z.object({
        productId: Uuid,
        locationId: Uuid,
        name: text(120),
        category: CategorySlug,
        priceCents: PositiveCents,
        salePriceCents: PositiveCents.optional(),
        inStock: z.boolean(),
        stockQty: z.int().min(0).max(100_000).optional(),
        active: z.boolean(),
        updatedAt: IsoUtc,
      }),
    ),
    errors: ["FORBIDDEN"],
    shape: "designed",
    note: "AUTH.md §7 lets vendor staff change stock only; there is no stock-only method yet.",
  },

  listVendorServices: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      status: z
        .array(z.enum(["active", "inactive"]))
        .min(1)
        .max(2)
        .optional(),
      period: Period.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    output: page(
      z.object({
        serviceId: Uuid,
        category: CategorySlug,
        name: text(120),
        pricingType: ServicePricingType,
        priceCents: PositiveCents.optional(),
        hourlyRateCents: PositiveCents.optional(),
        calloutFeeCents: Cents,
        active: z.boolean(),
        updatedAt: IsoUtc,
      }),
    ),
    errors: ["FORBIDDEN"],
    shape: "designed",
  },

  createQuoteRequest: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({
      userId: Uuid,
      vendorId: Uuid,
      serviceId: Uuid.optional(),
      description: text(1000),
      photoKeys: z.array(R2Key).max(5),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ quoteId: Uuid, status: z.literal("requested") }),
    errors: ["NOT_FOUND", "VENDOR_CLOSED", "VENDOR_NOT_APPROVED"],
    shape: "designed",
    note: "One request per vendor (quote_requests.vendor_id).",
  },

  submitQuote: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      quoteId: Uuid,
      actor: VendorActor,
      amountCents: PositiveCents,
      validUntil: IsoUtc,
      note: text(500).optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: QuoteResult,
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "QUOTE_EXPIRED"],
    shape: "designed",
    note: "[CONFIRM] whether amountCents is before tax (designed: before tax, like every subtotal).",
  },

  acceptQuote: {
    kind: "write",
    callers: ["agent-orchestrator"],
    input: z.strictObject({ userId: Uuid, quoteId: Uuid, idempotencyKey: IdempotencyKey }),
    output: QuoteResult,
    errors: ["NOT_FOUND", "FORBIDDEN", "QUOTE_EXPIRED", "INVALID_TRANSITION"],
    shape: "designed",
    note: "Accepting a quote moves no money: the booking draft, summary, YES and PIN still follow.",
  },

  getRankingWeights: {
    kind: "read",
    callers: ["admin-service"],
    input: z.strictObject({ category: CategorySlug }),
    output: z.object({
      category: CategorySlug,
      version: z.int().min(1),
      weights: RankingWeights,
      /** Emergency trades only (§1). */
      emergencyWeights: RankingWeights.optional(),
    }),
    errors: ["NOT_FOUND"],
    shape: "mixed",
    note: "[CONFIRM] where emergency weights live: designed as a second set on the same category row.",
  },
});
