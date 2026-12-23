import { orderBookingEvents } from "@heydovo/contracts";
import type { EventDef, StaffActor, VendorActor } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { vi } from "vitest";
import type { z } from "zod";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";

/**
 * Helpers for test/integration: every call goes through this Worker's real entrypoints, queue
 * handler and cron handler, with its real configuration (Postgres as `svc_reviews_app`, the
 * evidence bucket, r2-backup's real Worker). Only the clock is moved (Date alone, so the database
 * driver's timers run as usual): the Worker passes every time it writes from `Date.now()`, with
 * one exception, `reviews.idempotency.created_at` (the database's `now()`), so a daily job on a
 * moved clock purges every keyed answer in the database: never replay a key after `runDaily`.
 * INSPECT_DB and EVIDENCE_BACKUP_INSPECT only look at what the Worker did.
 */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

interface InspectEnv {
  INSPECT_DB: Hyperdrive;
  EVIDENCE_BUCKET: R2Bucket;
  EVIDENCE_BACKUP_INSPECT: R2Bucket;
}
export const bindings = env as unknown as InspectEnv;

/**
 * Each test starts its clock 200 weeks after the previous test's, on a Wednesday at noon UTC, so
 * one test's jobs never reach a later test's rows. The database is shared by every file and each
 * file loads these helpers afresh, so each file passes its own base (`useEpochBase`), 300 years
 * apart: no file's jobs reach another file's rows either. Every assertion still names its own ids.
 */
let epoch = Date.parse("2027-01-06T12:00:00.000Z");
/** Moves this file's clocks `n` × 300 years (15,660 weeks, so still a Wednesday) ahead. */
export function useEpochBase(n: number): void {
  epoch = Date.parse("2027-01-06T12:00:00.000Z") + n * 15_660 * 7 * DAY;
}
export function startClock(): number {
  vi.useFakeTimers({ toFake: ["Date"] });
  epoch += 200 * 7 * DAY;
  vi.setSystemTime(epoch);
  return epoch;
}
export const now = () => Date.now();
export const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
export const stopClock = () => vi.useRealTimers();

