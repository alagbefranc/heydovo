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

// --- Age-restricted words (the owner, 2026-12-23) ----------------------------------------------

/**
 * A product or an imported item whose text holds a word of the owner's list for age-restricted
 * goods is held back, typed or imported. The list is catalogue-quotes-service's, never here.
 */

const noRepeats = (values: readonly string[]) => new Set(values).size === values.length;

/** A word of the list, as the service says it matched. */
export const RestrictedWord = text(60).meta({ id: "RestrictedWord" });
export const RESTRICTED_WORDS_MAX = 10;

/**
 * "This word is a mistake here", said by the store of one item, on purpose: each matched word it
 * overrules, by name. Never a blanket yes, a default, or a part of `confirm`.
 * - It lifts the hold for those words only, in the item's text as saved with it: another word, or
 *   changed text, is checked again. It lifts no other hold (price, tax type, a missing field).
 * - A word that did not match is VALIDATION_FAILED, so no page can send a list of them ahead.
 * - The same roles as publishing: the store's owner or a manager.
 * - catalogue-quotes-service keeps the record, in the transaction that saves the item: which staff
 *   member (`actor.id`, from the verified session, never from the input), when, the word, and the
 *   item's name as it was then. It is never changed, and outlives the import's draft.
 */
export const MistakenWords = z
  .array(RestrictedWord)
  .min(1)
  .max(RESTRICTED_WORDS_MAX)
  .refine(noRepeats, { message: "repeated word" })
  .meta({ id: "MistakenWords" });

// --- The menu import (the owner, 2026-12-23) ---------------------------------------------------

/**
 * A store fills its list from a spreadsheet, or from photos of its menu or price list. Everything
 * lands in a draft first; an item goes live only when the store publishes it. Text from a file or a
 * photo is the store's, or was read by a model: untrusted data, bounded here, never an instruction.
 */

/** The most items one import holds, rows and lines read from photos together. */
export const IMPORT_MAX_ITEMS = 500;
/** The most photos one import holds, and the most one store may have read in a day. */
export const IMPORT_MAX_PAGES = 10;
export const IMPORT_PAGES_PER_DAY = 30;
/** Imports a store may have open at once: neither published, discarded nor expired. */
export const IMPORT_MAX_OPEN = 10;
/** Rows a call adds, and items a call publishes. */
export const IMPORT_MAX_ROWS = 100;
export const IMPORT_MAX_PUBLISH = 50;
/** Days until a draft and its photos are deleted. */
export const IMPORT_DAYS = 30;
/**
 * The longest text a draft keeps: longer than a listing may hold (a name 120, a description 1000),
 * so text that is too long is flagged for the store to shorten instead of refused or cut.
 */
export const IMPORT_TEXT_MAX = 300;
export const IMPORT_DESCRIPTION_MAX = 2000;
/** The longest price as printed: "12,99 $", "small 8 / large 12", "market price". */
export const IMPORT_PRICE_TEXT_MAX = 60;
/**
 * The longest cell a row may send: the most a spreadsheet cell can hold. A cell longer than the
 * draft keeps never fails the call: the service cuts it to fit and flags that item `too_long`.
 */
export const IMPORT_CELL_MAX = 32_767;

/**
 * Text from a file, a photo or a store's keyboard as one plain line: every character that cannot be
 * seen is taken out (NUL and other control characters, bidi overrides, zero-width characters, tag
 * characters), a line break or a run of spaces becomes one space, and the ends are trimmed. So no
 * unseen character hides a word from the restricted list or shows a price in another order. Joiners
 * go too: a word in Persian or in an Indic script can lose one and still reads.
 */
export const plainLine = (value: string): string =>
  value
    .replace(/\p{Default_Ignorable_Code_Point}|[^\P{Cc}\s]/gu, "")
    .replace(/\s+/gu, " ")
    .trim();

/** One plain line (`plainLine`), 1 to `max` characters after cleaning. */
export const ImportText = (max: number) => z.string().overwrite(plainLine).min(1).max(max);

