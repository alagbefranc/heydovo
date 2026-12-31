import type { catalogueQuotesMethods } from "@heydovo/contracts";
import { catalogueQuotesEvents, ERROR_CODES } from "@heydovo/contracts";
import type { z } from "zod";

import {
  emit,
  inScope,
  keyedWrite,
  mayWrite,
  ownLocation,
  SYSTEM,
  vendorActor,
  vendorEnvelopeActor,
} from "./deps";
import type { Deps } from "./deps";
import { passWords } from "./held-words";
import { base64Url } from "./lib/bytes";
import { AppError } from "./lib/errors";
import { uuidv7 } from "./lib/ids";
import { removePhotos } from "./photos";
import { GENERIC_MESSAGE, refuse } from "./refuse";
import type { ListFilter, PageAfter, ProductRow, ServiceRow, Tx } from "./store";

/**
 * What vendors list (services/catalogue-quotes-service/CLAUDE.md): products and services, written
 * by the approved vendor's owner or manager through the vendor portal (D-028), and read back by
 * the vendor (pages) and by order-booking (live price and stock). Every write is keyed and queues
 * the listing's embedding in the same transaction, so the write never waits on the AI call (§2).
 */

type M = typeof catalogueQuotesMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Out<K extends keyof M> = z.input<M[K]["output"]>;

const WRITERS = ["owner", "manager"] as const;
/** The one thing a staff member may change (AUTH.md §7: "stock only"). */
const STOCK_WRITERS = ["owner", "manager", "staff"] as const;
const iso = (d: Date) => d.toISOString();
const optional = <K extends string, V>(name: K, value: V | undefined) =>
  (value === undefined ? {} : { [name]: value }) as Partial<Record<K, V>>;

/** The price now: the sale price inside its window (an open end counts as open). */
export function livePrice(p: ProductRow, now: Date): number {
  if (p.salePriceCents === undefined) return p.priceCents;
  if (p.saleStartsAt !== undefined && now < p.saleStartsAt) return p.priceCents;
  if (p.saleEndsAt !== undefined && now >= p.saleEndsAt) return p.priceCents;
  return p.salePriceCents;
}

/** A rule a listing breaks: the column to name and why (bulk upload's row error). */
export interface RowProblem {
  field: "priceCents" | "saleEndsAt" | "productId";
  message: string;
}

/** The sale rules beyond the contract's shapes: below the price, a window that ends after it starts. */
export function saleProblem(p: {
  priceCents: number;
  salePriceCents?: number | undefined;
  saleStartsAt?: Date | undefined;
  saleEndsAt?: Date | undefined;
}): RowProblem | undefined {
  if (p.salePriceCents !== undefined && p.salePriceCents >= p.priceCents) {
    return { field: "priceCents", message: "must be above the sale price" };
  }
  if (
    p.saleStartsAt !== undefined &&
    p.saleEndsAt !== undefined &&
    p.saleStartsAt >= p.saleEndsAt
  ) {
    return { field: "saleEndsAt", message: "must be after the start" };
  }
  return undefined;
}

/** VALIDATION_FAILED carrying the problem (handlers rebuild every refusal, so it never leaves). */
function checkSale(p: Parameters<typeof saleProblem>[0]): void {
  const problem = saleProblem(p);
  if (problem !== undefined) {
    throw new AppError(
      "VALIDATION_FAILED",
      ERROR_CODES.VALIDATION_FAILED,
      GENERIC_MESSAGE,
      problem,
    );
  }
}

/** upsertProduct's fields; from a bulk file, `active` may be absent (a column it does not name). */
export type ProductFields = Omit<
  In<"upsertProduct">,
  "actor" | "idempotencyKey" | "active" | "mistakenWords"
> & {
  active?: boolean | undefined;
};
/** upsertService's. */
export type ServiceFields = Omit<In<"upsertService">, "actor" | "idempotencyKey">;

type Mutable = Omit<ProductRow, "id" | "vendorId" | "createdAt">;

