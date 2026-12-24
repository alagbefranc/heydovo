import { EmailMessage } from "cloudflare:email";
import { Client } from "pg";
import { z } from "zod";

import {
  type AlertStore,
  type Catalog,
  type Mailer,
  runBackupCheck,
  runDbCheck,
  runUptime,
  sendAlerts,
  sendWeekly,
} from "./checks";
import { BaseEnv, checkEnv } from "./env";
import { createLogger, type Logger } from "./logger";
import { buildRaw } from "./mail";
import { lookFailed, outboxReport, type OutboxRow, watchOutboxes } from "./outbox";

/**
 * ops-monitor (D-061, infra/CLAUDE.md "Monitoring"): uptime of every `/health`, the daily database
 * check through its own read-only login, the weekly all-clear, and on the 5-minute run
 * messaging-gateway's alert records (D-118 item 2) and, once a quarter of an hour, the events that
 * wait in the services' outboxes (D-240). It has no RPC entrypoint and
 * answers only its own `/health`. Alerts go by Email Routing's send_email binding to the owner's
 * verified inbox, which is the Worker secret ALERT_TO and never written in the repository.
 */

export const CRON = {
  uptime: "*/5 * * * *",
  database: "17 3 * * *",
  // Cloudflare counts weekdays from 1 = Sunday: the name avoids the off-by-one.
  weekly: "23 13 * * MON",
} as const;

/** Which job a run is, by its minute and hour only, which differ for each: a run still dispatches
 * if Cloudflare hands the schedule back with its weekday written another way (`2` for `MON`). */
export function jobOf(cron: string): keyof typeof CRON | null {
  const head = (expression: string): string => expression.trim().split(/\s+/).slice(0, 2).join(" ");
  const match = (Object.keys(CRON) as (keyof typeof CRON)[]).find(
    (job) => head(CRON[job]) === head(cron),
  );
  return match ?? null;
}

const HealthUrls = z
  .string()
  .transform((raw, ctx) => {
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      ctx.addIssue({ code: "custom", message: "not JSON" });
      return z.NEVER;
    }
  })
  .pipe(
    z
      .array(
        z
          .url({ protocol: /^https$/ })
          .refine((url) => /^https:\/\/[a-z0-9-]+\.heydovo\.com\/health$/.test(url)),
      )
      .max(50),
  );

export const Config = BaseEnv.extend({
  HEALTH_URLS: HealthUrls,
  ALERT_FROM: z.email().refine((address) => address.endsWith("@heydovo.com")),
  ALERT_TO: z.email(),
});

export interface MonitorEnv {
  OPS_KV: KVNamespace;
  HYPERDRIVE: Hyperdrive;
  EMAIL: SendEmail;
  [name: string]: unknown;
}

const errorName = (error: unknown): string => (error instanceof Error ? error.name : "unknown");
/** Postgres's five-character code, when the error has one: never its message. */
const sqlState = (error: unknown): string | undefined => {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
};

/** What `monitor.outbox_waiting()` answers (migration 0055): a row for each service. */
const OutboxRows = z
  .array(
    z.object({
      service: z.string().regex(/^[a-z][a-z-]{1,40}$/),
      waiting: z.number().int().nonnegative(),
      oldest: z.date().nullable(),
    }),
  )
  .min(1);

/** A failed read is logged here, by its error's name, since the checks go on without that record. */
function storeOf(kv: KVNamespace, log: Logger): AlertStore {
  return {
    async get(key) {
      try {
        return await kv.get(key);
      } catch (error) {
        log.error("store read failed", { record: key, error: errorName(error) });
        throw error;
      }
    },
    put: (key, value, ttlSeconds) =>
      kv.put(key, value, ttlSeconds === undefined ? undefined : { expirationTtl: ttlSeconds }),
    list: async (prefix) => (await kv.list({ prefix })).keys.map((key) => key.name),
    delete: (key) => kv.delete(key),
  };
}

function mailerOf(env: MonitorEnv, from: string, to: string, now: Date): Mailer {
  return {
    async send(subject, lines) {
      const messageId = `${crypto.randomUUID()}@heydovo.com`;
      const raw = buildRaw({ from, to, subject, lines, now, messageId });
      await env.EMAIL.send(new EmailMessage(from, to, raw));
    },
  };
}

/** The database reads, over Hyperdrive as svc_monitor_app; one connection per check, bounded so a
 * hung one is a failed check rather than running on. */
