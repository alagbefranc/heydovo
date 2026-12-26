import { orderBookingEvents, userServiceEvents, walletPaymentsEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import type { z } from "zod";

import { hyperdriveConnect } from "../../src/db";
import type { Connect } from "../../src/db";
import type { Deps } from "../../src/events";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { pseudonymiserFrom } from "../../src/pseudonym";

/**
 * Helpers for test/integration: every event goes through this Worker's real queue handler, with its
 * real configuration (Postgres as `svc_analytics_app`), handed to it (`deliver`, which says what
 * became of each) or through the real local queues (`send`). INSPECT_DB only looks at what it
 * stored, and empties the tables between tests.
 */

export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const INBOX = "heydovo-local-analytics-service";
export const WALLET_LANE = `${INBOX}-from-wallet`;

/** For the tests alone (vitest.integration.config.ts). */
const bindings = env as unknown as {
  INSPECT_DB: Hyperdrive;
  INBOX: Queue;
  FROM_WALLET: Queue;
  SINK: Fetcher;
};

/** Onto the real local queue the event travels on; the Worker's own consumer takes it from there. */
export const send = ({ queue, body }: Event) =>
  (queue === WALLET_LANE ? bindings.FROM_WALLET : bindings.INBOX).send(body);

/** What reached user-service's inbox about this person. */
export async function answersFor(userId: string): Promise<{ data: { userId: string } }[]> {
  const arrived = await (
    await bindings.SINK.fetch("http://sink/")
  ).json<{ data: { userId: string } }[]>();
  return arrived.filter(({ data }) => data.userId === userId);
}

export interface Event {
  queue: string;
  body: { id: string; type: string; data: Record<string, unknown> };
}

/** A contract envelope as the producer's outbox would publish it, at the time given. */
export function event<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
  at: number,
): Event {
  const body = buildEnvelope(
    def,
    { data, actor: { kind: "system" }, correlationId: uuidv7(), idempotencyKey: `k-${uuidv7()}` },
    () => at,
  );
  const wallet = def.producers.length === 1 && def.producers[0] === "wallet-payments-service";
  return {
    queue: wallet ? WALLET_LANE : INBOX,
    body: JSON.parse(JSON.stringify(body)) as Event["body"],
  };
}

/** Messages through the Worker's real queue handler, one batch; what became of each, in order. */
export async function deliver(
  events: readonly Event[],
  using: unknown = env,
): Promise<("ack" | "retry")[]> {
  const outcomes: ("ack" | "retry")[] = [];
  for (const { queue, body } of events) {
    await worker.queue(
      {
        queue,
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
      using as Env,
    );
  }
  return outcomes;
}

/** Delivers events that must all be taken. */
export async function take(events: readonly Event[], using: unknown = env): Promise<void> {
  const outcomes = await deliver(events, using);
  if (outcomes.length !== events.length || outcomes.includes("retry")) {
    throw new Error(`not every event was taken: ${outcomes.join(",")}`);
  }
}

export const runDaily = (using: unknown = env): Promise<void> =>
  worker.scheduled(
    { cron: "41 6 * * *", scheduledTime: Date.now(), noRetry: () => undefined },
    using as Env,
  );

/** The Worker's own connection: Postgres as `svc_analytics_app`, under RLS. */
export const connect: Connect = hyperdriveConnect(
  env.HYPERDRIVE,
  createLogger({ service: "it", correlationId: uuidv7(), sink: () => undefined }),
);

/** What src/index.ts gives an event or the daily job, on another connection or clock. */
export const depsWith = (over: Partial<Deps> = {}): Deps => ({
  connect,
  pseudonymise: pseudonymiserFrom(env as unknown as Record<string, unknown>),
  now: () => Date.now(),
  ...over,
});

/**
 * The real connection, held just before the first statement `stop` picks: its transaction stays
 * open on the real database, with every lock it took, until `release`.
 * Wait for `held` together with the work itself, so work that fails before it says why at once.
 */
export function heldBefore(stop: (text: string) => boolean) {
  let arrived: () => void = () => undefined;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (arrived = resolve));
  const released = new Promise<void>((resolve) => (release = resolve));
  let stopped = false;
  const holding: Connect = async () => {
    const connection = await connect();
    return {
      query: async (text, values) => {
        if (!stopped && stop(text)) {
          stopped = true;
          arrived();
          await released;
        }
        return connection.query(text, values);
      },
      end: () => connection.end(),
    };
  };
  return {
    connect: holding,
    held,
    release: () => {
      release();
    },
  };
}