/**
 * Writes one product in `tx` (the vendor's), for upsertProduct and bulkUpload alike. NOT_FOUND
 * for a location outside the actor's, or a product that is not the vendor's or is at a location
 * outside the actor's (`inScope`; the caller has checked with `ownLocation` that the location named
 * is the store's).
 *
 * An update writes the fields given over the held product. upsertProduct sends the whole listing
 * (an optional field left out is cleared), except `imageKeys`: left out, the photos are kept. Given,
 * they are photos the product already has, in the order wanted, and nothing else (D-209:
 * VALIDATION_FAILED), so a listing never names another store's file; `dropped` answers the ones left
 * out. A bulk row or an imported item (`named`: the fields it holds) changes only those.
 *
 * RESTRICTED_ITEM, before anything is written, when the listing's text would hold a word for
 * age-restricted goods that the store has not said is a mistake there (`words`: now; before: the
 * record, for this product or the draft item it comes `from`).
 */
export async function writeProduct(
  deps: Deps,
  tx: Tx,
  actor: In<"upsertProduct">["actor"],
  fields: ProductFields,
  correlationId: string,
  eventKey: string,
  options: {
    named?: ReadonlySet<string>;
    /** An imported item's id: its listing keeps it, so there can never be two. */
    newId?: string;
    words?: readonly string[] | undefined;
    from?: string;
  } = {},
): Promise<{ productId: string; created: boolean; dropped: string[] }> {
  const { named, words, from } = options;
  if (!inScope(actor, fields.locationId)) throw refuse("NOT_FOUND");
  const now = new Date(deps.now());
  const values: Mutable = {
    locationId: fields.locationId,
    name: fields.name,
    description: fields.description,
    category: fields.category,
    brand: fields.brand,
    sizeLabel: fields.sizeLabel,
    unit: fields.unit,
    priceCents: fields.priceCents,
    salePriceCents: fields.salePriceCents,
    saleStartsAt: fields.saleStartsAt === undefined ? undefined : new Date(fields.saleStartsAt),
    saleEndsAt: fields.saleEndsAt === undefined ? undefined : new Date(fields.saleEndsAt),
    taxCategory: fields.taxCategory,
    inStock: fields.inStock,
    stockQty: fields.stockQty,
    imageKeys: fields.imageKeys ?? [],
    active: fields.active ?? true,
    updatedAt: now,
  };
  let productId: string;
  let created: boolean;
  let dropped: string[] = [];
  if (fields.productId === undefined) {
    if (values.imageKeys.length > 0) throw refuse("VALIDATION_FAILED");
    checkSale(values);
    productId = options.newId ?? uuidv7(deps.now());
    created = true;
    await passWords(deps, tx, actor, { id: productId, ...values }, { words });
    await tx.insertProduct({ id: productId, vendorId: actor.vendorId, createdAt: now, ...values });
  } else {
    const held = await tx.product(fields.productId, true);
    if (held?.vendorId !== actor.vendorId || !inScope(actor, held.locationId)) {
      throw refuse("NOT_FOUND");
    }
    if (fields.imageKeys !== undefined) {
      const wanted = new Set(fields.imageKeys);
      if (wanted.size !== fields.imageKeys.length) throw refuse("VALIDATION_FAILED");
      if (fields.imageKeys.some((k) => !held.imageKeys.includes(k))) {
        throw refuse("VALIDATION_FAILED");
      }
      dropped = held.imageKeys.filter((k) => !wanted.has(k));
    }
    // A file is for one location: a row naming the vendor's product at another is refused, not
    // moved (upsertProduct, which names the location itself, may move it).
    if (named !== undefined && held.locationId !== fields.locationId) {
      const problem: RowProblem = { field: "productId", message: "belongs to another location" };
      throw new AppError(
        "VALIDATION_FAILED",
        ERROR_CODES.VALIDATION_FAILED,
        GENERIC_MESSAGE,
        problem,
      );
    }
    const keep = (k: keyof Mutable): boolean =>
      named === undefined
        ? k === "imageKeys" && fields.imageKeys === undefined
        : k !== "locationId" && k !== "updatedAt" && !named.has(k);
    const changes = Object.fromEntries(
      Object.entries(values).filter(([k]) => !keep(k as keyof Mutable)),
    ) as Partial<Mutable>;
    const next: ProductRow = { ...held, ...changes };
    checkSale(next);
    productId = held.id;
    created = false;
    await passWords(deps, tx, actor, next, { words, from });
    await tx.saveProduct(next);
    if (held.inStock !== next.inStock) {
      await stockChanged(deps, tx, actor, next, correlationId, eventKey);
    }
  }
  await tx.enqueueEmbedding({
    id: uuidv7(deps.now()),
    entity: "product",
    entityId: productId,
    vendorId: actor.vendorId,
    requestedAt: now,
  });
  return { productId, created, dropped };
}