/** Where the items come from. `pdf` and `square` are named now and built later. */
export const ImportSource = z
  .enum(["csv", "xlsx", "photo", "pdf", "square"])
  .meta({ id: "ImportSource" });

/**
 * `open`: started, nothing in it. `reading`: a photo waits for the model. `ready`: the store can
 * check and publish. `failed`: no photo could be read and there is nothing to check. `published`:
 * nothing is left to publish, every item published or dropped. `discarded`: the store threw the
 * drafts away.
 */
export const ImportStatus = z
  .enum(["open", "reading", "ready", "failed", "published", "discarded"])
  .meta({ id: "ImportStatus" });

export const ImportItemKind = z.enum(["product", "service"]).meta({ id: "ImportItemKind" });

/**
 * Why an item waits for the store. Set by code only, never by the model or the page:
 * `no_price` (none printed, or none our code can read), `two_prices`, `market_price`,
 * `unusual_price` (far from what such an item costs), `duplicate` (the same name and size twice in
 * the import), `too_long` (for a listing) and `restricted_word` (on the owner's list of words for
 * age-restricted goods).
 */
export const ImportFlag = z
  .enum([
    "no_price",
    "two_prices",
    "market_price",
    "unusual_price",
    "duplicate",
    "too_long",
    "restricted_word",
  ])
  .meta({ id: "ImportFlag" });

/**
 * The flags a store may answer with "this is right". A price or a length is settled only by the
 * price or the shorter text itself, and a `restricted_word` only by other words or by naming the
 * word that is a mistake (`MistakenWords`): on its own, never among these.
 */
export const ImportConfirmation = ImportFlag.extract(["unusual_price", "duplicate"]).meta({
  id: "ImportConfirmation",
});

/**
 * `needs_fix`: it has a flag, or lacks something a new listing needs. `ready`: it can be published.
 * `published`: it is a listing now. `dropped`: the store left it out; saving it brings it back.
 */
export const ImportItemState = z
  .enum(["needs_fix", "ready", "published", "dropped"])
  .meta({ id: "ImportItemState" });

/** Why an item was not published. The items beside it are published all the same. */
export const ImportRefusal = z
  .enum([
    "flagged",
    /** Something a new listing needs is missing (`upsertProduct` and `upsertService` say what). */
    "incomplete",
    /** It updates a product whose sale price is at or above the new price. */
    "sale_price",
    /** The store has no valid licence for this service (NOT_ELIGIBLE on `upsertService`). */
    "not_eligible",
    /** The store dropped it. */
    "dropped",
    /** Not an item of this import. */
    "not_found",
  ])
  .meta({ id: "ImportRefusal" });

/**
 * Why a photo gave no items, none of them kept: `unreadable`, take it again; `too_many_lines`, more
 * than one photo may hold, photograph the menu in parts; `import_full`, its items do not all fit in
 * what is left of the import, start another one; `unavailable`, try later or type them.
 */
export const ImportPageFailure = z
  .enum(["unreadable", "too_many_lines", "import_full", "unavailable"])
  .meta({ id: "ImportPageFailure" });

const DraftText = ImportText(IMPORT_TEXT_MAX);
const PriceText = ImportText(IMPORT_PRICE_TEXT_MAX);
/** A cell as the file has it, cleaned. Blank says nothing, as a cell left out. */
const Cell = z.string().max(IMPORT_CELL_MAX).overwrite(plainLine);
const StockQty = z.int().min(0).max(100_000);
const ItemPosition = z.int().min(1).max(IMPORT_MAX_ITEMS);
const PageNumber = z.int().min(1).max(IMPORT_MAX_PAGES);

/** What a draft can say of an item: a field left out is not known yet, never guessed. */
const draftFields = {
  kind: ImportItemKind,
  name: DraftText.optional(),
  description: ImportText(IMPORT_DESCRIPTION_MAX).optional(),
  category: CategorySlug.optional(),
  priceCents: PositiveCents.optional(),
  // A product's.
  brand: DraftText.optional(),
  sizeLabel: DraftText.optional(),
  unit: DraftText.optional(),
  /** The store's pick, for the batch or the item; never the model's. */
  taxCategory: TaxCategory.optional(),
  inStock: z.boolean().optional(),
  stockQty: StockQty.optional(),
  // A service's.
  pricingType: ServicePricingType.optional(),
  hourlyRateCents: PositiveCents.optional(),
  calloutFeeCents: Cents.optional(),
};

