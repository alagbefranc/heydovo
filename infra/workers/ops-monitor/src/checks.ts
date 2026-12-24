/**
 * The jobs of the ops-monitor Worker (D-061), written against small interfaces so tests can drive
 * them without a network, a database or an inbox:
 * - uptime: each public `/health` in HEALTH_URLS (internal services have no public route; a health
 *   check for them comes with service bindings later), an email when a check goes down and when it
 *   comes back;
 * - the daily checks: the database (D-059: the extension list and the `public` schema) and the
 *   backups (r2-backup's last complete pass per bucket, and its failures);
 * - the weekly all-clear, so silence means the monitor itself stopped;
 * - messaging-gateway's alert records (D-118 item 2: the kill switch, Telnyx settings drift), each
 *   emailed once on the 5-minute run.
 * The events that wait in the services' outboxes are src/outbox.ts's (D-240).
 * Emails name hostnames, states, extension names and `public` object names: never a secret or
 * personal data. The state is written only after its email went out, so a failed send is retried;
 * one that went out is not sent again because something could not be saved (`mailOnce`).
 */

/** The extensions the staging database may have: Supabase's defaults and ours (0001).
 * infra/db/tests/01_roles_and_schemas.sql checks the same list plus pgTAP, which its own run
 * installs and removes; a test here keeps the two equal. A pgTAP left behind is reported. */
export const ALLOWED_EXTENSIONS = [
  "pg_graphql",
  "pg_stat_statements",
  "pg_trgm",
  "pgcrypto",
  "plpgsql",
  "postgis",
  "supabase_vault",
  "uuid-ossp",
  "vector",
] as const;

/** The ones migration 0001 adds; one missing breaks the services that use it. */
export const REQUIRED_EXTENSIONS = ["pg_trgm", "postgis", "vector"] as const;

export interface Store {
  get(key: string): Promise<string | null>;
  /** `ttlSeconds`: KV drops the key after it (at least 60). */
  put(key: string, value: string, ttlSeconds?: number): Promise<void>;
}

/** The store with KV's prefix listing and delete, for other Workers' alert records. */
export interface AlertStore extends Store {
  list(prefix: string): Promise<string[]>;
  delete(key: string): Promise<void>;
}