const stockChanged = (
  deps: Deps,
  tx: Tx,
  actor: In<"upsertProduct">["actor"],
  product: ProductRow,
  correlationId: string,
  eventKey: string,
): Promise<void> =>
  emit(tx, deps.now, catalogueQuotesEvents["stock.changed"], {
    data: { productId: product.id, vendorId: actor.vendorId, inStock: product.inStock },
    actor: vendorEnvelopeActor(actor),
    correlationId,
    idempotencyKey: `stock:${eventKey}`,
  });

export async function upsertProduct(
  deps: Deps,
  input: In<"upsertProduct">,
  correlationId: string,
): Promise<Out<"upsertProduct">> {
  mayWrite(input.actor, WRITERS);
  const { actor, idempotencyKey, mistakenWords: words, ...fields } = input;
  let dropped: string[] = [];
  const answer = await keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "upsertProduct",
    input,
    prepare: () => ownLocation(deps, actor, fields.locationId, correlationId),
    work: async (tx) => {
      const out = await writeProduct(deps, tx, actor, fields, correlationId, idempotencyKey, {
        words,
      });
      dropped = out.dropped;
      return { productId: out.productId, created: out.created };
    },
  });
  // Only once the listing no longer names them is a photo's file removed.
  await removePhotos(
    deps,
    { id: answer.productId, vendorId: actor.vendorId },
    dropped,
    correlationId,
  );
  return answer;
}

/**
 * In stock or sold out, and nothing else. A held count of 0 would still refuse every order, so
 * turning a product in stock drops it (the store no longer counts it); any other count stays.
 */
export async function setProductStock(
  deps: Deps,
  input: In<"setProductStock">,
  correlationId: string,
): Promise<Out<"setProductStock">> {
  const { actor, productId, inStock } = input;
  mayWrite(actor, STOCK_WRITERS);
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "setProductStock",
    input,
    work: async (tx) => {
      const held = await tx.product(productId, true);
      if (held?.vendorId !== actor.vendorId || !inScope(actor, held.locationId)) {
        throw refuse("NOT_FOUND");
      }
      const stockQty = inStock && held.stockQty === 0 ? undefined : held.stockQty;
      if (held.inStock !== inStock || held.stockQty !== stockQty) {
        const next = { ...held, inStock, stockQty, updatedAt: new Date(deps.now()) };
        await tx.saveProduct(next);
        if (held.inStock !== inStock) {
          await stockChanged(deps, tx, actor, next, correlationId, input.idempotencyKey);
        }
      }
      return { productId, inStock };
    },
  });
}

/** A fixed price needs its price, an hourly one its rate. */
export const isPriced = (
  s: Pick<ServiceFields, "pricingType" | "priceCents" | "hourlyRateCents">,
): boolean =>
  !(s.pricingType === "fixed" && s.priceCents === undefined) &&
  !(s.pricingType === "hourly" && s.hourlyRateCents === undefined);

/**
 * Writes one service in `tx` (the vendor's), for upsertService and the menu import alike. `newId`:
 * an imported item's id, which its listing keeps, so there can never be two.
 */
export async function writeService(
  deps: Deps,
  tx: Tx,
  actor: In<"upsertService">["actor"],
  fields: ServiceFields,
  newId?: string,
): Promise<{ serviceId: string; created: boolean }> {
  if (!isPriced(fields)) throw refuse("VALIDATION_FAILED");
  // shortcut: NOT_ELIGIBLE (no valid licence for the category, §1) needs the vendor's documents
  // from vendor-service (step 9); until then any approved trade may list any category.
  const now = new Date(deps.now());
  const { serviceId: heldId, ...said } = fields;
  const values = {
    category: said.category,
    name: said.name,
    description: said.description,
    pricingType: said.pricingType,
    priceCents: said.priceCents,
    hourlyRateCents: said.hourlyRateCents,
    minHours: said.minHours,
    calloutFeeCents: said.calloutFeeCents,
    emergencyCalloutFeeCents: said.emergencyCalloutFeeCents,
    afterHoursMultiplierBps: said.afterHoursMultiplierBps,
    active: said.active,
    updatedAt: now,
  };
  const serviceId = heldId ?? newId ?? uuidv7(deps.now());
  if (heldId === undefined) {
    await tx.insertService({ id: serviceId, vendorId: actor.vendorId, createdAt: now, ...values });
  } else {
    const held = await tx.service(heldId, true);
    if (held?.vendorId !== actor.vendorId) throw refuse("NOT_FOUND");
    await tx.saveService({ ...held, ...values });
  }
  await tx.enqueueEmbedding({
    id: uuidv7(deps.now()),
    entity: "service",
    entityId: serviceId,
    vendorId: actor.vendorId,
    requestedAt: now,
  });
  return { serviceId, created: heldId === undefined };
}

