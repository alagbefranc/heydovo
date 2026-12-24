import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";

import worker, { CRON, type MonitorEnv } from "../../src/index";
import { PARTS } from "../../src/outbox";

const { skip } = inject("integration");
const bindings = env as unknown as { OPS_KV: KVNamespace; HYPERDRIVE: Hyperdrive };

/** One statement as the superuser, to write what a service would, and to look. */
async function sql(text: string): Promise<Record<string, unknown>[]> {
  const { INSPECT_DB } = env as unknown as { INSPECT_DB: Hyperdrive };
  const client = new Client({ connectionString: INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query<Record<string, unknown>>(text)).rows;
  } finally {
    await client.end();
  }
}

/** `count` rows in a service's outbox, all written at `at`. */
const write = (schema: string, count: number, at: string) =>
  sql(`insert into ${schema}.outbox (id, type, envelope, created_at)
       select gen_random_uuid(), 'heydovo.test', '{"data": {"pickupCode": "4821"}}', '${at}'
       from generate_series(1, ${count})`);

const emails: string[] = [];
const logs: Record<string, unknown>[] = [];
/** The monitor's connections still open when an email goes out. */
const open: unknown[] = [];

/** The real scheduled handler, its real KV and database; only the inbox is ours. */
async function run(cron: string, time: string): Promise<void> {
  const spy = vi
    .spyOn(console, "log")
    .mockImplementation((line: string) => void logs.push(JSON.parse(line) as never));
  const using: MonitorEnv = {
    SERVICE_NAME: "ops-monitor",
    ENVIRONMENT: "staging",
    HEALTH_URLS: "[]",
    ALERT_FROM: "monitor@heydovo.com",
    ALERT_TO: "someone@example.com",
    OPS_KV: bindings.OPS_KV,
    HYPERDRIVE: bindings.HYPERDRIVE,
    EMAIL: {
      send: async (message: { "EmailMessage::raw": BodyInit }) => {
        emails.push(await new Response(message["EmailMessage::raw"]).text());
        open.push(
          ...(await sql("select pid from pg_stat_activity where usename = 'svc_monitor_app'")),
        );
      },
    } as unknown as SendEmail,
  };
  await worker.scheduled(
    { cron, scheduledTime: Date.parse(time), noRetry: () => undefined },
    using,
  );
  spy.mockRestore();
}
const look = (time: string) => run(CRON.uptime, time);
const subjects = () => emails.map((raw) => /^Subject: (.*)$/m.exec(raw)?.[1]?.trim());

