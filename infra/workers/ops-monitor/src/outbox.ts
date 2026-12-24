import { z } from "zod";

import { mailOnce, type Mailer, type Store, tryRead } from "./checks";

/**
 * Events that wait in a service's outbox (D-240). A service writes what happened to its outbox and
 * a publisher sends it on; a row that cannot be sent (its queue missing or down, its publisher not
 * running) waits there for ever, tried again every few minutes. Every quarter of an hour the
 * database says, for each service, how many rows wait and since when (`monitor.outbox_waiting()`,
 * migration 0055: never an id, a type or what an event says), and this says so by email:
 * - when a service's oldest row has waited too long: one email for all that are stuck then;
 * - when that is over: once nothing has waited too long for an hour, so on and off is one thing;
 * - one reminder a day at most in between.
 * What was told is kept in `outbox:state`, written only after its email went out; `mailOnce` (D-233)
 * keeps one that went out from going again when that could not be saved.
 * A look that gets no answer for an hour is told as well (`lookFailed`): nothing else would say that
 * nobody is looking, and a very long queue is one of the things that can make it fail.
 */

export interface OutboxRow {
  service: string;
  waiting: number;
  /** When the oldest row was written: a failed try never changes it. */
  oldest: Date | null;
}

interface Part {
  /** What the service does, for someone who does not know its name. */
  name: string;
  /** "What it can mean", for a customer or a store. */
  risk: string;
  /** Too long, when not `TOO_LONG_MS`. */
  tooLongMs?: number;
  /** Nothing sends its events yet, so they wait by design: in the weekly report, never an email. */
  noSender?: true;
}

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Longer than anything that heals by itself: a publisher runs every minute, a failed row waits at
 * most 5 minutes (packages/sdk) and one held by a run that died at most 15 (agent-orchestrator). */
const TOO_LONG_MS = 30 * MINUTE_MS;
/** How long nothing may have waited too long before it counts as over. */
const OVER_MS = HOUR_MS;

/** Every service with an outbox (a test compares with migration 0055 and with who has a sender). */
export const PARTS: Readonly<Record<string, Part>> = {
  "user-service": {
    name: "customer accounts",
    risk: "the rest of Dovo may not know of a sign-up, a changed name or a closed account.",
    noSender: true,
  },
  "auth-security-service": {
    name: "PINs and security",
    risk: "an order may not go on after its customer typed their PIN, or a frozen account may not be frozen everywhere.",
  },
  "vendor-service": {
    name: "store accounts",
    risk: "a store that was approved, paused or changed may still look as it did before.",
  },
  "catalogue-quotes-service": {
    name: "products and quotes",
    risk: "a store may not hear that a quote was asked for, or a customer that theirs is ready.",
  },
  "order-booking-service": {
    name: "orders and bookings",
    risk: "a store may not hear of a new order or booking, or a customer that theirs is ready or cancelled.",
  },
  "wallet-payments-service": {
    name: "payments",
    risk: "an order may not know that it was paid, and a customer may not hear about a refund.",
  },
  "delivery-service": {
    name: "deliveries",
    risk: "a customer may not hear that the courier has their order, and the order may stay open.",
  },
  "notification-service": {
    name: "alerts to stores",
    risk: "a store may not get the text about a new order, a booking or a payout.",
  },
  "reviews-disputes-service": {
    name: "reviews and disputes",
    risk: "a customer's complaint may not have reached the store or the staff list.",
    noSender: true,
  },
  "admin-service": {
    name: "settings",
    risk: "little: the other parts read a changed setting by themselves.",
    noSender: true,
  },
  "messaging-gateway": {
    name: "texts",
    risk: "customers or stores may have texted Dovo and got no answer.",
  },
  "agent-orchestrator": {
    name: "the conversation",
    risk: "a customer who was told that a person will reply may be waiting with nobody told.",
  },
  "analytics-service": {
    name: "reports",
    risk: "nothing a customer or a store sees; a request to delete someone's data may look unfinished.",
    // It sends right after an erasure and else once a day (its src/publisher.ts waits as long).
    tooLongMs: 25 * HOUR_MS,
  },
};

const Time = z.iso.datetime();
/** What was told: when the last email went out, and what is stuck. */
const State = z.object({
  at: Time,
  stuck: z.record(z.string(), z.object({ since: Time, fine: Time.optional() })),
});
/** The last answer of the database, for the weekly report. */
const Last = z.object({
  at: Time,
  waiting: z.array(z.object({ service: z.string(), waiting: z.number(), oldest: Time })),
});
const STATE_KEY = "outbox:state";
const LAST_KEY = "outbox:last";
/** When a look first failed, for a monitor whose look never worked. */
const FAILED_KEY = "outbox:first-failed";