function databaseOf(
  hyperdrive: Hyperdrive,
  limits: { connectMs: number; queryMs: number },
): Catalog & { outboxes(): Promise<OutboxRow[]>; close(): Promise<void> } {
  let client: Client | null = null;
  // Built on the first read, so a client that cannot be built is a failed check like any other and
  // the backup check after it still runs.
  const connect = async (): Promise<Client> => {
    client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: limits.connectMs,
      // Client-side, so it holds whatever Hyperdrive passes on to Postgres.
      query_timeout: limits.queryMs,
    });
    // pg reports the socket's closing after `end()` as an `error` event, which without a listener is
    // an unhandled rejection in the Worker (found by test/integration). A failure while connecting
    // or during a query rejects that call as well, so nothing is lost here.
    client.on("error", () => undefined);
    await client.connect();
    return client;
  };
  let connected: Promise<Client> | null = null;
  const ready = (): Promise<Client> => (connected ??= connect());
  return {
    async extensions() {
      const db = await ready();
      const { rows } = await db.query<{ extname: string }>(
        "select extname from pg_extension order by extname",
      );
      return rows.map((row) => row.extname);
    },
    async publicObjects() {
      const db = await ready();
      const { rows } = await db.query<{ name: string }>(
        `select relname::text as name from pg_class where relnamespace = 'public'::regnamespace
         union all
         select proname::text from pg_proc where pronamespace = 'public'::regnamespace
         order by 1`,
      );
      return rows.map((row) => row.name);
    },
    async outboxes() {
      const db = await ready();
      const { rows } = await db.query(
        "select service, waiting, oldest from monitor.outbox_waiting()",
      );
      return OutboxRows.parse(rows);
    },
    async close() {
      await client?.end().catch(() => undefined);
    },
  };
}

/** Once a quarter of an hour, on the first 5-minute run in it: soon enough for something that waits
 * half an hour, and the database is asked, and a connection kept warm, no more than that (D-227). */
const isOutboxRun = (now: Date): boolean => now.getUTCMinutes() % 15 < 5;

/** What waits in the outboxes (D-240). A look that gets no answer is a line in the log, and an email
 * once none has worked for an hour. The connection is closed before any email. */
async function outboxRun(
  hyperdrive: Hyperdrive,
  deps: { store: AlertStore; mailer: Mailer; now: Date; environment: string },
  log: Logger,
): Promise<void> {
  const database = databaseOf(hyperdrive, { connectMs: 5_000, queryMs: 5_000 });
  let rows: OutboxRow[] | undefined;
  try {
    rows = await database.outboxes();
  } catch (error) {
    log.warn("outboxes not read", { error: errorName(error), code: sqlState(error) });
  } finally {
    await database.close();
  }
  try {
    if (rows === undefined) {
      await lookFailed(deps);
      return;
    }
    const result = await watchOutboxes(rows, deps);
    const waiting = rows.flatMap((row) =>
      row.waiting > 0 ? [`${row.service}: ${row.waiting}`] : [],
    );
    log.info("outboxes checked", { waiting, ...result });
  } catch (error) {
    // Something that nobody could be told about, or an email that could not be noted.
    log.error("outbox watch failed", { error: errorName(error) });
  }
}

export default {
  fetch(request): Response {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" && request.method === "GET") {
      return Response.json({ status: "ok", service: "ops-monitor" });
    }
    return Response.json({ error: { code: "NOT_FOUND" } }, { status: 404 });
  },

  async scheduled(controller, env): Promise<void> {
    const log = createLogger({ service: "ops-monitor", correlationId: crypto.randomUUID() });
    const config = checkEnv(Config, env);
    const now = new Date(controller.scheduledTime);
    const store = storeOf(env.OPS_KV, log);
    const mailer = mailerOf(env, config.ALERT_FROM, config.ALERT_TO, now);

    const job = jobOf(controller.cron);
    if (job === "uptime") {
      // Independent parts: an uptime failure never skips the alert emails.
      try {
        const { down, unsent } = await runUptime(config.HEALTH_URLS, {
          fetcher: fetch,
          store,
          mailer,
          now,
        });
        // An unsent change is an error: a site may be down and nobody told.
        log[unsent > 0 ? "error" : "info"]("uptime checked", {
          checked: config.HEALTH_URLS.length,
          down: down.length,
          unsent,
        });
      } catch (error) {
        log.error("uptime check failed", { error: errorName(error) });
      }
      // messaging-gateway's alert records (D-118 item 2), on the same 5-minute run.
      try {
        const alerts = await sendAlerts({ store, mailer, now, environment: config.ENVIRONMENT });
        log[alerts.unsent > 0 ? "error" : "info"]("alerts sent", alerts);
      } catch (error) {
        log.error("alerts failed", { error: errorName(error) });
      }
      // Last, so a database that is slow to answer holds up nothing else.
      if (isOutboxRun(now)) {
        const deps = { store, mailer, now, environment: config.ENVIRONMENT };
        await outboxRun(env.HYPERDRIVE, deps, log);
      }
    } else if (job === "database") {
      // Two independent checks: one failing (an email or KV error) never skips the other.
      const database = databaseOf(env.HYPERDRIVE, { connectMs: 10_000, queryMs: 15_000 });
      try {
        const result = await runDbCheck(database, { store, mailer, now });
        log.info("database checked", { ok: result.ok, problems: result.problems.length });
      } catch (error) {
        log.error("database check failed", { error: errorName(error) });
      } finally {
        await database.close();
      }
      try {
        const backups = await runBackupCheck({ store, mailer, now });
        log.info("backups checked", { problems: backups.length });
      } catch (error) {
        log.error("backup check failed", { error: errorName(error) });
      }
    } else if (job === "weekly") {
      const outboxes = await outboxReport({ store, now });
      await sendWeekly(config.HEALTH_URLS, { store, mailer, now, outboxes });
      log.info("weekly report sent");
    } else {
      log.warn("unknown schedule", { cron: controller.cron });
    }
  },
} satisfies ExportedHandler<MonitorEnv>;