describe.skipIf(skip !== undefined)(`the outboxes, through Postgres ${skip ?? ""}`, () => {
  beforeEach(async () => {
    emails.length = logs.length = open.length = 0;
    for (const { name } of (await bindings.OPS_KV.list()).keys) await bindings.OPS_KV.delete(name);
    for (const { table } of await sql(
      "select schemaname || '.outbox' as table from pg_tables where tablename = 'outbox'",
    ))
      await sql(`delete from ${String(table)}`);
  });

  it("the first look on staging: user-service's 19 old events are known, so no email, and the weekly says it", async () => {
    await write("users", 19, "2026-12-05T08:00:00Z");
    await look("2026-12-24T10:00:12Z");
    expect(emails).toEqual([]);
    expect(logs.at(-1)).toMatchObject({
      level: "info",
      message: "outboxes checked",
      waiting: ["user-service: 19"],
      stuck: [],
      told: false,
    });
    await run(CRON.weekly, "2026-12-24T10:23:00Z");
    expect(emails[0]).toContain(
      "- known: 19 internal messages of customer accounts (user-service) wait since 2026-12-05;",
    );
  });

  it("stuck, then sent: one email each, with nothing of what an event says", async () => {
    await write("messaging", 2, "2026-12-24T09:00:00Z");
    await write("messaging", 1, "2026-12-24T09:50:00Z");
    await write("orders", 1, "2026-12-24T09:50:00Z");
    for (const minute of ["00", "05", "10", "15", "20", "25", "30"])
      await look(`2026-12-24T10:${minute}:12Z`);
    // The order's event is half an hour old at 10:20, and looked at again at 10:30.
    expect(subjects()).toEqual([
      "[Hey Dovo staging] Stuck inside Dovo: texts",
      "[Hey Dovo staging] Stuck inside Dovo: orders and bookings, texts",
    ]);
    expect(emails[0]).toContain("- texts (messaging-gateway): 3 waiting, the oldest for 1 hour.");
    await sql("delete from messaging.outbox");
    await sql("delete from orders.outbox");
    for (const time of ["10:45", "11:00", "11:15", "11:30", "11:45", "12:00"])
      await look(`2026-12-24T${time}:12Z`);
    expect(subjects().slice(2)).toEqual([
      "[Hey Dovo staging] No longer stuck inside Dovo: orders and bookings, texts",
    ]);
    expect(emails.join()).not.toMatch(/4821|heydovo\.test|pickup/);
    // Closed before any email went out: nothing holds one of the database's few connections.
    expect(open).toEqual([]);
  });

  it("a row written by the service itself is as old as its writing, whatever became of it since", async () => {
    await write("wallet", 1, "2026-12-24T09:00:00Z");
    await sql(`update wallet.outbox set attempts = 9, last_error = 'NO_ROUTE',
      available_at = '2026-12-24T10:05:00Z'`);
    await look("2026-12-24T10:00:12Z");
    expect(emails[0]).toContain(
      "- payments (wallet-payments-service): 1 waiting, the oldest for 1 hour.",
    );
  });

  it("without the function (its migration not applied yet), or not allowed to call it: a line in the log, no email for one look", async () => {
    await write("orders", 1, "2026-12-24T09:00:00Z");
    const broken = [
      ["alter schema monitor rename to away", "3F000", "alter schema away rename to monitor"],
      [
        "alter function monitor.outbox_waiting() rename to away",
        "42883",
        "alter function monitor.away() rename to outbox_waiting",
      ],
      [
        "revoke execute on function monitor.outbox_waiting() from svc_monitor_app",
        "42501",
        "grant execute on function monitor.outbox_waiting() to svc_monitor_app",
      ],
    ] as const;
    for (const [breaks, code, repairs] of broken) {
      await sql(breaks);
      await look("2026-12-24T10:00:12Z");
      await sql(repairs);
      expect(logs.at(-1)).toMatchObject({ level: "warn", message: "outboxes not read", code });
    }
    expect(emails).toEqual([]);
    expect(logs.filter(({ message }) => message === "uptime checked")).toHaveLength(3);
    // And tells as soon as it can ask.
    await look("2026-12-24T10:15:12Z");
    expect(emails).toHaveLength(1);
  });

  it("a table locked for longer than the look waits (5 seconds) fails the look, not the run", async () => {
    const { INSPECT_DB } = env as unknown as { INSPECT_DB: Hyperdrive };
    const holder = new Client({ connectionString: INSPECT_DB.connectionString });
    holder.on("error", () => undefined);
    await holder.connect();
    await holder.query("begin; lock table orders.outbox in access exclusive mode");
    const started = Date.now();
    await look("2026-12-24T10:00:12Z");
    const took = Date.now() - started;
    await holder.query("rollback");
    await holder.end();
    expect(logs.at(-1)).toMatchObject({ level: "warn", message: "outboxes not read" });
    expect(took).toBeGreaterThan(4_000);
    expect(took).toBeLessThan(15_000);
    expect(emails).toEqual([]);
  });

  it("the daily check reads the same database over the same connection code: clean", async () => {
    await run(CRON.database, "2026-12-24T03:17:00Z");
    expect(JSON.parse((await bindings.OPS_KV.get("db:last")) ?? "{}")).toEqual({
      ok: true,
      problems: [],
      checkedAt: "2026-12-24T03:17:00.000Z",
    });
  });

  it("knows every service the database names", async () => {
    for (const { table } of await sql(
      "select schemaname || '.outbox' as table from pg_tables where tablename = 'outbox'",
    ))
      await write(String(table).split(".")[0] ?? "", 1, "2026-12-01T00:00:00Z");
    await look("2026-12-24T10:00:12Z");
    const last = JSON.parse((await bindings.OPS_KV.get("outbox:last")) ?? "{}") as {
      waiting: { service: string }[];
    };
    expect(last.waiting.map(({ service }) => service).sort()).toEqual(Object.keys(PARTS).sort());
    expect(subjects()).toEqual(["[Hey Dovo staging] Stuck inside Dovo: 10 parts"]);
  });
});
