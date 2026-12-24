/**
 * Products, Menu and Services (D-209, D-210): catalogue-quotes-service's answers read field by
 * field, the form's checks, and the bodies it takes. Pure, so it is tested without a page
 * (test/catalogue.test.ts holds every body to the contract's own input). The service checks
 * everything again; the store and the person come from the session, never from here.
 */
import type { Lang } from "./i18n";
import type { Group, Niche } from "./setup";
import { parsePrice } from "./steps";
import type { VendorStatus } from "./vendor";

export type Kind = "product" | "service";
/** In stock (a service: shown), sold out, or hidden from customers. */
export type State = "in" | "out" | "hidden";
/** The list's tabs; services have no "sold out". */
export type ListTab = "all" | State;
export const TABS: Readonly<Record<Kind, readonly ListTab[]>> = {
  product: ["all", "in", "out", "hidden"],
  service: ["all", "in", "hidden"],
};

/**
 * The page's feature flag, a public build value: off, there is no menu item and the page says it is
 * not open yet.
 */
export const CATALOGUE_ENABLED = process.env["NEXT_PUBLIC_VP_CATALOGUE_ENABLED"] === "true";

/**
 * The page's address, for an approved store: the service answers no other (a paused or closed store
 * cannot read its own list). Undefined: no menu item.
 */
export function catalogueHref(
  lang: Lang,
  status: VendorStatus | undefined,
  enabled: boolean = CATALOGUE_ENABLED,
): string | undefined {
  return enabled && status === "approved" ? `/${lang}/catalogue` : undefined;
}

/** "Add many at once", behind its own flag: a public build value, on only when exactly "true". */
export const IMPORT_ENABLED = process.env["NEXT_PUBLIC_VP_IMPORT_ENABLED"] === "true";

/** Its address, where the list itself is open. Undefined: no way in, and the page says so. */
export function importHref(
  lang: Lang,
  status: VendorStatus | undefined,
  enabled: { list: boolean; many: boolean } = { list: CATALOGUE_ENABLED, many: IMPORT_ENABLED },
): string | undefined {
  const list = catalogueHref(lang, status, enabled.list);
  return list === undefined || !enabled.many ? undefined : `${list}/import`;
}

const API = "/api/catalogue-quotes-service";
export const path = (method: string): string => `${API}/${method}`;

// --- Reading -------------------------------------------------------------------------------------

export interface ProductRow {
  id: string;
  locationId: string;
  name: string;
  sizeLabel: string | undefined;
  priceCents: number;
  salePriceCents: number | undefined;
  inStock: boolean;
  /** Its first photo. */
  imageKey: string | undefined;
  active: boolean;
}

const PRICING = ["fixed", "hourly", "quote"] as const;
export type Pricing = (typeof PRICING)[number];

export interface ServiceRow {
  id: string;
  name: string;
  pricingType: Pricing;
  priceCents: number | undefined;
  hourlyRateCents: number | undefined;
  calloutFeeCents: number;
  active: boolean;
}

