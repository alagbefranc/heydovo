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
 * Emails name hostnames, states, extension names and `public` object names: never a secret or
 * personal data. The state is written only after its email went out, so a failed send is retried.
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
async function tryRead(store: Store, key: string): Promise<string | null | undefined> {
  try {
    return await store.get(key);
  } catch {
    return undefined;
  }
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
      if (state === "down") {
        await deps.mailer.send(`DOWN: ${new URL(url).hostname}`, [
          `${url} did not answer "ok" at ${deps.now.toISOString()}.`,
          "You will get one more email when it is back.",
        ]);
      } else if (before?.state === "down") {
        await deps.mailer.send(`Back up: ${new URL(url).hostname}`, [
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

/** The weekly all-clear: what is down, and when the database was last checked. A record that cannot
 * be read asks for a look; the report still goes out, since silence means the monitor stopped. */
export async function sendWeekly(
  urls: readonly string[],
  deps: { store: Store; mailer: Mailer; now: Date },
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
  const clean = uptimeClean && dbClean && backups.length === 0;
  await deps.mailer.send(clean ? "Weekly: all clear" : "Weekly: needs a look", lines);
}

/** messaging-gateway's records (its src/alerts.ts): `alert:<source>:<id>` in this Worker's KV. */
export const ALERT_PREFIX = "alert:";
const SENT_PREFIX = "alert-sent:";
/** Sent markers outlive any record still listed by KV's eventually consistent list. */
const SENT_TTL_SECONDS = 30 * 86_400;
/** At most this many emails a run; the rest wait for the next. */
const ALERTS_PER_RUN = 20;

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

/**
 * The email for one record, from fixed words: a value that is not one we expect (a reason not on
 * the list, a setting name not of the form `profile.webhook_url`) gives "could not be read", so a
 * record can never put its own text, a number or a header into an email. "Put back" only for
 * messaging-gateway's verified re-apply; anything else says to act now.
 */
function alertEmail(raw: string | null, environment: string): { subject: string; lines: string[] } {
  const worker = `heydovo-messaging-gateway-${environment}`;
  const profile = `heydovo-${environment}`;
  const unreadable = {
    subject: "An alert could not be read",
    lines: [
      "An alert record from messaging-gateway could not be read.",
      `See the Worker's logs (Workers & Pages > ${worker} > Logs).`,
    ],
  };
  let record: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(raw ?? "");
    if (parsed === null || typeof parsed !== "object") return unreadable;
    record = parsed as Record<string, unknown>;
  } catch {
    return unreadable;
  }
  const at =
    typeof record["at"] === "string" && !Number.isNaN(Date.parse(record["at"]))
      ? new Date(record["at"]).toISOString()
      : "an unknown time";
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
    case "reapply_failed":
      if (names === undefined) return unreadable;
      return {
        subject: "Telnyx settings could not be put back: act now",
        lines: [
          `messaging-gateway could not read, put back or confirm these ${profile} settings at ${at}:`,
          ...names.map((name) => `- ${name}`),
          "They may still be wrong. Act now: check them in the Telnyx portal and the Worker's logs",
          `(Workers & Pages > ${worker} > Logs, telnyx_drift).`,
        ],
      };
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
    default:
      return unreadable;
  }
}

/**
 * Emails each new alert record once (the 5-minute run): skipped when its sent marker exists, else
 * emailed, then marked sent and removed. A failed email keeps the record for the next run. If the
 * marker cannot be written the record is still removed, so it is not sent again; only when both the
 * marker and the removal fail can the next run send it once more.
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
  for (const key of keys) {
    const marker = SENT_PREFIX + key.slice(ALERT_PREFIX.length);
    try {
      if ((await deps.store.get(marker)) === null) {
        const { subject, lines } = alertEmail(await deps.store.get(key), deps.environment);
        await deps.mailer.send(subject, lines);
        sent += 1;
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
