import { courierTries, REFUSALS_TOLD, waitsForCourier } from "./courier";
import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { uuidv7 } from "./lib/ids";
import { isMoney, untaken } from "./retry";
import type { MoneyStep } from "./retry";
import { withSteps } from "./settle";
import type { BookingRow, OrderRow, Settlement } from "./store";
import { sha256Hex } from "./summary";

/**
 * What staff are told (the owner, 2026-12-24; D-118 item 2, D-229): a record in ops-monitor's KV
 * (`OPS_KV`, heydovo-<env>-ops), which ops-monitor emails once and marks sent. It holds a kind, how
 * many, the oldest one's id and step, and the time: never a name, a phone, an address, an amount or
 * a message.
 * - `settlement_stuck`: a money step still not taken an hour after it first could not be (it goes on
 *   being tried, src/retry.ts). The one being tried: a step behind it is told of in its own time;
 * - `settlement_refused`: the wallet or delivery-service refused a money step for good, so it is
 *   never asked again: a customer's refund, or a store's pay, that only a person can put right;
 * - `courier_refused`: an order ready at the store that Uber has refused a courier five times
 *   (src/courier.ts `courierTried`); it goes on being asked for, less and less often;
 * - `courier_not_booked`: an order an hour at the store without a courier for any other reason (an
 *   outage, a missing name, a fee above the agreed one). An order is told of once, as one or the other.
 *
 * One record of a kind per sweep, whatever the number of orders (an outage is one email, not five
 * hundred), and each step or order is counted in one: it is marked `told` (a refused step `done`)
 * once the record is written, and a write that fails leaves it for the next sweep. At most one record
 * of a kind an hour, or every ten minutes for `settlement_refused` (`EVERY_MS`), so a fault that
 * touches every order is never an email a minute. Told at the start of a sweep, from what the last one
 * left, so an outage that makes the tries slow never keeps staff from being told.
 */

/** The key prefix ops-monitor lists; keys are `alert:order-booking-service:<uuidv7>`. */
const ALERT_PREFIX = "alert:order-booking-service:";
/** An unsent record is dropped by KV after 30 days. */
const TTL_SECONDS = 30 * 86_400;
const HOUR = 3_600_000;
/** How long after one record of a kind the next may be written. */
const EVERY_MS: Record<StaffAlert["kind"], number> = {
  settlement_stuck: HOUR,
  // A person has to act on it, so the next one does not wait an hour.
  settlement_refused: HOUR / 6,
  courier_refused: HOUR,
  courier_not_booked: HOUR,
};

type RefType = "order" | "booking";
export interface StaffAlert {
  kind: "settlement_stuck" | "settlement_refused" | "courier_refused" | "courier_not_booked";
  /** How many are in this alert. */
  count: number;
  /** The oldest one. */
  refType: RefType;
  refId: string;
  /** Only for a money step. */
  step?: MoneyStep["kind"] | undefined;
}

/** True when the record was written. */
export type Alerter = (alert: StaffAlert, correlationId: string) => Promise<boolean>;

