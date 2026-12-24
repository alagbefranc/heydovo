import type { Envelope, QuoteStatus, ServicePricingType, VendorStatus } from "@heydovo/contracts";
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

  /** The products the actor can see among `ids`. */
  products(ids: readonly string[]): Promise<ProductRow[]>;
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
  /** Quoted and past their validity (oldest first). */
  expiredQuotes(now: Date, limit: number): Promise<QuoteRow[]>;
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
   * longest waiting first; each one's next try is further away (src/db.ts JOBS_CLAIM_SQL).
   */
  claimEmbeddingJobs(now: Date, tries: number, limit: number): Promise<JobClaim[]>;
  /** The listing's text to embed; undefined when it is gone or inactive. */
  embeddingText(entity: Entity, id: string): Promise<string | undefined>;
  putEmbedding(entity: Entity, id: string, model: string, vector: readonly number[]): Promise<void>;
  /** Removes the entity's jobs requested up to `requestedAt`. */
  finishEmbeddingJobs(entity: Entity, id: string, requestedAt: Date): Promise<void>;

  /** Serialises writes under one key (an advisory lock for the transaction). */
  lockKey(method: string, key: string): Promise<void>;
  keyed(method: string, key: string): Promise<KeyedRow | undefined>;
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
