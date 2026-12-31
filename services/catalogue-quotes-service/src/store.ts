import type {
  Envelope,
  ImportConfirmation,
  ImportFlag,
  ImportItemKind,
  ImportItemState,
  ImportSource,
  ImportStatus,
  QuoteStatus,
  ServicePricingType,
  VendorStatus,
} from "@heydovo/contracts";
import type { z } from "zod";

/**
 * What the methods need from the database, one transaction at a time (src/db.ts is the Postgres
 * implementation; test/memory-store.ts the in-memory one). The rules live in the callers; these
 * are plain reads and writes, so the two cannot disagree on a rule. What RLS decides in Postgres
 * (docs/RLS_POLICIES.md), the memory store decides the same way, so a handler test sees what the
 * actor would see.
 */

/**
 * Who the transaction acts for (RLS): a customer (a search may carry no user id: it reads only
 * what every customer may), a vendor with the role and status api-gateway verified, or the
 * service's own work.
 */
export type Actor =
  | { kind: "user"; userId?: string | undefined }
  | {
      kind: "vendor";
      vendorId: string;
      role: "owner" | "manager" | "staff";
      status: z.infer<typeof VendorStatus>;
    }
  | { kind: "system" };

export interface ProductRow {
  id: string;
  vendorId: string;
  locationId: string;
  name: string;
  description?: string | undefined;
  category: string;
  brand?: string | undefined;
  sizeLabel?: string | undefined;
  unit?: string | undefined;
  priceCents: number;
  salePriceCents?: number | undefined;
  saleStartsAt?: Date | undefined;
  saleEndsAt?: Date | undefined;
  taxCategory: string;
  inStock: boolean;
  stockQty?: number | undefined;
  imageKeys: string[];
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ServiceRow {
  id: string;
  vendorId: string;
  category: string;
  name: string;
  description?: string | undefined;
  pricingType: z.infer<typeof ServicePricingType>;
  priceCents?: number | undefined;
  hourlyRateCents?: number | undefined;
  minHours?: number | undefined;
  calloutFeeCents: number;
  emergencyCalloutFeeCents?: number | undefined;
  afterHoursMultiplierBps?: number | undefined;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface QuoteRow {
  id: string;
  userId: string;
  vendorId: string;
  serviceId?: string | undefined;
  /** Absent once erased (§22). */
  description?: string | undefined;
  photoKeys: string[];
  status: z.infer<typeof QuoteStatus>;
  amountCents?: number | undefined;
  validUntil?: Date | undefined;
  vendorNote?: string | undefined;
  createdAt: Date;
  quotedAt?: Date | undefined;
  decidedAt?: Date | undefined;
  erasedAt?: Date | undefined;
}

export type Entity = "product" | "service";

export interface WeightsRow {
  version: number;
  weights: unknown;
  emergencyWeights?: unknown;
}

export interface KeyedRow {
  requestHash: string;
  response: unknown;
}

export interface ListFilter {
  /** Products: active, inactive, out_of_stock; services: active, inactive. */
  status?: readonly string[] | undefined;
  locationId?: string | undefined;
  /** Products: only these locations (the actor's scope). */
  locationIds?: readonly string[] | undefined;
  /** Updated on or after `from`, before `to` (exclusive). */
  from?: Date | undefined;
  to?: Date | undefined;
}

/** Where the previous page ended (newest first). */
export interface PageAfter {
  updatedAt: Date;
  id: string;
}

/** A store's import: what it is for and the store's picks for the items that do not say. */
export interface ImportRow {
  id: string;
  vendorId: string;
  locationId: string;
  source: z.output<typeof ImportSource>;
  status: z.output<typeof ImportStatus>;
  fileHash?: string | undefined;
  defaultKind: z.output<typeof ImportItemKind>;
  defaultCategory?: string | undefined;
  defaultTaxCategory?: string | undefined;
  createdAt: Date;
  /** The drafts are gone from then on (30 days, D-221). */
  expiresAt: Date;
}

/**
 * What a row or the store said of an item, and nothing else: a field left out is not known, and the
 * import's own picks are never written here (they must not reach a listing that exists).
 */
export interface DraftFields {
  name?: string | undefined;
  description?: string | undefined;
  category?: string | undefined;
  priceCents?: number | undefined;
  brand?: string | undefined;
  sizeLabel?: string | undefined;
  unit?: string | undefined;
  taxCategory?: string | undefined;
  inStock?: boolean | undefined;
  stockQty?: number | undefined;
  pricingType?: z.infer<typeof ServicePricingType> | undefined;
  hourlyRateCents?: number | undefined;
  calloutFeeCents?: number | undefined;
}

export type ItemState = z.output<typeof ImportItemState>;

export interface ImportItemRow {
  /** Also the id of the listing it becomes, when it becomes a new one. */
  id: string;
  importId: string;
  vendorId: string;
  position: number;
  pageNumber?: number | undefined;
  section?: string | undefined;
  kind: z.output<typeof ImportItemKind>;
  fields: DraftFields;
  printedPrice?: string | undefined;
  state: ItemState;
  flags: z.output<typeof ImportFlag>[];
  /** The words behind `restricted_word`, those the store has not said are a mistake. */
  restrictedWords: string[];
  /** Flags the store said are right, for the name and price it said it of. */
  confirmed: z.output<typeof ImportConfirmation>[];
  /** "This is a new item": not the product it was matched with, for this name and size. */
  isNew: boolean;
  matchedProductId?: string | undefined;
  publishedId?: string | undefined;
}

/** A product of the store as an item is matched with it. */
export interface Listing {
  id: string;
  name: string;
  sizeLabel?: string | undefined;
  brand?: string | undefined;
  priceCents: number;
  active: boolean;
}

/** "This word is a mistake here": who said it, when, of which word and text. Never changed. */
export interface MistakenRow {
  id: string;
  vendorId: string;
  /** The listing, or the draft item that keeps its id as a new listing. */
  listingId: string;
  word: string;
  /** Its name when it was said. */
  itemName: string;
  /** The text it was said of (src/restricted-words.ts `textKey`). */
  textKey: string;
  staffId: string;
  saidAt: Date;
}

export interface JobClaim {
  entity: Entity;
  entityId: string;
  requestedAt: Date;
  /** How many times it was taken, this one included. */
  attempts: number;
}

export interface Tx {
  /** Each key's equivalents, English and French together. */
  synonyms(keys: readonly string[]): Promise<Map<string, string[]>>;
  /** The newest version of a category's weights. */
  weights(category: string): Promise<WeightsRow | undefined>;

  /**
   * Active, in-stock products of approved vendors at these locations matching the websearch
   * text, best match first.
   */
  searchProductsText(
    locationIds: readonly string[],
    text: string,
    limit: number,
  ): Promise<string[]>;
  /** The same, nearest embedding first (same model and size only). */
  searchProductsVector(
    locationIds: readonly string[],
    model: string,
    vector: readonly number[],
    limit: number,
  ): Promise<string[]>;
  searchServicesText(
    vendorIds: readonly string[],
    category: string | undefined,
    text: string,
    limit: number,
  ): Promise<string[]>;
  searchServicesVector(
    vendorIds: readonly string[],
    category: string | undefined,
    model: string,
    vector: readonly number[],
    limit: number,
  ): Promise<string[]>;

  /** The products the actor can see among `ids`; `lock`: theirs to change, as they are now. */
  products(ids: readonly string[], lock?: boolean): Promise<ProductRow[]>;
  product(id: string, lock?: boolean): Promise<ProductRow | undefined>;
  insertProduct(row: ProductRow): Promise<void>;
  /** Writes every mutable column back. */
  saveProduct(row: ProductRow): Promise<void>;
  services(ids: readonly string[]): Promise<ServiceRow[]>;
  service(id: string, lock?: boolean): Promise<ServiceRow | undefined>;
  insertService(row: ServiceRow): Promise<void>;
  saveService(row: ServiceRow): Promise<void>;
  listProducts(
    vendorId: string,
    filter: ListFilter,
    after: PageAfter | undefined,
    limit: number,
    now: Date,
  ): Promise<ProductRow[]>;
  listServices(
    vendorId: string,
    filter: ListFilter,
    after: PageAfter | undefined,
    limit: number,
  ): Promise<ServiceRow[]>;

  /** Every product of the store at the location, the oldest first. */
  listings(vendorId: string, locationId: string): Promise<Listing[]>;
  /** What the store said of these listings (or draft items). */
  mistaken(listingIds: readonly string[]): Promise<MistakenRow[]>;
  insertMistaken(row: MistakenRow): Promise<void>;

  menuImport(id: string, lock?: boolean): Promise<ImportRow | undefined>;
  /** Those still to finish (never published, discarded or past `now`), the newest first. */
  listImports(
    vendorId: string,
    now: Date,
    limit: number,
    filter?: {
      locationIds?: readonly string[] | undefined;
      after?: { createdAt: Date; id: string } | undefined;
    },
  ): Promise<ImportRow[]>;
  insertImport(row: ImportRow): Promise<void>;
  setImportStatus(id: string, status: ImportRow["status"]): Promise<void>;
  /** Past their 30 days, the longest past first (the system alone). */
  expiredImports(
    now: Date,
    after: { expiresAt: Date; id: string } | undefined,
    limit: number,
  ): Promise<{ id: string; expiresAt: Date }[]>;
  /** With its items (the system alone, and only one past its 30 days). */
  deleteImport(id: string): Promise<void>;
  /** All of an import's items, by position. */
  importItems(importId: string): Promise<ImportItemRow[]>;
  /** Those after a position, by position; in one state, if given. */
  pageImportItems(
    importId: string,
    state: ItemState | undefined,
    after: number,
    limit: number,
  ): Promise<ImportItemRow[]>;
  countImportItems(
    importIds: readonly string[],
  ): Promise<{ importId: string; state: ItemState; items: number }[]>;
  insertImportItems(rows: readonly ImportItemRow[]): Promise<void>;
  /** Writes back what can change of an item: never its place, its section or what was printed. */
  saveImportItems(rows: readonly ImportItemRow[]): Promise<void>;
  deleteImportItems(importId: string): Promise<void>;

  vendorStatus(vendorId: string): Promise<z.infer<typeof VendorStatus> | undefined>;
  /**
   * Forward only: a status older than the one held changes nothing; at the same instant a status
   * that is not approved wins (fail closed whatever the delivery order).
   */
  setVendorStatus(
    vendorId: string,
    kind: "product" | "service",
    status: z.infer<typeof VendorStatus>,
    at: Date,
  ): Promise<void>;

  quote(id: string, lock?: boolean): Promise<QuoteRow | undefined>;
  insertQuote(row: QuoteRow): Promise<void>;
  /** Writes status, amount, validity, note, quoted and decided back. */
  saveQuote(row: QuoteRow): Promise<void>;
  /** Quoted and past their validity, the longest past first: their ids. */
  expiredQuotes(now: Date, limit: number): Promise<string[]>;
  /** Marks the user's account closed, for good (the system alone). */
  closeUser(userId: string, closedAt: Date): Promise<void>;
  /** Whether it is; the system and the user's own actor see it (RLS), anyone else reads `false`. */
  userClosed(userId: string): Promise<boolean>;
  /**
   * Erases the description, photo keys and vendor's note of the user's requests, and ends the open
   * ones; how many.
   */
  eraseUserQuotes(userId: string, at: Date): Promise<number>;
  /** Erases those of requests made before `before`; how many. */
  eraseOldQuotes(before: Date, at: Date): Promise<number>;

  enqueueEmbedding(job: {
    id: string;
    entity: Entity;
    entityId: string;
    vendorId: string;
    requestedAt: Date;
  }): Promise<void>;
  /** Keeps each listing's newest job and drops the older ones; how many were dropped. */
  dropSupersededJobs(): Promise<number>;
  /**
   * Takes up to `limit` listings whose job is due and was taken fewer than `tries` times, the
   * longest waiting first; each one's next try is further away (src/db.ts JOBS_CLAIM_SQL). A
   * listing another transaction takes at that moment is left out, not replaced by the next one
   * (src/jobs.ts `withJobs`).
   */
  claimEmbeddingJobs(now: Date, tries: number, limit: number): Promise<JobClaim[]>;
  /** The listing's text to embed; undefined when it is gone or inactive. */
  embeddingText(entity: Entity, id: string): Promise<string | undefined>;
  putEmbedding(entity: Entity, id: string, model: string, vector: readonly number[]): Promise<void>;
  /** Removes the entity's jobs requested up to `requestedAt`; how many there still were. */
  finishEmbeddingJobs(entity: Entity, id: string, requestedAt: Date): Promise<number>;

  /** Serialises writes under one key (an advisory lock for the transaction). */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
  /** Which of these keys are taken. */
  keyedAmong(method: string, keys: readonly string[]): Promise<string[]>;
  /** Refuses IDEMPOTENCY_KEY_REUSED when the key is already taken. */
  putKeyed(
    method: string,
    key: string,
    owner: { userId?: string | undefined; vendorId?: string | undefined },
    row: KeyedRow,
  ): Promise<void>;
  /** How many answers of this method a vendor was given after `after`. */
  keyedSince(method: string, vendorId: string, after: Date): Promise<number>;
  /** Keyed answers made before `before`, and the user's own; how many. */
  pruneKeyed(before: Date): Promise<number>;
  deleteUserKeyed(userId: string): Promise<number>;

  writeEvent(envelope: Envelope): Promise<void>;
  /** True the first time this event id is seen (packages/sdk processOnce). */
  recordEvent(eventId: string): Promise<boolean>;
  pruneEvents(before: Date): Promise<number>;
}

export interface Store {
  tx<T>(actor: Actor, work: (tx: Tx) => Promise<T>, access?: "read" | "write"): Promise<T>;
}