/** What only one kind of listing has (`upsertProduct`, `upsertService`). */
const PRODUCT_FIELDS = [
  "brand",
  "sizeLabel",
  "unit",
  "taxCategory",
  "inStock",
  "stockQty",
  "matchedProductId",
] as const;
const SERVICE_FIELDS = ["pricingType", "hourlyRateCents", "calloutFeeCents"] as const;

/** A product has no hourly rate and a service no stock. Without a kind there is nothing to check. */
const fieldsFitKind = (
  item: { kind?: z.output<typeof ImportItemKind> | undefined } & Record<string, unknown>,
  ctx: z.core.$RefinementCtx,
) => {
  if (item.kind === undefined) return;
  for (const field of item.kind === "product" ? SERVICE_FIELDS : PRODUCT_FIELDS) {
    if (item[field] !== undefined)
      ctx.addIssue({ code: "custom", path: [field], message: `Not a ${item.kind}'s` });
  }
};

/** One row of the store's file, its columns already matched by the page. */
const ImportRow = z
  .strictObject({
    kind: ImportItemKind.optional(),
    /** The heading it was under ("Mains", "Épicerie"). */
    section: Cell.optional(),
    name: Cell.optional(),
    description: Cell.optional(),
    category: CategorySlug.optional(),
    brand: Cell.optional(),
    sizeLabel: Cell.optional(),
    unit: Cell.optional(),
    /** The price cell as text ("12,99 $"): the service alone makes integer cents of it. */
    printedPrice: Cell.optional(),
    taxCategory: TaxCategory.optional(),
    inStock: z.boolean().optional(),
    stockQty: StockQty.optional(),
  })
  // An empty string is a blank cell, so both count as nothing.
  .refine((row) => Boolean(row.name) || Boolean(row.printedPrice), {
    message: "name or printedPrice",
  })
  .superRefine(fieldsFitKind)
  .meta({ id: "ImportRow" });

export const ImportItem = z
  .object({
    itemId: Uuid,
    position: ItemPosition,
    /** The photo it was read from. */
    pageNumber: PageNumber.optional(),
    section: DraftText.optional(),
    ...draftFields,
    /** What was printed, kept beside `priceCents` so the store can compare the two. */
    printedPrice: PriceText.optional(),
    flags: z.array(ImportFlag).max(ImportFlag.options.length),
    /** The words behind `restricted_word`: the ones the store has not said are a mistake. */
    restrictedWords: z.array(RestrictedWord).min(1).max(RESTRICTED_WORDS_MAX).optional(),
    /**
     * The store's product with the same name and size there: publishing changes it, adds none.
     * Absent once the store says it is another one (`newItem`).
     */
    matchedProductId: Uuid.optional(),
    /** The product or service it became. */
    publishedId: Uuid.optional(),
    state: ImportItemState,
  })
  .refine(
    (item) => item.flags.length === 0 || item.state === "needs_fix" || item.state === "dropped",
    { message: "A flagged item is never ready or published", path: ["state"] },
  )
  .refine((item) => (item.state === "published") === (item.publishedId !== undefined), {
    message: "publishedId goes with a published item, and only with one",
    path: ["publishedId"],
  })
  .refine(
    (item) => item.flags.includes("restricted_word") === (item.restrictedWords !== undefined),
    { message: "restrictedWords goes with its flag", path: ["restrictedWords"] },
  )
  .superRefine(fieldsFitKind)
  .meta({ id: "ImportItem" });