export interface Page<T> {
  items: T[];
  nextCursor: string | undefined;
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null;
const isText = (v: unknown): v is string => typeof v === "string" && v !== "";
const isInt = (v: unknown): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0;
const isBool = (v: unknown): v is boolean => typeof v === "boolean";
const isPricing = (v: unknown): v is Pricing => PRICING.includes(v as Pricing);
const textOf = (v: unknown): string | undefined => (isText(v) ? v : undefined);
const intOf = (v: unknown): number | undefined => (isInt(v) ? v : undefined);

function readPage<T>(answer: unknown, row: (raw: Raw) => T | undefined): Page<T> | undefined {
  if (!isRecord(answer) || !Array.isArray(answer["items"])) return undefined;
  return {
    items: (answer["items"] as unknown[]).flatMap((raw) => {
      const read = isRecord(raw) ? row(raw) : undefined;
      return read === undefined ? [] : [read];
    }),
    nextCursor: textOf(answer["nextCursor"]),
  };
}

export const readProducts = (answer: unknown): Page<ProductRow> | undefined =>
  readPage(answer, (r) => {
    const { productId, locationId, name, priceCents, inStock, active } = r;
    if (!isText(productId) || !isText(locationId) || !isText(name)) return undefined;
    if (!isInt(priceCents) || !isBool(inStock) || !isBool(active)) return undefined;
    return {
      id: productId,
      locationId,
      name,
      sizeLabel: textOf(r["sizeLabel"]),
      priceCents,
      salePriceCents: intOf(r["salePriceCents"]),
      inStock,
      imageKey: textOf(r["imageKey"]),
      active,
    };
  });

export const readServices = (answer: unknown): Page<ServiceRow> | undefined =>
  readPage(answer, (r) => {
    const { serviceId, name, pricingType, calloutFeeCents, active } = r;
    if (!isText(serviceId) || !isText(name) || !isPricing(pricingType)) return undefined;
    if (!isInt(calloutFeeCents) || !isBool(active)) return undefined;
    return {
      id: serviceId,
      name,
      pricingType,
      priceCents: intOf(r["priceCents"]),
      hourlyRateCents: intOf(r["hourlyRateCents"]),
      calloutFeeCents,
      active,
    };
  });

/** Every field `upsertProduct` writes, as `getVendorProduct` answers them. */
export interface Product {
  productId: string;
  locationId: string;
  name: string;
  description?: string;
  category: string;
  brand?: string;
  sizeLabel?: string;
  unit?: string;
  priceCents: number;
  salePriceCents?: number;
  saleStartsAt?: string;
  saleEndsAt?: string;
  taxCategory: string;
  inStock: boolean;
  stockQty?: number;
  imageKeys: string[];
  active: boolean;
}

export interface Service {
  serviceId: string;
  category: string;
  name: string;
  description?: string;
  pricingType: Pricing;
  priceCents?: number;
  hourlyRateCents?: number;
  minHours?: number;
  calloutFeeCents: number;
  emergencyCalloutFeeCents?: number;
  afterHoursMultiplierBps?: number;
  active: boolean;
}

type Check = (v: unknown) => boolean;
const isNumber: Check = (v) => typeof v === "number" && Number.isFinite(v);
const isKeys: Check = (v) => Array.isArray(v) && v.every(isText);

const PRODUCT_FIELDS: Readonly<Record<keyof Product, readonly [Check, "must" | "may"]>> = {
  productId: [isText, "must"],
  locationId: [isText, "must"],
  name: [isText, "must"],
  description: [isText, "may"],
  category: [isText, "must"],
  brand: [isText, "may"],
  sizeLabel: [isText, "may"],
  unit: [isText, "may"],
  priceCents: [isInt, "must"],
  salePriceCents: [isInt, "may"],
  saleStartsAt: [isText, "may"],
  saleEndsAt: [isText, "may"],
  taxCategory: [isText, "must"],
  inStock: [isBool, "must"],
  stockQty: [isInt, "may"],
  imageKeys: [isKeys, "must"],
  active: [isBool, "must"],
};
const SERVICE_FIELDS: Readonly<Record<keyof Service, readonly [Check, "must" | "may"]>> = {
  serviceId: [isText, "must"],
  category: [isText, "must"],
  name: [isText, "must"],
  description: [isText, "may"],
  pricingType: [isPricing, "must"],
  priceCents: [isInt, "may"],
  hourlyRateCents: [isInt, "may"],
  minHours: [isNumber, "may"],
  calloutFeeCents: [isInt, "must"],
  emergencyCalloutFeeCents: [isInt, "may"],
  afterHoursMultiplierBps: [isInt, "may"],
  active: [isBool, "must"],
};

/**
 * All of it or nothing: the next save sends every field back and one left out is cleared, so a
 * field this page cannot read must never reach the form as if it were empty.
 */
function readWhole<T extends object>(
  answer: unknown,
  fields: Readonly<Record<keyof T, readonly [Check, "must" | "may"]>>,
): T | undefined {
  if (!isRecord(answer)) return undefined;
  const out: Raw = {};
  for (const [key, [check, need]] of Object.entries<readonly [Check, "must" | "may"]>(fields)) {
    const value = answer[key];
    if (value === undefined && need === "may") continue;
    if (!check(value)) return undefined;
    out[key] = value;
  }
  return out as T;
}

export const readProduct = (answer: unknown): Product | undefined =>
  readWhole(answer, PRODUCT_FIELDS);
export const readService = (answer: unknown): Service | undefined =>
  readWhole(answer, SERVICE_FIELDS);

export interface Location {
  id: string;
  label: string;
}

/** The store's locations from `getVendor`, by their street and city. */
export function withLocations(answer: unknown): Location[] {
  if (!isRecord(answer) || !Array.isArray(answer["locations"])) return [];
  return (answer["locations"] as unknown[]).flatMap((raw) => {
    if (!isRecord(raw) || !isText(raw["locationId"])) return [];
    const address = isRecord(raw["address"]) ? raw["address"] : {};
    const label = [address["line1"], address["city"]].filter(isText).join(", ");
    return [{ id: raw["locationId"], label: label === "" ? raw["locationId"] : label }];
  });
}

const PAGE_SIZE = 25;
const STATUS: Readonly<Record<State, string>> = {
  in: "active",
  out: "out_of_stock",
  hidden: "inactive",
};

/** The list call for a tab: newest change first, a page at a time. */
export function listCall(kind: Kind, tab: ListTab, cursor?: string): { path: string; body: Raw } {
  return {
    path: path(kind === "product" ? "listVendorProducts" : "listVendorServices"),
    body: {
      ...(tab === "all" ? {} : { status: [STATUS[tab]] }),
      page: { limit: PAGE_SIZE, ...(cursor === undefined ? {} : { cursor }) },
    },
  };
}

export const shownState = (row: { active: boolean; inStock: boolean }): State =>
  !row.active ? "hidden" : row.inStock ? "in" : "out";

// --- The form ------------------------------------------------------------------------------------

/** What each field holds as typed. */
export interface ProductForm {
  locationId: string;
  name: string;
  size: string;
  price: string;
  sale: string;
  brand: string;
  description: string;
  /** Empty until chosen. */
  tax: string;
  state: State;
}

export interface ServiceForm {
  name: string;
  pricing: Pricing;
  /** The fixed price, or the price an hour. */
  price: string;
  /** Hours, empty for none. */
  minHours: string;
  callout: string;
  emergency: string;
  description: string;
  state: State;
}

export type FormError = "errName" | "errPrice" | "errLong" | "errSale" | "errTax";
export type Errors<F> = Partial<Record<keyof F, FormError>>;

/** The list's row for one just saved, so it changes where it stands. */
export const rowOfProduct = (p: Product): ProductRow => ({
  id: p.productId,
  locationId: p.locationId,
  name: p.name,
  sizeLabel: p.sizeLabel,
  priceCents: p.priceCents,
  salePriceCents: p.salePriceCents,
  inStock: p.inStock,
  imageKey: p.imageKeys[0],
  active: p.active,
});
export const rowOfService = (s: Service): ServiceRow => ({
  id: s.serviceId,
  name: s.name,
  pricingType: s.pricingType,
  priceCents: s.priceCents,
  hourlyRateCents: s.hourlyRateCents,
  calloutFeeCents: s.calloutFeeCents,
  active: s.active,
});

/** The tax types order-booking can price (its rate table): the ones a vendor may choose. */
export const TAXES = ["grocery", "prepared_food", "general"] as const;

/**
 * The tax type a new product starts with, where one is right for nearly everything the store sells.
 * A grocer sells both taxed and untaxed food, so there the vendor says which.
 */
export function defaultTax(group: Group | undefined): string {
  return group === "restaurant" ? "prepared_food" : group === "other" ? "general" : "";
}

/** Cents as the price field takes them: "18.99", « 18,99 ». */
export function centsText(cents: number | undefined, lang: Lang): string {
  if (cents === undefined) return "";
  return (cents / 100).toFixed(2).replace(".", lang === "fr" ? "," : ".");
}

/** A price as typed, up to $99,999.99: a trade's fixed price can pass set-up's $10,000. */
export const priceOf = (text: string): number | undefined => parsePrice(text, 9_999_999);

/** A fee as typed: $0 is an answer here, where a price must be more. */
const feeOf = (text: string): number | undefined =>
  /^\$?\s*0+(?:[.,]0{1,2})?\s*\$?$/.test(text.trim()) ? 0 : priceOf(text);

export function productForm(
  held: Product | undefined,
  { lang, locationId, tax }: { lang: Lang; locationId: string; tax: string },
): ProductForm {
  return {
    locationId: held?.locationId ?? locationId,
    name: held?.name ?? "",
    size: held?.sizeLabel ?? "",
    price: centsText(held?.priceCents, lang),
    sale: centsText(held?.salePriceCents, lang),
    brand: held?.brand ?? "",
    description: held?.description ?? "",
    tax: held?.taxCategory ?? tax,
    state: held === undefined ? "in" : shownState(held),
  };
}

export function serviceForm(held: Service | undefined, lang: Lang): ServiceForm {
  return {
    name: held?.name ?? "",
    pricing: held?.pricingType ?? "fixed",
    price: centsText(
      held?.pricingType === "hourly" ? held.hourlyRateCents : held?.priceCents,
      lang,
    ),
    minHours: held?.minHours === undefined ? "" : String(held.minHours),
    callout:
      held === undefined || held.calloutFeeCents === 0 ? "" : centsText(held.calloutFeeCents, lang),
    emergency: centsText(held?.emergencyCalloutFeeCents, lang),
    description: held?.description ?? "",
    state: held?.active === false ? "hidden" : "in",
  };
}

/** packages/contracts upsertProduct and upsertService: the longest each text may be. */
export const LONGEST = { name: 120, size: 40, brand: 80, description: 1000 } as const;

function textErrors<F extends object>(form: F): Errors<F> {
  const errors: Partial<Record<string, FormError>> = {};
  for (const [key, longest] of Object.entries(LONGEST)) {
    const value = (form as Raw)[key];
    if (typeof value === "string" && value.trim().length > longest) errors[key] = "errLong";
  }
  if ((form as Raw)["name"] === "" || /^\s+$/.test(String((form as Raw)["name"])))
    errors["name"] = "errName";
  return errors as Errors<F>;
}

export function productErrors(form: ProductForm): Errors<ProductForm> {
  const errors = textErrors(form);
  const price = priceOf(form.price);
  if (price === undefined) errors.price = "errPrice";
  if (form.sale.trim() !== "") {
    const sale = priceOf(form.sale);
    if (sale === undefined) errors.sale = "errPrice";
    else if (price !== undefined && sale >= price) errors.sale = "errSale";
  }
  if (form.tax === "") errors.tax = "errTax";
  return errors;
}

export function serviceErrors(form: ServiceForm): Errors<ServiceForm> {
  const errors = textErrors(form);
  if (form.pricing !== "quote" && priceOf(form.price) === undefined) errors.price = "errPrice";
  for (const key of ["callout", "emergency"] as const)
    if (form[key].trim() !== "" && feeOf(form[key]) === undefined) errors[key] = "errPrice";
  return errors;
}

/** Whether two forms hold the same: closing one that was changed asks first. */
export const isSame = <F extends object>(a: F, b: F): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/** `{ [key]: value }`, or nothing for an empty value (an optional field left out is cleared). */
const some = (key: string, value: string | number | undefined): Raw =>
  value === undefined || value === "" ? {} : { [key]: value };

/**
 * The whole listing, as `upsertProduct` takes it: what the form holds, and from `held` what it does
 * not show (the unit, the count, the sale's dates, the category). `imageKeys` only when a photo was
 * taken off: left out, the photos stay as they are. A count of 0 goes when it is back in stock, as
 * the service has it for the stock switch: an order would still be refused on it.
 */
export function productBody(
  form: ProductForm,
  held: Product | undefined,
  options: { category: string; key: string; imageKeys?: string[] | undefined },
): Raw {
  const sale = form.sale.trim() === "" ? undefined : priceOf(form.sale);
  const inStock = form.state === "hidden" ? (held?.inStock ?? true) : form.state === "in";
  const count = form.state === "in" && held?.stockQty === 0 ? undefined : held?.stockQty;
  return {
    ...some("productId", held?.productId),
    locationId: form.locationId,
    name: form.name.trim(),
    ...some("description", form.description.trim()),
    category: held?.category ?? options.category,
    ...some("brand", form.brand.trim()),
    ...some("sizeLabel", form.size.trim()),
    ...some("unit", held?.unit),
    priceCents: priceOf(form.price),
    ...some("salePriceCents", sale),
    ...(sale === undefined
      ? {}
      : { ...some("saleStartsAt", held?.saleStartsAt), ...some("saleEndsAt", held?.saleEndsAt) }),
    taxCategory: form.tax,
    inStock,
    ...some("stockQty", count),
    ...(options.imageKeys === undefined ? {} : { imageKeys: options.imageKeys }),
    active: form.state !== "hidden",
    idempotencyKey: options.key,
  };
}

/** The whole service: only the price its way of charging needs. */
export function serviceBody(
  form: ServiceForm,
  held: Service | undefined,
  options: { category: string; key: string },
): Raw {
  const price = form.pricing === "quote" ? undefined : priceOf(form.price);
  return {
    ...some("serviceId", held?.serviceId),
    category: held?.category ?? options.category,
    name: form.name.trim(),
    ...some("description", form.description.trim()),
    pricingType: form.pricing,
    ...some(form.pricing === "hourly" ? "hourlyRateCents" : "priceCents", price),
    ...some(
      "minHours",
      form.pricing === "hourly" && form.minHours !== "" ? Number(form.minHours) : undefined,
    ),
    calloutFeeCents: feeOf(form.callout) ?? 0,
    ...some("emergencyCalloutFeeCents", feeOf(form.emergency)),
    ...some("afterHoursMultiplierBps", held?.afterHoursMultiplierBps),
    active: form.state !== "hidden",
    idempotencyKey: options.key,
  };
}

/**
 * Hidden or shown again from the list: every field as it is held, and only that one changed. The
 * photos stay by being left out.
 */
export function shownBody(held: Product | Service, active: boolean, idempotencyKey: string): Raw {
  const { imageKeys: _kept, ...fields } = held as Product;
  return { ...fields, active, idempotencyKey };
}

export const stockBody = (productId: string, inStock: boolean, idempotencyKey: string): Raw => ({
  productId,
  inStock,
  idempotencyKey,
});

// --- Photos --------------------------------------------------------------------------------------

/** packages/contracts PRODUCT_IMAGES_MAX. */
export const PHOTOS_MAX = 10;
/** The largest side the service keeps (D-209): anything more is only a longer upload. */
export const PHOTO_SIDE = 1600;
/** What the picker offers; a phone turns its own format into JPEG for a page that asks for one. */
export const PHOTO_ACCEPT = "image/jpeg,image/png,image/webp";
/** `getProductImages` answers at most this many at once. */
const PHOTO_BATCH = 20;

export function fitWithin(
  width: number,
  height: number,
  side: number,
): { width: number; height: number } {
  const scale = Math.min(1, side / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/** The photos still to read, each once, in calls the service takes. */
export function photoBatches(
  rows: readonly { id: string; imageKey: string | undefined }[],
  have: ReadonlySet<string>,
): { productId: string; imageKey: string }[][] {
  const wanted = new Map<string, { productId: string; imageKey: string }>();
  for (const { id, imageKey } of rows)
    if (imageKey !== undefined && !have.has(imageKey))
      wanted.set(imageKey, { productId: id, imageKey });
  const all = [...wanted.values()];
  return Array.from({ length: Math.ceil(all.length / PHOTO_BATCH) }, (_, i) =>
    all.slice(i * PHOTO_BATCH, (i + 1) * PHOTO_BATCH),
  );
}

const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/** `getProductImages`' small copies by key, as the `data:` URLs the page's policy lets it show. */
export function readPhotos(answer: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!isRecord(answer) || !Array.isArray(answer["items"])) return out;
  for (const item of answer["items"] as unknown[]) {
    if (!isRecord(item) || item["contentType"] !== "image/jpeg") continue;
    const { imageKey, contentBase64 } = item;
    if (isText(imageKey) && isText(contentBase64) && BASE64.test(contentBase64))
      out.set(imageKey, `data:image/jpeg;base64,${contentBase64}`);
  }
  return out;
}

export const uploadBody = (
  productId: string,
  contentBase64: string,
  idempotencyKey: string,
): Raw => ({ productId, contentType: "image/jpeg", contentBase64, idempotencyKey });

/** Every photo the product has after an upload. */
export function readUpload(answer: unknown): string[] | undefined {
  const keys = isRecord(answer) ? answer["imageKeys"] : undefined;
  return isKeys(keys) ? (keys as string[]) : undefined;
}

// --- Naming --------------------------------------------------------------------------------------

/** What the store calls its list: products, a menu, or services. */
export type Naming = "product" | "menu" | "service";
export const namingOf = (kind: Kind, niche: Niche | undefined): Naming =>
  kind === "service" ? "service" : niche === "food" ? "menu" : "product";