export async function upsertService(
  deps: Deps,
  input: In<"upsertService">,
): Promise<Out<"upsertService">> {
  const { actor, idempotencyKey: _, ...fields } = input;
  mayWrite(actor, WRITERS);
  if (!isPriced(fields)) throw refuse("VALIDATION_FAILED");
  return keyedWrite(deps, {
    actor: vendorActor(actor),
    method: "upsertService",
    input,
    work: (tx) => writeService(deps, tx, actor, fields),
  });
}

/** Live price and stock; a vendor that is no longer approved makes its products inactive. */
export async function getProducts(
  deps: Deps,
  input: In<"getProducts">,
): Promise<Out<"getProducts">> {
  const now = new Date(deps.now());
  return deps.store.tx(SYSTEM, async (tx) => {
    const rows = await tx.products(input.ids);
    const items = [];
    for (const p of rows) {
      const approved = (await tx.vendorStatus(p.vendorId)) === "approved";
      items.push({
        productId: p.id,
        vendorId: p.vendorId,
        locationId: p.locationId,
        name: p.name,
        priceCents: livePrice(p, now),
        taxCategory: p.taxCategory,
        inStock: p.inStock,
        ...optional("stockQty", p.stockQty),
        active: p.active && approved,
      });
    }
    return { items };
  });
}

/**
 * One service for a booking summary (D-138): an unknown service or an inactive listing is
 * NOT_FOUND; a vendor not approved is answered with `vendorApproved: false` for order-booking to refuse.
 */
export async function getService(deps: Deps, input: In<"getService">): Promise<Out<"getService">> {
  return deps.store.tx(SYSTEM, async (tx) => {
    const s = await tx.service(input.serviceId);
    if (!s?.active) throw refuse("NOT_FOUND");
    return {
      serviceId: s.id,
      vendorId: s.vendorId,
      name: s.name,
      calloutFeeCents: s.calloutFeeCents,
      emergencyCalloutFeeCents: s.emergencyCalloutFeeCents ?? null,
      vendorApproved: (await tx.vendorStatus(s.vendorId)) === "approved",
    };
  });
}

// --- Vendor pages (D-028) -------------------------------------------------------------------------

export function encodeCursor(row: { updatedAt: Date; id: string }): string {
  return base64Url(new TextEncoder().encode(`${row.updatedAt.toISOString()}|${row.id}`));
}

export function decodeCursor(cursor: string | undefined): PageAfter | undefined {
  if (cursor === undefined) return undefined;
  try {
    const text = atob(cursor.replaceAll("-", "+").replaceAll("_", "/"));
    const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f-]{36})$/.exec(text);
    if (match?.[1] === undefined || match[2] === undefined) throw new Error("cursor");
    return { updatedAt: new Date(match[1]), id: match[2] };
  } catch {
    throw refuse("VALIDATION_FAILED");
  }
}

/** A period of vendor calendar days. shortcut: read as UTC days until the vendor's timezone is known here. */
function filterOf(input: {
  status?: string[] | undefined;
  locationId?: string | undefined;
  period?: { from: string; to: string } | undefined;
}): ListFilter {
  return {
    status: input.status,
    locationId: input.locationId,
    from: input.period === undefined ? undefined : new Date(`${input.period.from}T00:00:00.000Z`),
    to:
      input.period === undefined
        ? undefined
        : new Date(Date.parse(`${input.period.to}T00:00:00.000Z`) + 86_400_000),
  };
}

function readable(actor: In<"listVendorProducts">["actor"]): void {
  if (actor.vendorStatus !== "approved") throw refuse("FORBIDDEN");
}

