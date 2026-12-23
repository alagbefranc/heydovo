import type { z } from "zod";

import type { catalogueQuotesMethods } from "../../../src/rpc/catalogue-quotes-service";
import { id, sample } from "../sample";
import type { RpcFixtures } from "../types";

type In<M extends keyof typeof catalogueQuotesMethods> = z.input<
  (typeof catalogueQuotesMethods)[M]["input"]
>;

const key = sample.idempotencyKey;
const portalActor = sample.portalActor;
const quoteId = id(70);
const serviceId = id(71);
const productHit = {
  productId: sample.productId,
  vendorId: sample.vendorId,
  locationId: sample.locationId,
  vendorName: "Mama Ada African Market",
  name: "Garri 2 kg",
  sizeLabel: "2 kg",
  priceCents: 899,
  inStock: true,
  distanceM: 1200,
  etaMinutes: 35,
  deliveryFeeCents: 650,
  rating: { avg: 4.7, count: 38 },
  score: 0.82,
} as const;
const serviceHit = {
  serviceId,
  vendorId: sample.vendorId,
  vendorName: "FixRight Plumbing",
  name: "Emergency leak repair",
  category: "plumbing",
  pricingType: "hourly",
  hourlyRateCents: 9500,
  calloutFeeCents: 9500,
  arrivalAt: sample.later,
  distanceM: 4200,
  score: 0.77,
} as const;
const liveProduct = {
  productId: sample.productId,
  vendorId: sample.vendorId,
  locationId: sample.locationId,
  name: "Garri 2 kg",
  priceCents: 899,
  taxCategory: "basic_grocery",
  inStock: true,
  active: true,
} as const;
/** The first bytes of a JPEG, a PNG and a WebP, enough for the type check. */
const JPEG = "/9j/4AAQSkZJRgABAQ==";
const PNG = "iVBORw0KGgoAAAANSUhEUg==";
const WEBP = "UklGRhoAAABXRUJQVlA4IA==";
const imageKey = `vendors/${sample.vendorId}/products/${sample.productId}/${id(73)}.jpg`;
const photo = {
  actor: portalActor,
  productId: sample.productId,
  contentType: "image/jpeg",
  contentBase64: JPEG,
  idempotencyKey: key,
} as const;
const productDetail = {
  productId: sample.productId,
  locationId: sample.locationId,
  name: "Egusi 500 g",
  category: "groceries_african",
  priceCents: 749,
  taxCategory: "grocery",
  inStock: true,
  imageKeys: [] as string[],
  active: true,
  updatedAt: sample.time,
} as const;
const serviceDetail = {
  serviceId,
  category: "plumbing",
  name: "Leak repair",
  pricingType: "hourly",
  hourlyRateCents: 9500,
  calloutFeeCents: 9500,
  active: true,
  updatedAt: sample.time,
} as const;
const productInput = {
  actor: portalActor,
  locationId: sample.locationId,
  name: "Egusi 500 g",
  category: "groceries_african",
  priceCents: 749,
  taxCategory: "basic_grocery",
  inStock: true,
  idempotencyKey: key,
} as const;
const bulkInput = {
  actor: portalActor,
  locationId: sample.locationId,
  format: "csv",
  contentBase64: "bmFtZSxwcmljZQpHYXJyaSwxMi45OQo=",
  idempotencyKey: key,
} as const;
const serviceInput = {
  actor: portalActor,
  category: "plumbing",
  name: "Leak repair",
  pricingType: "hourly",
  hourlyRateCents: 9500,
  minHours: 1,
  calloutFeeCents: 9500,
  emergencyCalloutFeeCents: 14500,
  afterHoursMultiplierBps: 15000,
  idempotencyKey: key,
} as const;
const quoteRequest: In<"createQuoteRequest"> = {
  userId: sample.userId,
  vendorId: sample.vendorId,
  serviceId,
  description: "Water under the kitchen sink",
  photoKeys: ["quotes/70/photo-1.jpg"],
  idempotencyKey: key,
};
const submit = {
  quoteId,
  actor: portalActor,
  amountCents: 28000,
  validUntil: sample.later,
  idempotencyKey: key,
} as const;
const quoteResult = {
  quoteId,
  status: "quoted",
  vendorId: sample.vendorId,
  serviceId,
  amountCents: 28000,
  validUntil: sample.later,
} as const;
const weights = {
  proximity: 0.4,
  eta: 0.15,
  price: 0.15,
  rating: 0.15,
  reliability: 0.1,
  familiarity: 0.05,
} as const;