const ImportSummary = z.object({
  importId: Uuid,
  locationId: Uuid,
  source: ImportSource,
  status: ImportStatus,
  counts: z.object({
    needsFix: z.int().min(0).max(IMPORT_MAX_ITEMS),
    ready: z.int().min(0).max(IMPORT_MAX_ITEMS),
    published: z.int().min(0).max(IMPORT_MAX_ITEMS),
    dropped: z.int().min(0).max(IMPORT_MAX_ITEMS),
  }),
  createdAt: IsoUtc,
  /** When the drafts and photos are deleted. */
  expiresAt: IsoUtc,
});

const ImportPage = z
  .object({
    pageNumber: PageNumber,
    status: z.enum(["reading", "read", "failed"]),
    failure: ImportPageFailure.optional(),
  })
  .refine((photo) => (photo.status === "failed") === (photo.failure !== undefined), {
    message: "failure goes with a failed photo, and only with one",
    path: ["failure"],
  });

/** The bytes are a JPEG, a PNG or a WebP by their start, 1 byte to 10 MB once decoded. */
const pageIsPhoto = (input: { contentBase64: string }, ctx: z.core.$RefinementCtx) => {
  const type = productImageTypeOf(base64Bytes(input.contentBase64.slice(0, 16)));
  // With the type the bytes themselves show, this is `photoMatchesType`'s size check.
  if (type !== undefined) photoMatchesType({ ...input, contentType: type }, ctx);
  else ctx.addIssue({ code: "custom", path: ["contentBase64"], message: "Not a photo" });
};

const QuoteResult = z.object({
  quoteId: Uuid,
  status: QuoteStatus,
  vendorId: Uuid,
  serviceId: Uuid.optional(),
  amountCents: PositiveCents,
  validUntil: IsoUtc,
});

/** The columns a `bulkUpload` file must name to add products: `upsertProduct`'s required fields. */
export const BULK_NEW_COLUMNS = [
  "name",
  "category",
  "priceCents",
  "taxCategory",
  "inStock",
] as const;