/** Writes the record; a KV failure is logged (`alert_write_failed`) and answered, never thrown. */
export function kvAlerter(kv: KVNamespace, now: () => number, logger: Deps["logger"]): Alerter {
  return async ({ kind, count, refType, refId, step }, correlationId) => {
    const at = now();
    try {
      await kv.put(
        `${ALERT_PREFIX}${uuidv7(at)}`,
        JSON.stringify({
          source: "order-booking-service",
          kind,
          count,
          refType,
          refId,
          step,
          at: new Date(at).toISOString(),
        }),
        { expirationTtl: TTL_SECONDS },
      );
      return true;
    } catch (error) {
      logger(correlationId).error("alert_write_failed", {
        kind,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      return false;
    }
  };
}

/** One thing to tell: a step of an order or booking, waiting since `since`; `key` is its marker's. */
interface Finding {
  refType: RefType;
  refId: string;
  since: string;
  key: string;
  step?: MoneyStep["kind"];
}

/** An order still waiting for a courier, refused often enough or for an hour, and staff not told. */
function withoutCourier(order: OrderRow, now: number) {
  const tries = courierTries(order);
  if (tries === undefined || !waitsForCourier(order) || tries.told === true) return undefined;
  const since = tries.since ?? tries.nextAt;
  const isRefused = tries.refusals >= REFUSALS_TOLD;
  if (!isRefused && now - Date.parse(since) < HOUR) return undefined;
  const finding: Finding = { refType: "order", refId: order.id, since, key: tries.key };
  return {
    kind: isRefused ? ("courier_refused" as const) : ("courier_not_booked" as const),
    finding,
  };
}

/** The refused steps of one order or booking that staff have not been told of. */
const refusedSteps = (refType: RefType, { id: refId, settlements }: OrderRow | BookingRow) =>
  settlements
    .filter((s) => isMoney(s))
    .filter((s) => s.refused === true && s.done !== true)
    .map((s): Finding => ({ refType, refId, since: s.since ?? "", key: s.key, step: s.kind }));

/**
 * The untold step an order or booking is stuck at: a try failed an hour or more after it first could
 * not be taken, so one the next try takes is never told. Always the first one waiting, the only one
 * tried (the marker is its own, so the next one's failure is told too); when it is no money itself
 * (`consume`), it is told as the money step it holds back.
 */
function stuckStep(refType: RefType, { id: refId, settlements }: OrderRow | BookingRow) {
  const tried = settlements.find(untaken);
  const step = settlements.find((s): s is MoneyStep => untaken(s) && isMoney(s))?.kind;
  if (tried?.since === undefined || tried.triedAt === undefined) return [];
  if (step === undefined || tried.told === true) return [];
  if (Date.parse(tried.triedAt) - Date.parse(tried.since) < HOUR) return [];
  const finding: Finding = { refType, refId, since: tried.since, key: tried.key, step };
  return [finding];
}

const PAGE = 200;
const MAX_PAGES = 25;

/** Every row `read` has, a page at a time by id, as the sweep reads them (src/jobs.ts). */
async function* paged<Row extends { id: string }>(
  read: (limit: number, after?: string) => Promise<Row[]>,
): AsyncGenerator<Row> {
  let after: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const rows = await read(PAGE, after);
    yield* rows;
    after = rows.at(-1)?.id;
    if (rows.length < PAGE) return;
  }
}

/** What the last sweep, and people since, have left for staff to know. */
export async function tellStaff(deps: Deps, correlationId: string): Promise<void> {
  const found: Record<StaffAlert["kind"], Finding[]> = {
    settlement_refused: [],
    settlement_stuck: [],
    courier_refused: [],
    courier_not_booked: [],
  };
  const look = (refType: RefType, row: OrderRow | BookingRow) => {
    found.settlement_refused.push(...refusedSteps(refType, row));
    found.settlement_stuck.push(...stuckStep(refType, row));
  };
  const { store } = deps;
  for await (const order of paged((n, after) =>
    store.tx(SYSTEM, (tx) => tx.openOrders(n, after)),
  )) {
    look("order", order);
    const waiting = withoutCourier(order, deps.now());
    if (waiting !== undefined) found[waiting.kind].push(waiting.finding);
  }
  for await (const booking of paged((n, after) =>
    store.tx(SYSTEM, (tx) => tx.openBookings(n, after)),
  )) {
    look("booking", booking);
  }
  await tell(deps, "settlement_refused", found.settlement_refused, correlationId);
  await tell(deps, "settlement_stuck", found.settlement_stuck, correlationId);
  await tell(deps, "courier_refused", found.courier_refused, correlationId);
  await tell(deps, "courier_not_booked", found.courier_not_booked, correlationId);
}

/**
 * The limit of `EVERY_MS`, and one sweep at a time: a lease of the key table (src/lease.ts's rows, on
 * the database's clock; the table lets go only of methods that begin `mintLease`). Taken for an hour
 * before the record is written, so with no database there is no record either, and one written whose
 * marks could not be saved is told again an hour later, never sooner. Once they are saved it is
 * held for the kind's own time.
 */
const LEASE_METHOD = "mintLeaseAlert";

async function tell(
  deps: Deps,
  kind: StaffAlert["kind"],
  found: Finding[],
  correlationId: string,
): Promise<void> {
  const oldest = found.reduce<Finding | undefined>(
    (a, b) => (a === undefined || b.since < a.since ? b : a),
    undefined,
  );
  if (oldest === undefined) return;
  const holder = await sha256Hex(crypto.randomUUID());
  /** Held for `ms` from now, or let go of at 0. */
  const hold = (ms: number) =>
    deps.store.tx(
      SYSTEM,
      async (tx) => {
        await tx.lockKey(LEASE_METHOD, kind);
        await tx.releaseLease(LEASE_METHOD, kind, holder);
        return ms > 0 && (await tx.takeLease(LEASE_METHOD, kind, holder, ms));
      },
      "write",
    );
  if (!(await hold(HOUR))) return;
  const { refType, refId, step } = oldest;
  const alert: StaffAlert = { kind, count: found.length, refType, refId, step };
  if (!(await deps.alert(alert, correlationId))) {
    await hold(0);
    return;
  }
  const isSaved = await markTold(deps, kind, found, correlationId);
  if (isSaved && EVERY_MS[kind] < HOUR) await hold(EVERY_MS[kind]);
}

/** Counted in a record: never again. True when every one was saved. */
async function markTold(
  deps: Deps,
  kind: StaffAlert["kind"],
  found: Finding[],
  correlationId: string,
): Promise<boolean> {
  const refs = new Map(found.map((f) => [f.refId, f.refType]));
  // A step's key begins with its order's or booking's id: no two rows share one.
  const keys = new Set(found.map((f) => f.key));
  let all = true;
  for (const [refId, refType] of refs) {
    const mark = (steps: Settlement[]) => {
      for (const s of steps.filter((one) => keys.has(one.key))) {
        if (kind !== "settlement_refused") s.told = true;
        else if (s.refused === true) s.done = true;
      }
      return true;
    };
    await withSteps(deps, refType, refId, mark).catch(() => {
      all = false;
      deps.logger(correlationId).warn("alert mark failed", { kind, refType, refId });
    });
  }
  return all;
}