/** Until another transaction waits for a lock on the database, or a second has passed. */
export async function untilSomeoneWaits(): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    const [row] = await sql<{ n: number }>(
      "select count(*)::int as n from pg_locks where not granted",
    );
    if ((row?.n ?? 0) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

/** A statement as `it_inspect` (superuser). */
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

const TABLES = ["pseudonyms", "people", "orders", "refunds", "over_cap"] as const;

export const wipe = () =>
  sql(
    `truncate ${[...TABLES, "outbox", "processed_events"].map((t) => `analytics.${t}`).join(", ")}`,
  );

/** Every row of every table of facts, as text. */
export async function everythingStored(): Promise<string> {
  const out: string[] = [];
  for (const table of TABLES) {
    for (const row of await sql<{ row: string }>(
      `select row_to_json(t)::text as row from analytics.${table} t`,
    )) {
      out.push(`${table} ${row.row}`);
    }
  }
  return out.join("\n");
}

/** How many rows each table of facts holds. */
export async function counts(): Promise<Record<(typeof TABLES)[number], number>> {
  const [row] = await sql<Record<(typeof TABLES)[number], number>>(
    `select ${TABLES.map((t) => `(select count(*)::int from analytics.${t}) as ${t}`).join(", ")}`,
  );
  if (row === undefined) throw new Error("no counts");
  return row;
}

// --- The business events, as their producers send them ------------------------------------------

export const REF = "D48217";
export const ITEMS_LINE = "2 x Jollof rice";
export const CANCEL_REASON = "Changed my mind, call Ada";

export const registered = (userId: string, at: number) =>
  event(userServiceEvents["user.registered"], { userId, language: "en" }, at);
export const updated = (
  userId: string,
  changedFields: z.input<(typeof userServiceEvents)["user.updated"]["data"]>["changedFields"],
  at: number,
) => event(userServiceEvents["user.updated"], { userId, changedFields }, at);
export const verified = (userId: string, at: number) =>
  event(
    userServiceEvents["user.verified"],
    { userId, verifiedAt: new Date(at).toISOString() },
    at + 5,
  );
export const closed = (userId: string, at: number) =>
  event(
    userServiceEvents["user.closed"],
    {
      userId,
      mode: "delete",
      closedAt: new Date(at).toISOString(),
      erasureDueAt: new Date(at + 30 * DAY).toISOString(),
    },
    at,
  );

/** A Totals that adds up: 5% tax on the items, tax on the fees left out. */
export function totals(itemsSubtotalCents: number, serviceFeeCents = 250, deliveryFeeCents = 600) {
  const itemsTaxCents = Math.round(itemsSubtotalCents * 0.05);
  return {
    itemsSubtotalCents,
    itemsTaxCents,
    feesTaxCents: 0,
    taxCents: itemsTaxCents,
    deliveryFeeCents,
    serviceFeeCents,
    totalCents: itemsSubtotalCents + itemsTaxCents + deliveryFeeCents + serviceFeeCents,
  };
}

export interface OrderIds {
  orderId: string;
  userId: string;
  vendorId: string;
}
export const ids = (over: Partial<OrderIds> = {}): OrderIds => ({
  orderId: uuidv7(),
  userId: uuidv7(),
  vendorId: uuidv7(),
  ...over,
});

export const drafted = (o: OrderIds, at: number, items = 2000) =>
  event(
    orderBookingEvents["order.draft_created"],
    { ...o, ref: REF, fulfilment: "delivery", totals: totals(items) },
    at,
  );
export const confirmed = (o: OrderIds, at: number, items = 2000) =>
  event(
    orderBookingEvents["order.confirmed"],
    {
      ...o,
      ref: REF,
      locationId: uuidv7(),
      fulfilment: "delivery",
      totals: totals(items),
      acceptDeadline: new Date(at + 10 * MINUTE).toISOString(),
      itemsLine: ITEMS_LINE,
    },
    at,
  );
export const accepted = ({ orderId, vendorId }: OrderIds, at: number) =>
  event(orderBookingEvents["order.accepted"], { orderId, vendorId, ref: REF }, at);
export const declined = ({ orderId, vendorId }: OrderIds, at: number) =>
  event(
    orderBookingEvents["order.declined"],
    { orderId, vendorId, ref: REF, reason: "too_busy" },
    at,
  );
export const cancelled = (
  { orderId }: OrderIds,
  at: number,
  by: "user" | "vendor" | "staff" | "system" = "user",
) =>
  event(
    orderBookingEvents["order.cancelled"],
    { orderId, ref: REF, by, reason: CANCEL_REASON, refundCents: 2950 },
    at,
  );
export const completed = ({ orderId }: OrderIds, at: number) =>
  event(orderBookingEvents["order.completed"], { orderId, ref: REF }, at);
export const absorbed = ({ orderId }: OrderIds, at: number, absorbedCents = 700) =>
  event(
    orderBookingEvents["delivery.absorbed_over_cap"],
    { orderId, ref: REF, absorbedCents, capCents: 500, cause: "no_reply" },
    at,
  );
export const overCapCancelled = ({ orderId }: OrderIds, at: number, riseCents = 1900) =>
  event(
    orderBookingEvents["delivery.over_cap_cancelled"],
    { orderId, ref: REF, riseCents, refundCents: 2950, cause: "payment_not_completed" },
    at,
  );
export const refunded = (
  { orderId, userId }: OrderIds,
  at: number,
  amountCents = 500,
  over: Partial<z.input<(typeof walletPaymentsEvents)["refund.issued"]["data"]>> = {},
) =>
  event(
    walletPaymentsEvents["refund.issued"],
    {
      refundId: uuidv7(),
      userId,
      refType: "order",
      refId: orderId,
      amountCents,
      destination: "card",
      reasonKind: "item_issue",
      ...over,
    },
    at,
  );

/** An order from its first summary to its completion, 45 minutes later. */
export const wholeOrder = (o: OrderIds, at: number, items = 2000): Event[] => [
  drafted(o, at, items),
  confirmed(o, at + 2 * MINUTE, items),
  accepted(o, at + 5 * MINUTE),
  completed(o, at + 45 * MINUTE),
];