/** One product with every field upsertProduct writes, for the edit page (D-209). */
export async function getVendorProduct(
  deps: Deps,
  input: In<"getVendorProduct">,
): Promise<Out<"getVendorProduct">> {
  const { actor } = input;
  mayWrite(actor, WRITERS);
  const p = await deps.store.tx(vendorActor(actor), (tx) => tx.product(input.productId));
  if (p?.vendorId !== actor.vendorId || !inScope(actor, p.locationId)) throw refuse("NOT_FOUND");
  return {
    productId: p.id,
    locationId: p.locationId,
    name: p.name,
    ...optional("description", p.description),
    category: p.category,
    ...optional("brand", p.brand),
    ...optional("sizeLabel", p.sizeLabel),
    ...optional("unit", p.unit),
    priceCents: p.priceCents,
    ...optional("salePriceCents", p.salePriceCents),
    ...optional("saleStartsAt", p.saleStartsAt?.toISOString()),
    ...optional("saleEndsAt", p.saleEndsAt?.toISOString()),
    taxCategory: p.taxCategory,
    inStock: p.inStock,
    ...optional("stockQty", p.stockQty),
    imageKeys: p.imageKeys,
    active: p.active,
    updatedAt: iso(p.updatedAt),
  };
}

/** One service with every field upsertService writes, for the edit page (D-209). */
export async function getVendorService(
  deps: Deps,
  input: In<"getVendorService">,
): Promise<Out<"getVendorService">> {
  const { actor } = input;
  mayWrite(actor, WRITERS);
  const s = await deps.store.tx(vendorActor(actor), (tx) => tx.service(input.serviceId));
  if (s?.vendorId !== actor.vendorId) throw refuse("NOT_FOUND");
  return {
    serviceId: s.id,
    category: s.category,
    name: s.name,
    ...optional("description", s.description),
    pricingType: s.pricingType,
    ...optional("priceCents", s.priceCents),
    ...optional("hourlyRateCents", s.hourlyRateCents),
    ...optional("minHours", s.minHours),
    calloutFeeCents: s.calloutFeeCents,
    ...optional("emergencyCalloutFeeCents", s.emergencyCalloutFeeCents),
    ...optional("afterHoursMultiplierBps", s.afterHoursMultiplierBps),
    active: s.active,
    updatedAt: iso(s.updatedAt),
  };
}

export async function listVendorProducts(
  deps: Deps,
  input: In<"listVendorProducts">,
): Promise<Out<"listVendorProducts">> {
  readable(input.actor);
  const after = decodeCursor(input.page.cursor);
  const limit = input.page.limit;
  const rows = await deps.store.tx(vendorActor(input.actor), (tx) =>
    tx.listProducts(
      input.actor.vendorId,
      {
        ...filterOf(input),
        // An owner sees every location of its store (`inScope`).
        locationIds: input.actor.role === "owner" ? undefined : input.actor.locationIds,
      },
      after,
      limit + 1,
      new Date(deps.now()),
    ),
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map((p) => ({
      productId: p.id,
      locationId: p.locationId,
      name: p.name,
      category: p.category,
      ...optional("brand", p.brand),
      ...optional("sizeLabel", p.sizeLabel),
      ...optional("unit", p.unit),
      priceCents: p.priceCents,
      ...optional("salePriceCents", p.salePriceCents),
      inStock: p.inStock,
      ...optional("stockQty", p.stockQty),
      ...optional("imageKey", p.imageKeys[0]),
      active: p.active,
      updatedAt: iso(p.updatedAt),
    })),
    ...(rows.length > limit && last !== undefined ? { nextCursor: encodeCursor(last) } : {}),
  };
}

export async function listVendorServices(
  deps: Deps,
  input: In<"listVendorServices">,
): Promise<Out<"listVendorServices">> {
  readable(input.actor);
  const after = decodeCursor(input.page.cursor);
  const limit = input.page.limit;
  const rows: ServiceRow[] = await deps.store.tx(vendorActor(input.actor), (tx) =>
    tx.listServices(input.actor.vendorId, filterOf(input), after, limit + 1),
  );
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  return {
    items: items.map((s) => ({
      serviceId: s.id,
      category: s.category,
      name: s.name,
      pricingType: s.pricingType,
      ...optional("priceCents", s.priceCents),
      ...optional("hourlyRateCents", s.hourlyRateCents),
      calloutFeeCents: s.calloutFeeCents,
      active: s.active,
      updatedAt: iso(s.updatedAt),
    })),
    ...(rows.length > limit && last !== undefined ? { nextCursor: encodeCursor(last) } : {}),
  };
}
