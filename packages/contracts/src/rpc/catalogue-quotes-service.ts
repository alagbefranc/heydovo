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
import {
  base64Bytes,
  base64Size,
  CategorySlug,
  DOCUMENT_MAX_BASE64,
  DOCUMENT_MAX_BYTES,
  DocumentBase64,
  documentTypeOf,
} from "./vendor-service";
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

/** The most photos one product carries. */
export const PRODUCT_IMAGES_MAX = 10;
/** The largest photo a vendor may send, and its longest base64 text (D-194's limits, D-209). */
export const PRODUCT_IMAGE_MAX_BYTES = DOCUMENT_MAX_BYTES;
export const PRODUCT_IMAGE_MAX_BASE64 = DOCUMENT_MAX_BASE64;

/** What a vendor may send as a product photo. It is never stored as sent: always re-encoded. */
export const ProductImageContentType = z
  .enum(["image/jpeg", "image/png", "image/webp"])
  .meta({ id: "ProductImageContentType" });
export type ProductImageContentType = z.infer<typeof ProductImageContentType>;

/**
 * The type a photo's first bytes say it is, or undefined when it is none of the three: a JPEG or a
 * PNG as for a document, a WebP a RIFF file whose form is `WEBP`. The declared type is never trusted.
 */
export function productImageTypeOf(bytes: Uint8Array): ProductImageContentType | undefined {
  const known = documentTypeOf(bytes);
  if (known === "image/jpeg" || known === "image/png") return known;
  const ascii = (from: number) => String.fromCharCode(...bytes.subarray(from, from + 4));
  return ascii(0) === "RIFF" && ascii(8) === "WEBP" ? "image/webp" : undefined;
}

/** The bytes are what the request says they are, 1 byte to 10 MB once decoded. */
const photoMatchesType = (
  input: { contentType: ProductImageContentType; contentBase64: string },
  ctx: z.core.$RefinementCtx,
) => {
  const size = base64Size(input.contentBase64);
  if (size < 1 || size > PRODUCT_IMAGE_MAX_BYTES) {
    ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Too large or empty" });
  }
  if (productImageTypeOf(base64Bytes(input.contentBase64.slice(0, 16))) !== input.contentType) {
    ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Not the declared type" });
  }
};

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
      imageKeys: z.array(R2Key).max(PRODUCT_IMAGES_MAX).optional(),
      active: z.boolean().default(true),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ productId: Uuid, created: z.boolean() }),
    errors: ["NOT_FOUND", "RESTRICTED_ITEM", "VALIDATION_FAILED"],
    shape: "designed",
    note: "The service checks that the sale price is below the price and that the location belongs to the vendor. The whole listing is sent: an optional field left out is cleared, except `imageKeys` (left out, the photos are kept). `imageKeys` only reorders or removes photos the product already has; `uploadProductImage` alone adds one, and a new product has none yet (VALIDATION_FAILED otherwise, D-209).",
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
        sizeLabel: text(40).optional(),
        unit: text(20).optional(),
        priceCents: PositiveCents,
        salePriceCents: PositiveCents.optional(),
        inStock: z.boolean(),
        stockQty: z.int().min(0).max(100_000).optional(),
        /** Its first photo (`getProductImages` reads the small copy). */
        imageKey: R2Key.optional(),
        active: z.boolean(),
        updatedAt: IsoUtc,
      }),
    ),
    errors: ["FORBIDDEN"],
    shape: "designed",
    note: "AUTH.md §7 lets vendor staff change stock only: `setProductStock`. An owner sees every location of its store; a manager or staff member their own locations (D-209).",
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

  getVendorProduct: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({ actor: VendorActor, productId: Uuid }),
    /** Every field `upsertProduct` writes, so an edit sends back what it does not change. */
    output: z.object({
      productId: Uuid,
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
      imageKeys: z.array(R2Key).max(PRODUCT_IMAGES_MAX),
      active: z.boolean(),
      updatedAt: IsoUtc,
    }),
    errors: ["NOT_FOUND", "FORBIDDEN"],
    shape: "designed",
    note: "D-209. NOT_FOUND for another store's product, or one at a location outside a manager's.",
  },

  getVendorService: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({ actor: VendorActor, serviceId: Uuid }),
    /** Every field `upsertService` writes. */
    output: z.object({
      serviceId: Uuid,
      category: CategorySlug,
      name: text(120),
      description: text(1000).optional(),
      pricingType: ServicePricingType,
      priceCents: PositiveCents.optional(),
      hourlyRateCents: PositiveCents.optional(),
      minHours: z.number().multipleOf(0.25).min(0).max(24).optional(),
      calloutFeeCents: Cents,
      emergencyCalloutFeeCents: Cents.optional(),
      afterHoursMultiplierBps: z.int().min(10_000).max(30_000).optional(),
      active: z.boolean(),
      updatedAt: IsoUtc,
    }),
    errors: ["NOT_FOUND", "FORBIDDEN"],
    shape: "designed",
    note: "D-209. NOT_FOUND for another store's service.",
  },

  setProductStock: {
    kind: "write",
    callers: [],
    // The one catalogue write a staff member may make (AUTH.md §7: "stock only").
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      productId: Uuid,
      inStock: z.boolean(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ productId: Uuid, inStock: z.boolean() }),
    errors: ["NOT_FOUND", "FORBIDDEN"],
    shape: "designed",
    note: "D-209. Changes nothing but stock. Marked in stock, a product whose count was 0 loses the count (an order would still be refused on it); any other count is kept. Emits stock.changed when it changes.",
  },

  uploadProductImage: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"], rateLimit: "strict" }),
    input: z
      .strictObject({
        actor: VendorActor,
        productId: Uuid,
        contentType: ProductImageContentType,
        contentBase64: DocumentBase64,
        idempotencyKey: IdempotencyKey,
      })
      .superRefine(photoMatchesType),
    /**
     * `imageKeys`: every photo of the product, the new one last. A retry answers the photos the
     * product has at that moment: without `imageKey` when it was taken off since.
     */
    output: z.object({
      productId: Uuid,
      imageKey: R2Key,
      imageKeys: z.array(R2Key).max(PRODUCT_IMAGES_MAX),
    }),
    errors: ["NOT_FOUND", "FORBIDDEN", "CONFLICT", "VALIDATION_FAILED", "RATE_LIMITED"],
    shape: "designed",
    note: "D-209. The photo is added to the product's. The service re-encodes it (SECURITY.md: uploads are re-encoded, which drops the place and camera a phone writes into it) to a large and a small JPEG in its private bucket; the bytes as sent are never stored. VALIDATION_FAILED: not a picture that can be read. CONFLICT: the product already has 10. RATE_LIMITED: the store added 200 photos in 24 hours.",
  },

  getProductImages: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager", "staff"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      images: z
        .array(z.strictObject({ productId: Uuid, imageKey: R2Key }))
        .min(1)
        .max(20),
    }),
    output: z.object({
      items: z
        .array(
          z.object({
            imageKey: R2Key,
            contentType: z.literal("image/jpeg"),
            contentBase64: z
              .string()
              .regex(/^[A-Za-z0-9+/]+={0,2}$/)
              .max(400_000),
          }),
        )
        .max(20),
    }),
    errors: ["FORBIDDEN"],
    shape: "designed",
    note: "D-209. The small square copies, for the portal's own pages. A photo that is not that product's, or a product the actor cannot see, is left out of `items`.",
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