export const key = (label = "it") => `${label}-${uuidv7()}`;
const meta = () => ({ correlationId: uuidv7() });

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
export async function call<T = unknown>(
  entrypoint: "AgentReviewsApi" | "AdminReviewsApi" | "VendorPortalApi",
  method: string,
  input: unknown,
): Promise<T> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no ${entrypoint}.${method}`);
  return (await fn(input, meta())) as T;
}

export async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error("expected a refusal");
}

export const vendor = (vendorId: string, over: Partial<VendorActor> = {}): VendorActor => ({
  kind: "vendor",
  id: uuidv7(),
  vendorId,
  role: "owner",
  locationIds: [],
  vendorStatus: "approved",
  via: "portal",
  ...over,
});

export const staff = (role: StaffActor["role"] = "support"): StaffActor => ({
  kind: "staff",
  id: uuidv7(),
  role,
  via: "admin_portal",
});

/** Approval ids are 22 characters of base64url (packages/contracts ApprovalId). */
export const approval = (n: number) => `approval${String(n).padStart(14, "0")}`;

/** A contract envelope as the producer's outbox would publish it (no Queue is bound yet). */
export function envelope<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
): unknown {
  return JSON.parse(
    JSON.stringify(
      buildEnvelope(
        def,
        { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: key("evt") },
        () => Date.now(),
      ),
    ),
  ) as unknown;
}

/** One message through the Worker's real queue handler: "ack" or "retry". */
export async function handle(body: unknown): Promise<"ack" | "retry"> {
  const outcomes: ("ack" | "retry")[] = [];
  await worker.queue(
    {
      queue: "it",
      messages: [
        {
          id: uuidv7(),
          timestamp: new Date(),
          body: structuredClone(body),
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
  const [outcome, ...more] = outcomes;
  if (outcome === undefined || more.length > 0)
    throw new Error(`queue outcome ${outcomes.join(",")}`);
  return outcome;
}

export async function deliver<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
): Promise<{ body: unknown; outcome: "ack" | "retry" }> {
  const body = envelope(def, data);
  return { body, outcome: await handle(body) };
}

/** The Worker's crons, through its real scheduled handler. */
export async function runTimers(): Promise<void> {
  await worker.scheduled(
    { cron: "*/15 * * * *", scheduledTime: Date.now(), noRetry: () => undefined },
    env,
  );
}
export async function runDaily(): Promise<void> {
  await worker.scheduled(
    { cron: "23 5 * * *", scheduledTime: Date.now(), noRetry: () => undefined },
    env,
  );
}

/** A read as `it_inspect` (superuser), for assertions only. */
export async function sql<Row = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as Row[];
  } finally {
    await client.end();
  }
}

/** The outbox events of a type whose data has `field` = `value`. */
export async function events(
  type: string,
  field: string,
  value: string,
): Promise<{ data: Record<string, unknown>; actor: unknown }[]> {
  return (
    await sql<{ envelope: { data: Record<string, unknown>; actor: unknown } }>(
      "select envelope from reviews.outbox where type = $1 and envelope->'data'->>$2 = $3 order by id",
      [type, field, value],
    )
  ).map((r) => r.envelope);
}

/** An evidence photo uploaded under its order or booking (`{refType}/{refId}/...`). */
export async function photo(refType: "order" | "booking", refId: string, n = 1): Promise<string> {
  const k = `${refType}/${refId}/photo-${n}.jpg`;
  await bindings.EVIDENCE_BUCKET.put(k, new Uint8Array([0xff, 0xd8, n]));
  return k;
}
export const inBucket = async (k: string) => (await bindings.EVIDENCE_BUCKET.head(k)) !== null;

/** order-booking's events for an order confirmed for `userId` by `vendorId`. */
export async function order(
  userId: string,
  vendorId: string,
  options: { delivered?: boolean; completed?: boolean; orderId?: string } = {},
): Promise<string> {
  const orderId = options.orderId ?? uuidv7();
  const confirmed = await deliver(orderBookingEvents["order.confirmed"], {
    orderId,
    ref: "D12345",
    userId,
    vendorId,
    locationId: uuidv7(),
    fulfilment: "delivery",
    totals: {
      itemsSubtotalCents: 2000,
      itemsTaxCents: 0,
      feesTaxCents: 0,
      taxCents: 0,
      deliveryFeeCents: 500,
      serviceFeeCents: 250,
      totalCents: 2750,
    },
    acceptDeadline: new Date(Date.now() + HOUR).toISOString(),
  });
  if (confirmed.outcome !== "ack") throw new Error("order.confirmed not acknowledged");
  if (options.delivered ?? true) {
    await deliver(orderBookingEvents["order.delivered"], { orderId, ref: "D12345" });
  }
  if (options.completed ?? true) {
    await deliver(orderBookingEvents["order.completed"], { orderId, ref: "D12345" });
  }
  return orderId;
}

export async function booking(
  userId: string,
  vendorId: string,
  options: { completed?: boolean } = {},
): Promise<string> {
  const bookingId = uuidv7();
  await deliver(orderBookingEvents["booking.confirmed"], {
    bookingId,
    ref: "B12345",
    userId,
    vendorId,
    slotStart: new Date(Date.now()).toISOString(),
    slotEnd: new Date(Date.now() + HOUR).toISOString(),
    emergency: false,
  });
  if (options.completed ?? true) {
    await deliver(orderBookingEvents["booking.completed"], { bookingId, ref: "B12345" });
  }
  return bookingId;
}

/**
 * Holds one of the Worker's transaction locks (`pg_advisory_xact_lock` on `<scope>:<id>`, as
 * src/db.ts `lockKey`) from another connection until `release` commits, to show what waits for it.
 */
export async function holdLock(scope: string, id: string): Promise<() => Promise<void>> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  await client.query("begin");
  await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`${scope}:${id}`]);
  return async () => {
    await client.query("commit");
    await client.end();
  };
}

/**
 * Runs one insert from another connection and leaves it uncommitted until `undo` rolls it back: the
 * Worker's insert of the same unique key waits for it, having already made its reads.
 */
export async function holdInsert(text: string, values: unknown[]): Promise<() => Promise<void>> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  await client.query("begin");
  await client.query(text, values);
  return async () => {
    await client.query("rollback");
    await client.end();
  };
}

/** Whether a promise is still pending after `ms` of real time. */
export async function pendingAfter(promise: Promise<unknown>, ms: number): Promise<boolean> {
  let settled = false;
  void promise.then(
    () => (settled = true),
    () => (settled = true),
  );
  await new Promise((r) => setTimeout(r, ms));
  return !settled;
}