export const catalogueQuotesRpcFixtures: RpcFixtures<typeof catalogueQuotesMethods> = {
  searchProducts: {
    input: {
      valid: [{ query: "garri", userPoint: sample.point, fulfilment: "delivery", limit: 3 }],
      invalid: [
        { query: "", userPoint: sample.point, fulfilment: "delivery", limit: 3 },
        { query: "garri", userPoint: sample.point, fulfilment: "delivery", limit: 500 },
        { query: "garri", userPoint: sample.point, fulfilment: "shipping", limit: 3 },
        { query: "garri", fulfilment: "pickup", limit: 3 },
      ],
    },
    output: {
      valid: [
        { items: [productHit] },
        { items: [{ ...productHit, etaMinutes: undefined, deliveryFeeCents: undefined }] },
      ],
      invalid: [
        { items: [{ ...productHit, priceCents: 8.99 }] },
        { items: [{ ...productHit, score: 2 }] },
      ],
    },
  },
  searchServices: {
    input: {
      valid: [
        {
          need: "leaking pipe",
          category: "plumbing",
          userPoint: sample.point,
          at: sample.time,
          emergency: true,
        },
        { need: "deep clean", userPoint: sample.point, at: sample.time, emergency: false },
      ],
      invalid: [
        { need: "leaking pipe", userPoint: sample.point, at: sample.time },
        {
          need: "leaking pipe",
          category: "Plumbing!",
          userPoint: sample.point,
          at: sample.time,
          emergency: true,
        },
        { need: "leaking pipe", userPoint: sample.point, at: "tonight", emergency: true },
      ],
    },
    output: {
      valid: [{ items: [serviceHit] }, { items: [] }],
      invalid: [
        { items: [{ ...serviceHit, pricingType: "free" }] },
        { items: [{ ...serviceHit, calloutFeeCents: -1 }] },
      ],
    },
  },
  getProducts: {
    input: {
      valid: [{ ids: [sample.productId] }, { ids: [sample.productId, id(72)] }],
      invalid: [{ ids: [] }, { ids: ["garri"] }, { productIds: [sample.productId] }],
    },
    output: {
      valid: [
        { items: [liveProduct] },
        { items: [{ ...liveProduct, inStock: false, stockQty: 0 }] },
      ],
      invalid: [
        { items: [{ ...liveProduct, priceCents: -899 }] },
        { items: [{ ...liveProduct, taxCategory: undefined }] },
      ],
    },
  },
  getService: {
    input: {
      valid: [{ serviceId }],
      invalid: [{}, { serviceId: "plumbing" }, { serviceId, vendorId: sample.vendorId }],
    },
    output: {
      valid: [
        {
          serviceId,
          vendorId: sample.vendorId,
          name: "Emergency leak repair",
          calloutFeeCents: 9500,
          emergencyCalloutFeeCents: 15000,
          vendorApproved: true,
        },
        {
          serviceId,
          vendorId: sample.vendorId,
          name: "Réparation de fuite",
          calloutFeeCents: 0,
          emergencyCalloutFeeCents: null,
          vendorApproved: false,
        },
      ],
      invalid: [
        {
          serviceId,
          vendorId: sample.vendorId,
          name: "Emergency leak repair",
          calloutFeeCents: -1,
          emergencyCalloutFeeCents: null,
          vendorApproved: true,
        },
        {
          serviceId,
          vendorId: sample.vendorId,
          name: "Emergency leak repair",
          calloutFeeCents: 9500,
          vendorApproved: true,
        },
      ],
    },
  },
  upsertProduct: {
    input: {
      valid: [
        productInput,
        {
          ...productInput,
          productId: sample.productId,
          salePriceCents: 649,
          saleStartsAt: sample.time,
          saleEndsAt: sample.later,
          imageKeys: ["products/7/main.webp"],
          active: false,
        },
      ],
      invalid: [
        { ...productInput, priceCents: 0 },
        { ...productInput, priceCents: 7.49 },
        { ...productInput, idempotencyKey: undefined },
        { ...productInput, imageKeys: Array.from({ length: 11 }, (_, n) => `p/${n}.webp`) },
      ],
    },
    output: {
      valid: [{ productId: sample.productId, created: true }],
      invalid: [{ productId: sample.productId }, { productId: "egusi", created: true }],
    },
  },
  bulkUpload: {
    input: {
      valid: [bulkInput, { ...bulkInput, format: "xlsx" }],
      invalid: [
        { ...bulkInput, format: "json" },
        { ...bulkInput, contentBase64: "not base64!" },
        { ...bulkInput, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [
        { applied: true, created: 40, updated: 2, errors: [] },
        {
          applied: false,
          created: 0,
          updated: 0,
          errors: [{ row: 7, field: "price", message: "Price must be a number" }],
        },
      ],
      invalid: [
        { applied: true, created: -1, updated: 0, errors: [] },
        { applied: false, created: 0, updated: 0, errors: [{ row: 0, message: "bad" }] },
      ],
    },
  },
  upsertService: {
    input: {
      valid: [
        serviceInput,
        { ...serviceInput, serviceId, pricingType: "quote", hourlyRateCents: undefined },
      ],
      invalid: [
        { ...serviceInput, pricingType: "daily" },
        { ...serviceInput, afterHoursMultiplierBps: 5000 },
        { ...serviceInput, calloutFeeCents: undefined },
        { ...serviceInput, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [{ serviceId, created: false }],
      invalid: [{ serviceId }, { created: true }],
    },
  },
  listVendorProducts: {
    input: {
      valid: [
        { actor: portalActor },
        {
          actor: { ...portalActor, role: "staff" },
          status: ["out_of_stock"],
          locationId: sample.locationId,
          page: { limit: 50 },
        },
      ],
      invalid: [
        { vendorId: sample.vendorId },
        { actor: portalActor, page: { limit: 100 } },
        { actor: portalActor, status: ["deleted"] },
      ],
    },
    output: {
      valid: [
        {
          items: [
            {
              productId: sample.productId,
              locationId: sample.locationId,
              name: "Egusi 500 g",
              category: "groceries_african",
              priceCents: 749,
              inStock: true,
              stockQty: 12,
              active: true,
              updatedAt: sample.time,
            },
            // What a row shows beside the name: the size, how it is sold and its first photo (D-209).
            {
              productId: id(74),
              locationId: sample.locationId,
              name: "Plantain",
              category: "groceries",
              sizeLabel: "Bunch",
              unit: "each",
              priceCents: 399,
              inStock: false,
              imageKey,
              active: true,
              updatedAt: sample.time,
            },
          ],
          nextCursor: "c2",
        },
        { items: [] },
      ],
      invalid: [
        { items: [{ productId: sample.productId, name: "Egusi 500 g", priceCents: 0 }] },
        {},
      ],
    },
  },
  listVendorServices: {
    input: {
      valid: [
        { actor: portalActor },
        { actor: portalActor, status: ["active"], page: { cursor: "c1" } },
      ],
      invalid: [
        {},
        { actor: portalActor, status: ["out_of_stock"] },
        { actor: portalActor, page: { limit: 51 } },
      ],
    },
    output: {
      valid: [
        {
          items: [
            {
              serviceId,
              category: "plumbing",
              name: "Leak repair",
              pricingType: "hourly",
              hourlyRateCents: 9500,
              calloutFeeCents: 9500,
              active: true,
              updatedAt: sample.time,
            },
          ],
        },
      ],
      invalid: [
        {
          items: [
            {
              serviceId,
              category: "plumbing",
              name: "Leak repair",
              pricingType: "barter",
              calloutFeeCents: 9500,
              active: true,
              updatedAt: sample.time,
            },
          ],
        },
        {},
      ],
    },
  },
  getVendorProduct: {
    input: {
      valid: [{ actor: portalActor, productId: sample.productId }],
      invalid: [
        { productId: sample.productId },
        { actor: portalActor },
        // The store comes from the session only.
        { actor: portalActor, productId: sample.productId, vendorId: sample.vendorId },
      ],
    },
    output: {
      valid: [
        productDetail,
        {
          ...productDetail,
          description: "Ground melon seed",
          brand: "Ola",
          sizeLabel: "500 g",
          unit: "bag",
          salePriceCents: 649,
          saleStartsAt: sample.time,
          saleEndsAt: sample.later,
          stockQty: 12,
          imageKeys: [imageKey],
        },
      ],
      invalid: [
        { ...productDetail, taxCategory: undefined },
        { ...productDetail, imageKeys: undefined },
        { ...productDetail, priceCents: 0 },
      ],
    },
  },
  getVendorService: {
    input: {
      valid: [{ actor: portalActor, serviceId }],
      invalid: [{ serviceId }, { actor: portalActor, serviceId, vendorId: sample.vendorId }],
    },
    output: {
      valid: [
        serviceDetail,
        {
          ...serviceDetail,
          description: "Taps, joints and burst pipes",
          minHours: 1.5,
          emergencyCalloutFeeCents: 15000,
          afterHoursMultiplierBps: 15000,
        },
      ],
      invalid: [
        { ...serviceDetail, pricingType: "barter" },
        { ...serviceDetail, afterHoursMultiplierBps: 9000 },
      ],
    },
  },
  setProductStock: {
    input: {
      valid: [
        {
          actor: { ...portalActor, role: "staff" },
          productId: sample.productId,
          inStock: false,
          idempotencyKey: key,
        },
      ],
      invalid: [
        { actor: portalActor, productId: sample.productId, inStock: false },
        { actor: portalActor, productId: sample.productId, inStock: "no", idempotencyKey: key },
        // Stock only: never a price or any other field through this door.
        {
          actor: portalActor,
          productId: sample.productId,
          inStock: true,
          priceCents: 1,
          idempotencyKey: key,
        },
      ],
    },
    output: {
      valid: [{ productId: sample.productId, inStock: false }],
      invalid: [{ productId: sample.productId }, { inStock: true }],
    },
  },
  uploadProductImage: {
    input: {
      valid: [
        photo,
        { ...photo, contentType: "image/png", contentBase64: PNG },
        { ...photo, contentType: "image/webp", contentBase64: WEBP },
        // Exactly 10,000,000 bytes.
        { ...photo, contentBase64: `/9j/${"A".repeat(13_333_328)}AA==` },
      ],
      invalid: [
        // Not on the list, whatever the bytes: a drawing that can carry a script, a GIF, a PDF.
        { ...photo, contentType: "image/svg+xml", contentBase64: "PHN2Zz48L3N2Zz4=" },
        { ...photo, contentType: "image/gif", contentBase64: "R0lGODlhAQABAA==" },
        { ...photo, contentType: "application/pdf", contentBase64: "JVBERi0xLjcKJXRlc3QK" },
        // Declared a JPEG, the bytes are a PNG or a page of HTML: the first bytes decide.
        { ...photo, contentBase64: PNG },
        { ...photo, contentBase64: "PGh0bWw+PHNjcmlwdD4=" },
        // RIFF, but a WAV sound and not a WebP picture.
        { ...photo, contentType: "image/webp", contentBase64: "UklGRiQAAABXQVZFZm10IA==" },
        // Not base64, empty, and over 10 MB once decoded.
        { ...photo, contentBase64: "/9j/!!!!" },
        { ...photo, contentBase64: "" },
        { ...photo, contentBase64: `/9j/${"A".repeat(13_333_336)}` },
        // The key is the service's to make, and the store the session's.
        { ...photo, imageKey },
        { ...photo, vendorId: sample.vendorId },
        { ...photo, idempotencyKey: undefined },
      ],
    },
    output: {
      valid: [
        { productId: sample.productId, imageKey, imageKeys: [imageKey] },
        // A retry, once the photo was taken off the listing.
        { productId: sample.productId, imageKey, imageKeys: [] },
      ],
      invalid: [{ productId: sample.productId, imageKey }],
    },
  },
  getProductImages: {
    input: {
      valid: [
        {
          actor: { ...portalActor, role: "staff" },
          images: [{ productId: sample.productId, imageKey }],
        },
      ],
      invalid: [
        { actor: portalActor, images: [] },
        // A key alone does not say whose photo it is.
        { actor: portalActor, images: [{ imageKey }] },
        {
          actor: portalActor,
          images: Array.from({ length: 21 }, () => ({ productId: sample.productId, imageKey })),
        },
      ],
    },
    output: {
      valid: [
        { items: [{ imageKey, contentType: "image/jpeg", contentBase64: JPEG }] },
        { items: [] },
      ],
      invalid: [
        { items: [{ imageKey, contentType: "image/svg+xml", contentBase64: JPEG }] },
        { items: [{ imageKey, contentType: "image/jpeg", contentBase64: "<svg>" }] },
      ],
    },
  },
  createQuoteRequest: {
    input: {
      valid: [quoteRequest, { ...quoteRequest, serviceId: undefined, photoKeys: [] }],
      invalid: [
        { ...quoteRequest, idempotencyKey: undefined },
        { ...quoteRequest, description: "" },
        { ...quoteRequest, photoKeys: ["1", "2", "3", "4", "5", "6"] },
        { ...quoteRequest, amountCents: 100 },
      ],
    },
    output: {
      valid: [{ quoteId, status: "requested" }],
      invalid: [{ quoteId, status: "quoted" }, { status: "requested" }],
    },
  },
  submitQuote: {
    input: {
      valid: [submit, { ...submit, note: "Includes parts" }],
      invalid: [
        { ...submit, amountCents: 0 },
        { ...submit, amountCents: -28000 },
        { ...submit, idempotencyKey: undefined },
        { ...submit, actor: { ...portalActor, via: "email" } },
      ],
    },
    output: {
      valid: [quoteResult],
      invalid: [
        { ...quoteResult, status: "sent" },
        { ...quoteResult, amountCents: 0 },
      ],
    },
  },
  acceptQuote: {
    input: {
      valid: [{ userId: sample.userId, quoteId, idempotencyKey: key }],
      invalid: [
        { userId: sample.userId, quoteId },
        { userId: sample.userId, idempotencyKey: key },
        { userId: sample.userId, quoteId, amountCents: 1, idempotencyKey: key },
      ],
    },
    output: {
      valid: [{ ...quoteResult, status: "accepted" }],
      invalid: [
        { ...quoteResult, status: "ok" },
        { ...quoteResult, validUntil: undefined },
      ],
    },
  },
  getRankingWeights: {
    input: {
      valid: [{ category: "plumbing" }],
      invalid: [{}, { category: "Plumbing" }, { category: "plumbing", emergency: true }],
    },
    output: {
      valid: [
        { category: "groceries_african", version: 3, weights },
        {
          category: "plumbing",
          version: 1,
          weights,
          emergencyWeights: { ...weights, proximity: 0.15, eta: 0.5, price: 0.05, familiarity: 0 },
        },
      ],
      invalid: [
        { category: "plumbing", version: 0, weights },
        { category: "plumbing", version: 1, weights: { ...weights, eta: 1.5 } },
      ],
    },
  },
};