export interface Mailer {
  send(subject: string, lines: readonly string[]): Promise<void>;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface CheckState {
  state: "up" | "down";
  since: string;
}

/** One stored record; `undefined` when the store itself failed, so one bad read is reported in its
 * own line and never stops the rest of a run. The store logs the failure (src/index.ts). */
export async function tryRead(store: Store, key: string): Promise<string | null | undefined> {
  try {
    return await store.get(key);
  } catch {
    return undefined;
  }
}

const HOUR_MS = 3_600_000;
/** How long an email that may have gone out is held back, and how often one goes unremembered. */
const DOUBT_MS = 15 * 60_000;
const MAILED_TTL_SECONDS = 86_400;

/**
 * Sends one of the 5-minute run's emails, once. `name` is the one thing it tells. The caller keeps
 * that it is done; when that fails, the next run comes here again, so what happened is kept here
 * too, each under a key of its own (KV takes one write a second to a key):
 * - `mailed:` it went out: never again; the caller only tries to keep it once more;
 * - `mailing:` it is about to go, and `mailing-failed:` it did not: tried again on the next run;
 * - only `mailing:`: the Worker died, or the store stopped taking writes: it may have gone out, so
 *   it waits 15 minutes and goes again.
 * When not even `mailing:` can be written, only the first run of each quarter of an hour sends:
 * never none, since silence would hide a site that is down. True when it went out now; throws when
 * it did not.
 */
export async function mailOnce(
  deps: { store: Store; mailer: Mailer; now: Date },
  name: string,
  subject: string,
  lines: readonly string[],
): Promise<boolean> {
  const { store, now } = deps;
  const at = now.toISOString();
  const keep = (key: string): Promise<boolean> =>
    store.put(`${key}:${name}`, at, MAILED_TTL_SECONDS).then(
      () => true,
      () => false,
    );
  if ((await store.get(`mailed:${name}`)) !== null) return false;
  const last = await store.get(`mailing:${name}`);
  const age = now.getTime() - Date.parse(last ?? "");
  if (age >= 0 && age < DOUBT_MS && (await store.get(`mailing-failed:${name}`)) !== last) {
    throw new Error("may have been sent");
  }
  if (!(await keep("mailing")) && now.getUTCMinutes() % 15 >= 5) {
    throw new Error("the store takes no writes");
  }
  try {
    await deps.mailer.send(subject, lines);
  } catch (error) {
    await keep("mailing-failed");
    throw error;
  }
  await keep("mailed");
  return true;
}

const HEALTH_TIMEOUT_MS = 10_000;

/** One `/health` check: up only on a 200 whose JSON body says `"status": "ok"`. */
export async function isHealthy(fetcher: Fetch, url: string): Promise<boolean> {
  try {
    const response = await fetcher(url, {
      method: "GET",
      redirect: "manual",
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    if (response.status !== 200) return false;
    const body: unknown = await response.json();
    return (
      typeof body === "object" && body !== null && (body as { status?: unknown }).status === "ok"
    );
  } catch {
    return false;
  }
}

const stateKey = (url: string): string => `uptime:${url}`;

function readState(raw: string | null): CheckState | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<CheckState>;
    if ((parsed.state === "up" || parsed.state === "down") && typeof parsed.since === "string") {
      return { state: parsed.state, since: parsed.since };
    }
  } catch {
    // An unreadable state is treated as unknown; the next check writes a good one.
  }
  return null;
}

/** Checks every URL at once and emails once per change: down (or first seen down) and back up. A URL
 * whose state could not be read, emailed or saved counts as `unsent` and is tried again next run;
 * `uptime:lastRun` moves only when there was none, so the weekly report shows a fault that lasts. */
export async function runUptime(
  urls: readonly string[],
  deps: { fetcher: Fetch; store: Store; mailer: Mailer; now: Date },
): Promise<{ down: string[]; unsent: number }> {
  const results = await Promise.all(
    urls.map(async (url) => ({ url, healthy: await isHealthy(deps.fetcher, url) })),
  );
  const down: string[] = [];
  let unsent = 0;
  for (const { url, healthy } of results) {
    const state = healthy ? "up" : "down";
    if (!healthy) down.push(url);
    try {
      const before = readState(await deps.store.get(stateKey(url)));
      if (before?.state === state) continue;
      // One change, one name: the state it leaves is part of it, so a check that flaps within the
      // hour still tells each change.
      const change = `${url}:${state}:${before?.since ?? "first"}`;
      if (state === "down") {
        await mailOnce(deps, change, `DOWN: ${new URL(url).hostname}`, [
          `${url} did not answer "ok" at ${deps.now.toISOString()}.`,
          "You will get one more email when it is back.",
        ]);
      } else if (before?.state === "down") {
        await mailOnce(deps, change, `Back up: ${new URL(url).hostname}`, [
          `${url} answers "ok" again at ${deps.now.toISOString()} (down since ${before.since}).`,
        ]);
      }
      // Saved only once the email went out: a failed send is tried again next run.
      await deps.store.put(stateKey(url), JSON.stringify({ state, since: deps.now.toISOString() }));
    } catch {
      unsent += 1;
    }
  }
  if (unsent === 0) await deps.store.put("uptime:lastRun", deps.now.toISOString());
  return { down, unsent };
}

/** r2-backup's pass state per bucket (its `backup:<kind>` keys in the same store). */
export const BACKUP_KINDS = ["docs", "evidence"] as const;
const DAY_MS = 86_400_000;

/** Problems with the backups: a pass not completed within two days, or one that had failures. */
export async function backupProblems(store: Store, now: Date): Promise<string[]> {
  const problems: string[] = [];
  for (const kind of BACKUP_KINDS) {
    const raw = await tryRead(store, `backup:${kind}`);
    if (raw === undefined) {
      problems.push(
        `backup of ${kind}: the monitor could not read the last result (see its own logs)`,
      );
      continue;
    }
    let last: { lastCompleteAt?: unknown; lastFailures?: unknown } = {};
    try {
      last = raw === null ? {} : (JSON.parse(raw) as typeof last);
    } catch {
      // unreadable: reported below as never completed
    }
    const at = typeof last.lastCompleteAt === "string" ? Date.parse(last.lastCompleteAt) : NaN;
    if (!(now.getTime() - at <= 2 * DAY_MS)) {
      problems.push(`backup of ${kind}: no complete pass in the last two days`);
    }
    if (typeof last.lastFailures === "number" && last.lastFailures > 0) {
      problems.push(
        `backup of ${kind}: ${last.lastFailures} object(s) failed to copy in the last pass`,
      );
    }
  }
  return problems;
}

/** The daily backup check: one email while anything is wrong. */
export async function runBackupCheck(deps: {
  store: Store;
  mailer: Mailer;
  now: Date;
}): Promise<string[]> {
  const problems = await backupProblems(deps.store, deps.now);
  if (problems.length > 0) {
    await deps.mailer.send("Backups need a look", [
      `The daily check at ${deps.now.toISOString()} found:`,
      ...problems.map((problem) => `- ${problem}`),
      "See the r2-backup Worker's logs (Workers & Pages > heydovo-r2-backup-staging > Logs).",
    ]);
  }
  return problems;
}

/** What the database check reads, through the monitor's own login (svc_monitor_app). */
export interface Catalog {
  extensions(): Promise<string[]>;
  publicObjects(): Promise<string[]>;
}

export interface DbResult {
  ok: boolean;
  problems: string[];
  checkedAt: string;
}

/** Compares the live catalog with what it should be; a failure to read is its own alert. */
export async function runDbCheck(
  catalog: Catalog,
  deps: { store: Store; mailer: Mailer; now: Date },
): Promise<DbResult> {
  const problems: string[] = [];
  try {
    const installed = await catalog.extensions();
    const allowed = new Set<string>(ALLOWED_EXTENSIONS);
    for (const name of installed) {
      if (!allowed.has(name)) problems.push(`extension not on the list: ${name}`);
    }
    for (const name of REQUIRED_EXTENSIONS) {
      if (!installed.includes(name)) problems.push(`required extension missing: ${name}`);
    }
    const objects = await catalog.publicObjects();
    if (objects.length > 0) {
      problems.push(`objects in the public schema: ${objects.slice(0, 20).join(", ")}`);
    }
  } catch {
    problems.push("the check could not read the database (connection or query failed)");
  }
  const result = { ok: problems.length === 0, problems, checkedAt: deps.now.toISOString() };
  if (!result.ok) {
    await deps.mailer.send("Database check: something changed", [
      `The daily check of the staging database at ${result.checkedAt} found:`,
      ...problems.map((problem) => `- ${problem}`),
      'Run Actions > "Database (staging)" for the full tests, and see infra/runbooks/rotation.md',
      "(After a suspected leak) if a role or extension changed without a migration.",
    ]);
  }
  // Saved after the email went out, as for uptime.
  await deps.store.put("db:last", JSON.stringify(result));
  return result;
}

const UNREAD = "could not be read";

/** The weekly all-clear: what is down, what is stuck in an outbox (src/outbox.ts), and when the
 * database was last checked. A record that cannot be read asks for a look; the report still goes
 * out, since silence means the monitor stopped. */
export async function sendWeekly(
  urls: readonly string[],
  deps: {
    store: Store;
    mailer: Mailer;
    now: Date;
    outboxes: { clean: boolean; lines: readonly string[] };
  },
): Promise<void> {
  const lines = [`Weekly report, ${deps.now.toISOString()}. The monitor is running.`];
  let uptimeClean = true;
  for (const url of urls) {
    const stored = await tryRead(deps.store, stateKey(url));
    const state = readState(stored ?? null);
    if (state?.state !== "up") uptimeClean = false;
    const missing = stored === undefined ? UNREAD : "not checked yet";
    lines.push(`- ${url}: ${state ? `${state.state} since ${state.since}` : missing}`);
  }
  const storedRun = await tryRead(deps.store, "uptime:lastRun");
  const lastRun = storedRun === undefined ? UNREAD : (storedRun ?? "never");
  const runAge = deps.now.getTime() - Date.parse(lastRun);
  if (urls.length > 0 && !(runAge <= 3_600_000)) {
    uptimeClean = false;
    lines.push(`- uptime checks: last complete run ${lastRun} (they should run every 5 minutes)`);
  }
  const backups = await backupProblems(deps.store, deps.now);
  lines.push(...(backups.length > 0 ? backups.map((p) => `- ${p}`) : ["- backups: complete"]));
  lines.push(...deps.outboxes.lines);
  const raw = await tryRead(deps.store, "db:last");
  // Clean only if the last check passed and ran within two days; anything else needs a look.
  let db = raw === undefined ? UNREAD : "never run";
  let dbClean = false;
  if (typeof raw === "string") {
    try {
      const last = JSON.parse(raw) as Partial<DbResult>;
      db = `${last.ok === true ? "clean" : "PROBLEMS"} at ${String(last.checkedAt)}`;
      const age = deps.now.getTime() - Date.parse(String(last.checkedAt));
      const recent = age >= 0 && age <= 2 * 86_400_000;
      if (!recent) db += " (older than two days: the daily check is not running)";
      dbClean = last.ok === true && recent;
    } catch {
      db = "unreadable";
    }
  }
  lines.push(`- database check: ${db}`);
  const clean = uptimeClean && dbClean && backups.length === 0 && deps.outboxes.clean;
  await deps.mailer.send(clean ? "Weekly: all clear" : "Weekly: needs a look", lines);
}

/** The services' records (their src/alerts.ts): `alert:<source>:<id>` in this Worker's KV. */
export const ALERT_PREFIX = "alert:";
const SENT_PREFIX = "alert-sent:";
/** Sent markers outlive any record still listed by KV's eventually consistent list. */
const SENT_TTL_SECONDS = 30 * 86_400;
/** At most this many emails a run; the rest wait for the next. */
const ALERTS_PER_RUN = 20;
/** When messaging-gateway's last check that found every Telnyx setting right started (ISO 8601). */
const LAST_CLEAN_KEY = "messaging-gateway:last_clean_check";

const KILL_SWITCH_REASONS: Record<string, string> = {
  global_ceiling: "second budget ceiling",
  webhook_changed: "webhook changed",
  profile_unreadable: "messaging profile unreadable",
  number_moved: "number moved to another profile",
  unknown: "reason not recorded",
};
const KILL_SWITCH_WHY: Record<string, string> = {
  global_ceiling: "The day's model spend reached the second ceiling (D-109 item 2).",
  webhook_changed:
    "The messaging profile's webhook URL was changed in Telnyx (D-078 rule 4); it is put back separately (see the next email).",
  profile_unreadable:
    "The messaging profile was gone (404) or refused our key three times in a row, so the switch failed closed (D-121).",
  number_moved:
    "Our number was found on another messaging profile, which reroutes its texts; it is put back separately (see the next email).",
  unknown: "Its first alert could not be written; see the Worker's logs (relay_kill_switch_on).",
};

interface AlertText {
  subject: string;
  lines: string[];
}

/** The record as stored; undefined when it is not one. */
function parseRecord(raw: string | null): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(raw ?? "");
    return parsed !== null && typeof parsed === "object"
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** The last clean check's time; undefined when it is missing, cannot be read or lies in the future. */
async function lastCleanCheck(store: Store, now: Date): Promise<number | undefined> {
  const time = Date.parse((await tryRead(store, LAST_CLEAN_KEY)) ?? "");
  return time <= now.getTime() ? time : undefined;
}

/** An alert written (`written`, NaN when unknown) more than an hour ago says its age first. */
function withAge({ subject, lines }: AlertText, written: number, now: Date): AlertText {
  const age = now.getTime() - written;
  if (!(age > HOUR_MS)) return { subject, lines };
  const hours = Math.floor(age / HOUR_MS);
  const [count, unit] = hours < 24 ? [hours, "hour"] : [Math.floor(hours / 24), "day"];
  const late = `Late alert, ${count} ${unit}${count === 1 ? "" : "s"} old`;
  const at = new Date(written).toISOString();
  return {
    subject: `${late}: ${subject}`,
    lines: [`${late}: it was written at ${at} and is only sent now.`, ...lines],
  };
}

/** A whole number a record may put in an email, as text; anything else is not read. */
const wholeNumber = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 1_000_000_000
    ? value
    : undefined;

/**
 * messaging-gateway's runaway watch (its src/watch.ts): too many texts or too much model use. In
 * short words for a phone: what is happening, what was stopped, what to do, how often it comes.
 * Only checked whole numbers go in; undefined when the record is not one of these or not readable.
 */
function runawayEmail(record: Record<string, unknown>, environment: string): AlertText | undefined {
  const count = wholeNumber(record["count"]);
  const limit = wholeNumber(record["limit"]);
  const ask = `What to do: ask Claude now: "Look at messaging-gateway in ${environment}. Is something in a loop?"`;
  const hourly = "You get at most one email like this an hour.";
  const nothingStopped = "Nothing was stopped.";

  if (record["kind"] === "model_budget") {
    const percent = record["percent"];
    if (percent !== 50 && percent !== 80) return undefined;
    return {
      subject: `AI model budget: ${percent}% used this month`,
      lines: [
        `The AI model has used ${percent}% of this month's budget (${environment}).`,
        "It is still working. If it uses a whole day's share in one day, it turns itself off and customers get a fixed reply.",
        `What to do: near the end of the month, nothing. Early in the month, ask Claude: "Why is the model budget in ${environment} going so fast?"`,
        "This email comes once a month at 50% and once at 80%.",
      ],
    };
  }
  if (count === undefined || limit === undefined) return undefined;
  switch (record["kind"]) {
    case "too_many_texts":
      return {
        subject: `Too many texts: ${count} in the last hour`,
        lines: [
          `Dovo sent ${count} texts in the last hour, to everyone together. Your limit is ${limit}.`,
          `${nothingStopped} It can be a busy hour, or a loop.`,
          ask,
          hourly,
        ],
      };
    case "too_many_texts_one_number":
      return {
        subject: `Too many texts to one phone number: ${count} in the last hour`,
        lines: [
          `Dovo sent ${count} texts to one phone number in the last hour. Your limit is ${limit}.`,
          `${nothingStopped} It can be a busy store, someone texting a lot, or a loop.`,
          "If it goes on, Dovo stops answering that number for the day by itself.",
          ask,
          hourly,
        ],
      };
    case "daily_texts_one_number": {
      const stopped = record["stopped"];
      if (typeof stopped !== "boolean") return undefined;
      const daily =
        "You get at most one email like this a day, even if it is more than one number.";
      if (stopped)
        return {
          subject: "Dovo stopped texting one phone number",
          lines: [
            `One phone number reached a limit of ${limit} texts in 24 hours, so Dovo stopped sending it that kind of text.`,
            "Answers have this limit, and so do updates about an order, a booking or a payment. Reaching one leaves the other going out.",
            "Codes and security alerts are never stopped.",
            "Dovo texts that number again by itself once it is under the limit.",
            "No real customer should come near this limit.",
            ask,
            daily,
          ],
        };
      return {
        subject: `One phone number got ${count} texts in 24 hours`,
        lines: [
          `Dovo sent ${count} texts to one phone number in 24 hours. Your limit is ${limit}.`,
          `${nothingStopped} They are of several kinds, or of a kind Dovo never stops, such as codes and alerts.`,
          ask,
          daily,
        ],
      };
    }
    case "too_many_model_turns":
      return {
        subject: `The AI model is very busy: ${count} messages in the last hour`,
        lines: [
          `The AI model worked on ${count} messages in the last hour. The limit is ${limit}.`,
          `${nothingStopped} If the day's share of the budget runs out, the model turns itself off.`,
          ask,
          hourly,
        ],
      };
    case "model_spend_fast": {
      const dollars = (cents: number) => `US$${(cents / 100).toFixed(2)}`;
      return {
        subject: `The AI model is spending fast: ${dollars(count)} in the last hour`,
        lines: [
          `The AI model spent about ${dollars(count)} in the last hour. The limit is ${dollars(limit)}.`,
          `${nothingStopped} If the day's share of the budget runs out, the model turns itself off and customers get a fixed reply.`,
          ask,
          hourly,
        ],
      };
    }
    default:
      return undefined;
  }
}

/** order-booking-service's money steps in plain words: what it was doing, and what is missing. */
const MONEY_STEPS: Record<string, { doing: string; missing: string }> = {
  refund: {
    doing: "giving a customer their money back",
    missing: "The customer has not got that money.",
  },
  release: {
    doing: "letting go of money held on a customer's card",
    missing: "The customer's bank may still be holding that money.",
  },
  capture: {
    doing: "charging a customer for something finished",
    missing: "The charge was not taken, so the store is not credited for it.",
  },
  compensate: {
    doing: "paying a store for a cancelled order",
    missing: "The store has not been credited.",
  },
  cancel_delivery: {
    doing: "cancelling a courier",
    missing: "A courier may still be on the way.",
  },
};
const ORDER_SERVICE = "order-booking-service";
/** The services that write alert records, as their keys name them. */
const SOURCES: readonly string[] = ["messaging-gateway", ORDER_SERVICE];
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * order-booking-service's alerts (its src/alerts.ts, D-229): money steps stuck for an hour or
 * refused for good, couriers Uber keeps refusing, and orders an hour without one. The only value from the record that goes in
 * as text is the oldest one's id, checked to be one; undefined when anything is not as expected.
 */
function orderEmail(record: Record<string, unknown>, environment: string): AlertText | undefined {
  const count = wholeNumber(record["count"]);
  const { kind, refType, refId } = record;
  if (count === undefined || count === 0) return undefined;
  if (refType !== "order" && refType !== "booking") return undefined;
  if (typeof refId !== "string" || !UUID.test(refId)) return undefined;
  const which = `${count === 1 ? "It is" : "The oldest is"} ${refType} ${refId} (${environment}).`;
  const ask = (question: string) =>
    `What to do: ask Claude now: "Look at ${refType} ${refId} in ${environment}. ${question}"`;
  const hourly = "You get at most one email like this an hour, however many there are.";

  if (kind === "courier_refused") {
    return {
      subject: `Uber keeps refusing a courier for ${count} order${count === 1 ? "" : "s"}`,
      lines: [
        "Uber said no at least 5 times to a courier for an order that is ready at the store.",
        which,
        "Dovo is still trying, less and less often.",
        ask("Why does Uber refuse the courier, and what was the customer told?"),
        hourly,
      ],
    };
  }
  if (kind === "courier_not_booked") {
    return {
      subject: `No courier for over an hour for ${count} order${count === 1 ? "" : "s"}`,
      lines: [
        "An order is ready at the store, and for over an hour no courier could be booked.",
        "Uber may be down, something the courier needs may be missing (such as the customer's first name), or the fee may be above the one agreed.",
        which,
        "Dovo is still trying, every 10 minutes.",
        ask("Why is there still no courier, and what was the customer told?"),
        hourly,
      ],
    };
  }
  const stepKey = String(record["step"]);
  const step = Object.hasOwn(MONEY_STEPS, stepKey) ? MONEY_STEPS[stepKey] : undefined;
  if (step === undefined) return undefined;
  const steps = `${count} money step${count === 1 ? "" : "s"}`;
  const what = `${count === 1 ? "It was" : "The oldest was"} ${step.doing}. ${step.missing}`;
  if (kind === "settlement_stuck") {
    return {
      subject: `${steps} ${count === 1 ? "has" : "have"} been stuck for over an hour`,
      lines: [
        what,
        which,
        "Dovo is still trying by itself. If Stripe or Uber is down, it goes through once they are back.",
        ask("Why is its money step stuck?"),
        hourly,
      ],
    };
  }
  if (kind === "settlement_refused") {
    return {
      subject: `${steps} ${count === 1 ? "was" : "were"} refused and will not be tried again: act now`,
      lines: [
        what,
        which,
        "It was refused for a reason that trying again cannot change, so a person has to sort it out.",
        ask("Its money step was refused. What happened, and what should be done by hand?"),
        "Each refused step is told once.",
      ],
    };
  }
  return undefined;
}

/** How long a dead-letter queue keeps a message nobody reads: Cloudflare's default (infra queues.tf). */
const DEAD_LETTER_MS = 4 * 86_400_000;

/**
 * The email for one record, from fixed words: a value that is not one we expect (a reason not on
 * the list, a setting name not of the form `profile.webhook_url`) gives "could not be read", so a
 * record can never put its own text, a number or a header into an email. "Put back" only for
 * messaging-gateway's verified re-apply. A failure says to act now, unless its settings only could
 * not be read (`unread`), or a check since then (`cleanCheck`) found all settings right; no other
 * alert is ever cleared. `source` is who wrote it, from its key (`alert:<service>:<id>`).
 */
function alertEmail(
  source: string,
  record: Record<string, unknown> | undefined,
  written: number,
  environment: string,
  cleanCheck: number | undefined,
): AlertText {
  // The name only when it is one we know: a key's or record's own text never goes into an email.
  if (!SOURCES.includes(source)) {
    return {
      subject: "An alert could not be read",
      lines: [
        "It was written by a service this monitor does not know.",
        `Ask Claude which service writes alerts in ${environment} that ops-monitor cannot name.`,
      ],
    };
  }
  const worker = `heydovo-${source}-${environment}`;
  const profile = `heydovo-${environment}`;
  const unreadable = {
    subject: "An alert could not be read",
    lines: [
      `An alert record from ${source} could not be read.`,
      `See the Worker's logs (Workers & Pages > ${worker} > Logs).`,
    ],
  };
  if (record === undefined) return unreadable;
  if (source === ORDER_SERVICE) return orderEmail(record, environment) ?? unreadable;
  const at = Number.isNaN(written) ? "an unknown time" : new Date(written).toISOString();
  const settings = record["settings"];
  const names =
    Array.isArray(settings) &&
    settings.length > 0 &&
    settings.length <= 20 &&
    settings.every((s) => typeof s === "string" && /^[a-z_]{1,30}(\.[a-z_]{1,40})?$/.test(s))
      ? (settings as string[])
      : undefined;
  const reasonKey = String(record["reason"]);
  const reason = Object.hasOwn(KILL_SWITCH_REASONS, reasonKey)
    ? KILL_SWITCH_REASONS[reasonKey]
    : undefined;
  // Telnyx's audit log does not record API changes (D-121): ask who holds the key or a portal login.
  const audit =
    "Find who changed it: Telnyx's audit log may not show API changes (D-121), so check who holds the API key and a portal login.";
  switch (record["kind"]) {
    case "kill_switch_on":
      if (reason === undefined) return unreadable;
      return {
        subject: `Kill switch ON (${reason})`,
        lines: [
          `messaging-gateway turned the model kill switch on at ${at}: ${reason}.`,
          KILL_SWITCH_WHY[reasonKey] ?? "",
          "Texts get the fixed reply and no model call until it is cleared. Until the admin portal,",
          "clearing it is a database change by Claude with your OK (D-118 item 1).",
          audit,
        ],
      };
    case "drift_reapplied":
      if (names === undefined) return unreadable;
      return {
        subject: "Telnyx settings drifted and were put back",
        lines: [
          `messaging-gateway found these ${profile} settings changed in Telnyx at ${at}, put back the repository's values and read them back:`,
          ...names.map((name) => `- ${name}`),
          audit,
        ],
      };
    case "reapply_failed": {
      if (names === undefined) return unreadable;
      const unread = record["unread"] === true;
      const found = [
        unread
          ? `messaging-gateway could not read these ${profile} settings from Telnyx at ${at}:`
          : `messaging-gateway could not read, put back or confirm these ${profile} settings at ${at}:`,
        ...names.map((name) => `- ${name}`),
      ];
      // The settings being right does not turn on a kill switch that could not be stored.
      if (cleanCheck !== undefined && cleanCheck > written && !names.includes("kill_switch"))
        return {
          subject: "Cleared: all Telnyx settings found right",
          lines: [
            `Cleared: the check at ${new Date(cleanCheck).toISOString()} found all settings right.`,
            // Not only unread: someone may have changed a setting, and no other email says so.
            ...(unread
              ? ["Nothing to do now."]
              : [`Before that they may have been wrong. ${audit}`]),
            "The alert was:",
            ...found,
          ],
        };
      if (unread)
        return {
          subject: "Telnyx settings could not be read",
          lines: [
            ...found,
            "Nothing was found wrong with them: Telnyx did not answer, or refused the request.",
            "While this lasts the settings are not being checked.",
            "It tries again every 5 minutes. If this lasts, look at Telnyx's status page and the Worker's logs",
            `(Workers & Pages > ${worker} > Logs, telnyx_settings_call_failed).`,
          ],
        };
      return {
        subject: "Telnyx settings could not be put back: act now",
        lines: [
          ...found,
          "They may still be wrong. Act now: check them in the Telnyx portal and the Worker's logs",
          `(Workers & Pages > ${worker} > Logs, telnyx_drift).`,
        ],
      };
    }
    case "not_converging":
      if (names === undefined) return unreadable;
      return {
        subject: "Telnyx settings keep changing: stopped putting them back today: act now",
        lines: [
          `These ${profile} settings were written back 3 times today (tries, not all confirmed) and found changed again (${at}); messaging-gateway`,
          "stops writing them until tomorrow (UTC) so it does not fight whoever is changing them:",
          ...names.map((name) => `- ${name}`),
          `Act now: find who is changing them. ${audit}`,
        ],
      };
    case "erasure_gave_up": {
      const { eventId } = record;
      const id = typeof eventId === "string" && UUID.test(eventId) ? eventId : undefined;
      const kept = Number.isNaN(written)
        ? "for 4 days"
        : `until ${new Date(written + DEAD_LETTER_MS).toISOString()}`;
      return {
        subject: "A closed account's messages could not be erased",
        lines: [
          `Dovo was told that someone closed their account (${environment}), but could not erase their text messages in 5 tries.`,
          "Any texts it holds from them are still kept, and nothing tries again by itself.",
          ...(id === undefined ? [] : [`The event's id: ${id}`]),
          `What to do: ask Claude today: "Why was a closed account not erased in ${environment}?" The event is kept ${kept}.`,
          "One email like this comes for each closing that could not be handled.",
        ],
      };
    }
    default:
      return runawayEmail(record, environment) ?? unreadable;
  }
}

/**
 * Emails each new alert record once (the 5-minute run): skipped when its sent marker exists, else
 * emailed, then marked sent and removed. A failed email keeps the record for the next run. If the
 * marker cannot be written the record is still removed, so it is not sent again; when both the
 * marker and the removal fail, `mailOnce` still knows that it went out.
 */
export async function sendAlerts(deps: {
  store: AlertStore;
  mailer: Mailer;
  now: Date;
  environment: string;
}): Promise<{ sent: number; unsent: number }> {
  let sent = 0;
  let unsent = 0;
  const keys = (await deps.store.list(ALERT_PREFIX)).slice(0, ALERTS_PER_RUN);
  if (keys.length === 0) return { sent, unsent };
  const cleanCheck = await lastCleanCheck(deps.store, deps.now);
  for (const key of keys) {
    const marker = SENT_PREFIX + key.slice(ALERT_PREFIX.length);
    try {
      if ((await deps.store.get(marker)) === null) {
        const record = parseRecord(await deps.store.get(key));
        const written = typeof record?.["at"] === "string" ? Date.parse(record["at"]) : NaN;
        const source = key.split(":")[1] ?? "";
        const email = alertEmail(source, record, written, deps.environment, cleanCheck);
        const { subject, lines } = withAge(email, written, deps.now);
        if (await mailOnce(deps, key, subject, lines)) sent += 1;
        await deps.store
          .put(marker, deps.now.toISOString(), SENT_TTL_SECONDS)
          .catch(() => undefined);
      }
      await deps.store.delete(key);
    } catch {
      unsent += 1;
    }
  }
  return { sent, unsent };
}