/** The record as stored; undefined when it is not one. */
function parse<Schema extends z.ZodType>(schema: Schema, raw: string | null) {
  try {
    return schema.safeParse(JSON.parse(raw ?? "")).data;
  } catch {
    return undefined;
  }
}

const partOf = (service: string): Part | undefined => PARTS[service];
const nameOf = (service: string): string => partOf(service)?.name ?? service;
/** "payments (wallet-payments-service)", or the service alone when there are no words for it. */
const inFull = (service: string): string => {
  const part = partOf(service);
  return part === undefined ? service : `${part.name} (${service})`;
};
const names = (services: readonly string[]): string =>
  services.length > 3 ? `${services.length} parts` : services.map(nameOf).join(", ");
const plural = (count: number, unit: string): string => `${count} ${unit}${count === 1 ? "" : "s"}`;

function ageOf(ms: number): string {
  if (ms < HOUR_MS) return plural(Math.floor(ms / MINUTE_MS), "minute");
  if (ms < DAY_MS) return plural(Math.floor(ms / HOUR_MS), "hour");
  return plural(Math.floor(ms / DAY_MS), "day");
}

type Waiting = OutboxRow & { oldest: Date };

/** The rows that have waited too long at `now`, those with no sender yet included. */
const lateOnes = (rows: readonly OutboxRow[], now: Date): Waiting[] =>
  rows.filter(
    (row): row is Waiting =>
      row.oldest !== null &&
      now.getTime() - row.oldest.getTime() > (partOf(row.service)?.tooLongMs ?? TOO_LONG_MS),
  );

function stuckEmail(
  late: readonly Waiting[],
  over: readonly string[],
  { now, environment, still }: { now: Date; environment: string; still: boolean },
): { subject: string; lines: string[] } {
  const services = late.map((row) => row.service);
  const where = services.length === 1 ? services.join() : `${services.length} services`;
  return {
    subject: `${still ? "Still stuck" : "Stuck"} inside Dovo: ${names(services)}`,
    lines: [
      "The parts of Dovo tell each other what happened with small internal messages. They normally go out within a minute.",
      `These have waited too long (${environment}):`,
      ...late.flatMap(({ service, waiting, oldest }) => {
        const age = ageOf(now.getTime() - oldest.getTime());
        const risk = partOf(service)?.risk;
        return [
          `- ${inFull(service)}: ${waiting} waiting, the oldest for ${age}.`,
          ...(risk === undefined ? [] : [`  What it can mean: ${risk}`]),
        ];
      }),
      ...(over.length > 0 ? [`No longer stuck: ${names(over)}.`] : []),
      "Nothing is lost: they are kept, and go out once the cause is gone.",
      `What to do: ask Claude now: "Events are stuck in the outbox of ${where} in ${environment}. Why?"`,
      "You get one email when it is over, one if another part gets stuck, and otherwise at most one a day.",
    ],
  };
}

function overEmail(
  over: readonly { service: string; since: string }[],
  still: readonly string[],
): { subject: string; lines: string[] } {
  return {
    subject: `No longer stuck inside Dovo: ${names(over.map(({ service }) => service))}`,
    lines: [
      ...over.map(
        ({ service, since }) =>
          `- ${inFull(service)}: nothing has waited too long for the last hour. The oldest had waited since ${since}.`,
      ),
      "Customers or stores may have heard late about something from that time.",
      still.length === 0
        ? "Nothing to do now."
        : `Still stuck: ${names(still)}. You get an email when that is over.`,
    ],
  };
}

/** One look: emails what changed since the last one. Throws when an email or its state failed, so
 * the caller logs it; the next look tries again. */