/** All a file must name when every row is a product the store already has: a new price (D-241). */
export const BULK_PRICE_COLUMNS = ["productId", "priceCents"] as const;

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
      /** Additive (the owner, 2026-12-23): the matched words that are a mistake in this product. */
      mistakenWords: MistakenWords.optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ productId: Uuid, created: z.boolean() }),
    errors: ["NOT_FOUND", "RESTRICTED_ITEM", "VALIDATION_FAILED"],
    shape: "designed",
    note: "The service checks that the sale price is below the price and that the location belongs to the vendor. The whole listing is sent: an optional field left out is cleared, except `imageKeys` (left out, the photos are kept). `imageKeys` only reorders or removes photos the product already has; `uploadProductImage` alone adds one, and a new product has none yet (VALIDATION_FAILED otherwise, D-209). RESTRICTED_ITEM: its text holds a word for age-restricted goods that `mistakenWords` does not name; nothing is saved (the owner, 2026-12-23). What the store said stands for that word while the product's text stays as saved then: a new price asks nothing again.",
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
    note: "Designed: the file travels inline (about 3 MB at most) and the upload is all or nothing. The columns are `upsertProduct`'s field names. A file whose every row names a product the store already has needs only `productId` and `priceCents` (`BULK_PRICE_COLUMNS`, D-241): each product keeps everything its file does not name. A file with a row that has no `productId` needs a new product's columns, as before (`BULK_NEW_COLUMNS`). Until catalogue-quotes-service's own change, a price-only file answers `applied: false` (missing column) and changes nothing. [CONFIRM] the size limit and the template columns.",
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
        /** Additive (D-241), as `getVendorProduct` answers it: another brand is another product. */
        brand: text(80).optional(),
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

  startImport: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      locationId: Uuid,
      source: ImportSource,
      /** SHA-256 of a spreadsheet's bytes, made by the page. */
      fileHash: z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .optional(),
      /** What an item takes when its row or photo does not say; the store may change each item. */
      defaults: z
        .strictObject({
          /** Left out: products. */
          kind: ImportItemKind.optional(),
          category: CategorySlug.optional(),
          /** For its products: a service has none. */
          taxCategory: TaxCategory.optional(),
        })
        .optional(),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ importId: Uuid, status: ImportStatus }),
    errors: ["NOT_FOUND", "CONFLICT", "VALIDATION_FAILED"],
    shape: "designed",
    note: "The owner, 2026-12-23. The same `fileHash` at the same location answers the import still open for it, as it was started, and starts no second one: the page may send its rows again under the same keys. CONFLICT: the store already has 10 imports open (`IMPORT_MAX_OPEN`), across all its locations; it publishes, discards or lets one expire first. NOT_FOUND: a location that is not the store's, or outside a manager's. VALIDATION_FAILED: `pdf` and `square`, until they are built.",
  },

  addImportRows: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      importId: Uuid,
      rows: z.array(ImportRow).min(1).max(IMPORT_MAX_ROWS),
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({
      importId: Uuid,
      accepted: z.int().min(0).max(IMPORT_MAX_ROWS),
      status: ImportStatus,
    }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "CONFLICT", "VALIDATION_FAILED"],
    shape: "designed",
    note: "The owner, 2026-12-23. For `csv` and `xlsx`: the page reads the file and matches its columns; the file itself never travels. All of a call's rows or none. Cells are cleaned (`plainLine`). A cell longer than the draft keeps is cut to fit and its item flagged `too_long`; a price cell over 60 characters is `no_price`, never read from what was cut. A row that names no `kind` takes the import's; VALIDATION_FAILED when its cells do not fit that kind. CONFLICT: the import would hold more than 500 items, dropped ones included. INVALID_TRANSITION: another source, or an import already published or discarded. NOT_FOUND also covers an import past its 30 days.",
  },

  addImportPage: {
    kind: "write",
    callers: [],
    // A file, and a call to the model, so counted strictly.
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"], rateLimit: "strict" }),
    input: z
      .strictObject({
        actor: VendorActor,
        importId: Uuid,
        pageNumber: PageNumber,
        contentBase64: DocumentBase64,
        idempotencyKey: IdempotencyKey,
      })
      .superRefine(pageIsPhoto),
    /** Read in the background: `getImport` says when. */
    output: z.object({
      importId: Uuid,
      pageNumber: PageNumber,
      status: z.literal("reading"),
    }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "VALIDATION_FAILED", "RATE_LIMITED", "UNAVAILABLE"],
    shape: "designed",
    note: "The owner, 2026-12-23. Re-encoded as in `uploadProductImage` (the bytes as sent are never stored), kept in the private bucket until the import is published, discarded or expires. A photo sent again for the same `pageNumber` replaces it and the items read from it that are not published. RATE_LIMITED: the store had 30 photos read in a day. UNAVAILABLE: reading photos is switched off. INVALID_TRANSITION: as `addImportRows`. All of a photo's items or none: more than one photo may hold is `too_many_lines`, more than the import has room for `import_full`, both on the photo in `getImport`.",
  },

  getImport: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      importId: Uuid,
      /** Only the items in this state ("Needs you" first, then "Ready"). */
      state: ImportItemState.optional(),
      page: VendorPageRequest.prefault({}),
    }),
    /** Items by `position`; `pages` are the photos. */
    output: ImportSummary.extend({
      pages: z.array(ImportPage).max(IMPORT_MAX_PAGES),
      ...page(ImportItem).shape,
    }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "The owner, 2026-12-23. The page asks again while `status` is `reading`. NOT_FOUND: another store's import, one at a location outside a manager's, or one past its 30 days.",
  },

  listImports: {
    kind: "read",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({ actor: VendorActor, page: VendorPageRequest.prefault({}) }),
    /** Newest first. */
    output: page(ImportSummary),
    errors: ["FORBIDDEN"],
    shape: "designed",
    note: "The owner, 2026-12-23. The imports still to finish, never a published, discarded or expired one. An owner sees every location of its store, a manager their own.",
  },

  saveImportItem: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z
      .strictObject({
        actor: VendorActor,
        importId: Uuid,
        itemId: Uuid,
        /** The whole item, as `upsertProduct` takes a listing: a field left out is cleared. */
        fields: z.strictObject(draftFields).superRefine(fieldsFitKind).optional(),
        /** The flags the store looked at and says are right for the item as saved here. */
        confirm: z
          .array(ImportConfirmation)
          .min(1)
          .max(ImportConfirmation.options.length)
          .refine(noRepeats, { message: "repeated flag" })
          .optional(),
        /** The words behind `restricted_word` that are a mistake here. */
        mistakenWords: MistakenWords.optional(),
        /** "This is a new item": not the product it was matched with, which stays as it is. */
        newItem: z.literal(true).optional(),
        /** Leaves the item out of the import. */
        drop: z.literal(true).optional(),
        idempotencyKey: IdempotencyKey,
      })
      .superRefine((input, ctx) => {
        if ((input.fields === undefined) !== (input.drop === true))
          ctx.addIssue({
            code: "custom",
            path: ["fields"],
            message: "fields or drop, one of them",
          });
        const said = [input.confirm, input.newItem, input.mistakenWords];
        if (input.drop === true && said.some((answer) => answer !== undefined))
          ctx.addIssue({ code: "custom", path: ["drop"], message: "drop goes alone" });
      }),
    /** The item as saved, its flags set again by the service, or as dropped. */
    output: ImportItem,
    errors: ["NOT_FOUND", "INVALID_TRANSITION", "VALIDATION_FAILED"],
    shape: "designed",
    note: "The owner, 2026-12-23. `confirm` holds for the name and price saved with it, and `newItem` for the name and size: a later save that changes them is checked and matched anew. A `restricted_word` item is held back until its words change, it is dropped, or `mistakenWords` names every word that holds it; that answer is kept with who gave it (`MistakenWords`), counts for the listing the item becomes, and lifts no other flag. A dropped item is never published, keeps nothing from finishing the import, and comes back when it is saved with `fields`. A size read for a service goes into its name: a service has none. What was printed never changes. INVALID_TRANSITION: the item is already published (it is a listing now: `upsertProduct`, `upsertService`).",
  },

  publishImport: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      importId: Uuid,
      itemIds: z
        .array(Uuid)
        .min(1)
        .max(IMPORT_MAX_PUBLISH)
        .refine(noRepeats, { message: "repeated item" }),
      idempotencyKey: IdempotencyKey,
    }),
    /** One result per item asked for, in the order asked. */
    output: z.object({
      importId: Uuid,
      status: ImportStatus,
      results: z
        .array(
          z.discriminatedUnion("result", [
            z.object({
              itemId: Uuid,
              /** `unchanged`: the listing already says the same, or the item was published before. */
              result: z.enum(["created", "updated", "unchanged"]),
              publishedId: Uuid,
            }),
            z.object({ itemId: Uuid, result: z.literal("refused"), reason: ImportRefusal }),
          ]),
        )
        .max(IMPORT_MAX_PUBLISH),
    }),
    errors: ["NOT_FOUND", "INVALID_TRANSITION"],
    shape: "designed",
    note: "The owner, 2026-12-23. A flagged item is always `refused`, and so is a dropped one. Each item is checked again as `upsertProduct` or `upsertService` checks a listing, and written with its `publishedId` in one transaction, so it can never become two listings. An update changes only the fields the draft holds, and the import's `defaults` never touch a listing that exists: a price list cannot overwrite its tax type, stock, sale or photos. A new listing is active at once. INVALID_TRANSITION: the import was discarded.",
  },

  discardImport: {
    kind: "write",
    callers: [],
    web: viaVendorSession(["owner", "manager"], { supplied: ["actor"] }),
    input: z.strictObject({
      actor: VendorActor,
      importId: Uuid,
      idempotencyKey: IdempotencyKey,
    }),
    output: z.object({ importId: Uuid, status: z.literal("discarded") }),
    errors: ["NOT_FOUND"],
    shape: "designed",
    note: "The owner, 2026-12-23. Deletes the drafts and the photos. What the import already published stays as it is.",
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