export async function watchOutboxes(
  rows: readonly OutboxRow[],
  deps: { store: Store; mailer: Mailer; now: Date; environment: string },
): Promise<{ stuck: string[]; told: boolean }> {
  const { store, now, environment } = deps;
  const at = now.toISOString();
  const waiting = rows.flatMap(({ service, waiting, oldest }) =>
    oldest === null ? [] : [{ service, waiting, oldest: oldest.toISOString() }],
  );
  // Not saved: the weekly report then says that the look has stopped.
  await store.put(LAST_KEY, JSON.stringify({ at, waiting })).catch(() => undefined);

  const before = parse(State, await store.get(STATE_KEY)) ?? { at: "first", stuck: {} };
  const late = lateOnes(rows, now).filter(({ service }) => partOf(service)?.noSender !== true);
  const stuck = late.map(({ service }) => service);
  const next: z.output<typeof State>["stuck"] = {};
  const changes: string[] = [];
  for (const { service, oldest } of late) {
    const told = before.stuck[service];
    if (told === undefined) changes.push(`${service}+`);
    next[service] = { since: told?.since ?? oldest.toISOString() };
  }
  const still = changes.length === 0;
  const over: { service: string; since: string }[] = [];
  for (const [service, { since, fine = at }] of Object.entries(before.stuck)) {
    if (next[service] !== undefined) continue;
    if (now.getTime() - Date.parse(fine) < OVER_MS) {
      next[service] = { since, fine };
    } else {
      over.push({ service, since });
      changes.push(`${service}-`);
    }
  }
  if (changes.length === 0 && stuck.length > 0 && now.getTime() - Date.parse(before.at) >= DAY_MS) {
    changes.push("daily");
  }

  const told = changes.length > 0;
  if (told) {
    const { subject, lines } =
      still && over.length > 0
        ? overEmail(over, stuck)
        : stuckEmail(
            late,
            over.map(({ service }) => service),
            { now, environment, still },
          );
    // The email before it is part of the name, so what comes back later is told again.
    await mailOnce(deps, `outbox:${before.at}:${changes.sort().join()}`, subject, lines);
  }
  const after = JSON.stringify({ at: told ? at : before.at, stuck: next });
  if (after !== JSON.stringify(before)) await store.put(STATE_KEY, after);
  return { stuck, told };
}

/**
 * A look that got no answer. Once none has worked for an hour: an email, then one a day at most
 * while it lasts. The last look that worked is what the hour and the days are counted from, so
 * nothing has to be cleared when it works again. True when an email went out now.
 */
export async function lookFailed(deps: {
  store: Store;
  mailer: Mailer;
  now: Date;
  environment: string;
}): Promise<boolean> {
  const { store, now, environment } = deps;
  const since =
    parse(Last, await store.get(LAST_KEY))?.at ?? Time.safeParse(await store.get(FAILED_KEY)).data;
  if (since === undefined) {
    await store.put(FAILED_KEY, now.toISOString());
    return false;
  }
  const ms = now.getTime() - Date.parse(since);
  if (ms < HOUR_MS) return false;
  return mailOnce(
    deps,
    `outbox-unseen:${since}:${Math.floor(ms / DAY_MS)}`,
    "Cannot check for stuck messages inside Dovo",
    [
      "The parts of Dovo tell each other what happened with small internal messages. Every 15 minutes this monitor checks that none is stuck.",
      `No check has worked since ${since} (${environment}), so one that gets stuck now goes unseen.`,
      "It can mean that the database does not answer, that the monitor may no longer ask it, or that very many messages wait.",
      `What to do: ask Claude now: "The outbox check of ops-monitor fails in ${environment}. Why?"`,
      "You get this email once a day at most, until a check works again.",
    ],
  );
}

/** The weekly report's lines. `clean` is false when something is stuck, or when the look has
 * stopped or never worked. */
export async function outboxReport({
  store,
  now,
}: {
  store: Store;
  now: Date;
}): Promise<{ clean: boolean; lines: string[] }> {
  const what = "- internal messages between Dovo's parts:";
  const raw = await tryRead(store, LAST_KEY);
  if (raw === null) return { clean: false, lines: [`${what} not checked yet`] };
  const last = raw === undefined ? undefined : parse(Last, raw);
  if (last === undefined) return { clean: false, lines: [`${what} could not be read`] };
  if (!(now.getTime() - Date.parse(last.at) <= HOUR_MS)) {
    const stopped = `last checked ${last.at} (it should be every 15 minutes)`;
    return { clean: false, lines: [`${what} ${stopped}`] };
  }
  const rows = last.waiting.map((row) => ({ ...row, oldest: new Date(row.oldest) }));
  const late = lateOnes(rows, new Date(last.at)).map(({ service, waiting, oldest }) => ({
    known: partOf(service)?.noSender === true,
    messages: `${plural(waiting, "internal message")} of ${inFull(service)}`,
    since: oldest.toISOString().slice(0, 10),
  }));
  const stuck = late.filter(({ known }) => !known);
  return {
    clean: stuck.length === 0,
    lines: [
      ...(stuck.length === 0 ? [`${what} none stuck at ${last.at}`] : []),
      ...stuck.map(({ messages, since }) => `- STUCK: ${messages} since ${since}`),
      ...late
        .filter(({ known }) => known)
        .map(
          ({ messages, since }) =>
            `- known: ${messages} wait since ${since}; the part that sends them is not built yet`,
        ),
    ],
  };
}
