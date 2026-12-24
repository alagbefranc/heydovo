import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import worker, { Config, CRON, jobOf } from "../src/index";
import { checkEnv } from "../src/env";
import { buildRaw } from "../src/mail";

const good = {
  SERVICE_NAME: "ops-monitor",
  ENVIRONMENT: "staging",
  LOG_LEVEL: "info",
  HEALTH_URLS: '["https://template-staging.heydovo.com/health"]',
  ALERT_FROM: "monitor@heydovo.com",
  ALERT_TO: "someone@example.com",
};

describe("config", () => {
  it("accepts the staging shape", () => {
    expect(checkEnv(Config, good).HEALTH_URLS).toEqual([
      "https://template-staging.heydovo.com/health",
    ]);
  });

  it("checks only heydovo.com /health URLs over https, and sends from heydovo.com", () => {
    for (const HEALTH_URLS of [
      '["http://template-staging.heydovo.com/health"]',
      '["https://example.com/health"]',
      '["https://template-staging.heydovo.com/admin"]',
      "not json",
    ]) {
      expect(() => checkEnv(Config, { ...good, HEALTH_URLS })).toThrow(/HEALTH_URLS: invalid/);
    }
    expect(() => checkEnv(Config, { ...good, ALERT_FROM: "x@example.com" })).toThrow(/ALERT_FROM/);
  });

  it("staging checks every public staging /health: the Worker template, the website and messaging-gateway", () => {
    const values = [...wranglerJsonc.matchAll(/"HEALTH_URLS":\s*("(?:[^"\\]|\\.)*")/g)].map(
      (match) => JSON.parse(match[1] ?? '""') as string,
    );
    // The local top level (none) and env.staging.
    expect(values).toHaveLength(2);
    expect(checkEnv(Config, { ...good, HEALTH_URLS: values[0] }).HEALTH_URLS).toEqual([]);
    expect(checkEnv(Config, { ...good, HEALTH_URLS: values[1] }).HEALTH_URLS).toEqual([
      "https://template-staging.heydovo.com/health",
      "https://www-staging.heydovo.com/health",
      "https://messaging-staging.heydovo.com/health",
    ]);
  });

  it("names a missing secret without printing values", () => {
    const { ALERT_TO: _unused, ...rest } = good;
    expect(() => checkEnv(Config, rest)).toThrow(/ALERT_TO: missing/);
  });

  it("the schedules in wrangler.jsonc are the ones the code dispatches", () => {
    for (const cron of Object.values(CRON)) expect(wranglerJsonc).toContain(`"${cron}"`);
  });

  it("names weekdays, since Cloudflare counts them from 1 = Sunday", () => {
    for (const cron of Object.values(CRON)) {
      expect(cron.split(" ")[4]).toMatch(
        /^(\*|(MON|TUE|WED|THU|FRI|SAT|SUN)(,(MON|TUE|WED|THU|FRI|SAT|SUN))*)$/,
      );
    }
    expect(CRON.weekly).toBe("23 13 * * MON");
  });

  it("dispatches by minute and hour, whatever form the weekday comes back in", () => {
    expect(jobOf("*/5 * * * *")).toBe("uptime");
    expect(jobOf("17 3 * * *")).toBe("database");
    expect(jobOf("23 13 * * MON")).toBe("weekly");
    expect(jobOf("23 13 * * 2")).toBe("weekly");
    expect(jobOf("23 13 * * mon")).toBe("weekly");
    expect(jobOf("0 0 * * *")).toBeNull();
    const heads = Object.values(CRON).map((cron) => cron.split(" ").slice(0, 2).join(" "));
    expect(new Set(heads).size).toBe(heads.length);
  });
});

describe("fetch", () => {
  it("answers its own /health and nothing else", () => {
    const health = worker.fetch(new Request("https://x/health"));
    const other = worker.fetch(new Request("https://x/anything"));
    expect(health.status).toBe(200);
    expect(other.status).toBe(404);
  });
});

describe("buildRaw", () => {
  it("cannot be given an extra header through the subject or a line", () => {
    const raw = buildRaw({
      from: "monitor@heydovo.com",
      to: "someone@example.com",
      subject: "DOWN\r\nBcc: attacker@example.com",
      lines: ["one\r\nBcc: attacker@example.com", "été"],
      now: new Date("2026-12-01T10:00:00Z"),
      messageId: "id@heydovo.com",
    });
    const headers = raw.split("\r\n\r\n")[0] ?? "";
    expect(headers).not.toMatch(/^Bcc:/m);
    expect(raw).toContain("Subject: [Hey Dovo staging] DOWN Bcc: attacker@example.com");
    expect(/[^\t\r\n -~]/.test(raw)).toBe(false);
  });
});

describe("scheduled", () => {
  it("the weekly run sends one email through the binding, to ALERT_TO, from heydovo.com", async () => {
    const sent: { from: string; to: string }[] = [];
    const monitorEnv = {
      ...good,
      HEALTH_URLS: "[]",
      OPS_KV: (env as unknown as { OPS_KV: KVNamespace }).OPS_KV,
      HYPERDRIVE: {} as Hyperdrive,
      EMAIL: {
        send: (message: { from: string; to: string }) => {
          sent.push({ from: message.from, to: message.to });
          return Promise.resolve();
        },
      } as unknown as SendEmail,
    };
    await worker.scheduled(
      {
        cron: CRON.weekly,
        scheduledTime: Date.parse("2026-12-07T13:23:00Z"),
        noRetry: () => undefined,
      },
      monitorEnv,
    );
    expect(sent).toEqual([{ from: "monitor@heydovo.com", to: "someone@example.com" }]);
  });

  it("the weekly email says what waits in the outboxes", async () => {
    const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    await kv.put(
      "outbox:last",
      JSON.stringify({
        at: "2026-12-07T13:15:00.000Z",
        waiting: [
          { service: "messaging-gateway", waiting: 2, oldest: "2026-12-06T09:00:00.000Z" },
          { service: "user-service", waiting: 19, oldest: "2026-12-01T09:00:00.000Z" },
        ],
      }),
    );
    const raw: string[] = [];
    await worker.scheduled(
      {
        cron: CRON.weekly,
        scheduledTime: Date.parse("2026-12-07T13:23:00Z"),
        noRetry: () => undefined,
      },
      {
        ...good,
        HEALTH_URLS: "[]",
        OPS_KV: kv,
        HYPERDRIVE: {} as Hyperdrive,
        EMAIL: {
          send: async (message: { "EmailMessage::raw": BodyInit }) => {
            raw.push(await new Response(message["EmailMessage::raw"]).text());
          },
        } as unknown as SendEmail,
      },
    );
    await kv.delete("outbox:last");
    expect(raw).toHaveLength(1);
    expect(raw[0]).toContain(
      "- STUCK: 2 internal messages of texts (messaging-gateway) since 2026-12-06\r\n" +
        "- known: 19 internal messages of customer accounts (user-service) wait since 2026-12-01;",
    );
  });

  it("the 5-minute run emails a messaging-gateway alert record once, and never again", async () => {
    const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    await kv.put(
      "alert:messaging-gateway:0190a1b2-0000-7000-8000-000000000001",
      JSON.stringify({
        source: "messaging-gateway",
        kind: "kill_switch_on",
        reason: "webhook_changed",
        at: "2026-12-07T13:20:00.000Z",
      }),
    );
    const sent: string[] = [];
    const monitorEnv = {
      ...good,
      HEALTH_URLS: "[]",
      OPS_KV: kv,
      HYPERDRIVE: {} as Hyperdrive,
      EMAIL: {
        send: (message: { to: string }) => {
          sent.push(message.to);
          return Promise.resolve();
        },
      } as unknown as SendEmail,
    };
    const run = () =>
      worker.scheduled(
        {
          cron: CRON.uptime,
          scheduledTime: Date.parse("2026-12-07T13:25:00Z"),
          noRetry: () => undefined,
        },
        monitorEnv,
      );
    await run();
    await run();
    // No health URLs, so the one email is the alert's (its wording: test/checks.test.ts).
    expect(sent).toEqual(["someone@example.com"]);
    expect((await kv.list({ prefix: "alert:" })).keys).toEqual([]);
  });

  it("the email as it leaves, from the real KV: late and cleared in its subject and first line", async () => {
    const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    await kv.put(
      "alert:messaging-gateway:0190a1b2-0000-7000-8000-000000000003",
      JSON.stringify({
        source: "messaging-gateway",
        kind: "reapply_failed",
        settings: ["number"],
        at: "2026-12-04T02:41:00.046Z",
      }),
    );
    await kv.put("messaging-gateway:last_clean_check", "2026-12-23T19:45:59.000Z");
    const raw: string[] = [];
    await worker.scheduled(
      {
        cron: CRON.uptime,
        scheduledTime: Date.parse("2026-12-23T19:50:32Z"),
        noRetry: () => undefined,
      },
      {
        ...good,
        HEALTH_URLS: "[]",
        OPS_KV: kv,
        HYPERDRIVE: {} as Hyperdrive,
        EMAIL: {
          // Local workerd keeps an EmailMessage's text under this name, for its own send_email.
          send: async (message: { "EmailMessage::raw": BodyInit }) => {
            raw.push(await new Response(message["EmailMessage::raw"]).text());
          },
        } as unknown as SendEmail,
      },
    );
    await kv.delete("messaging-gateway:last_clean_check");
    expect(raw).toHaveLength(1);
    const [headers, body] = (raw[0] ?? "").split("\r\n\r\n");
    expect(headers).toContain(
      "Subject: [Hey Dovo staging] Late alert, 19 days old: Cleared: all Telnyx settings found right",
    );
    expect(body?.split("\r\n")[0]).toContain("Late alert, 19 days old");
    expect(body).toContain("the check at 2026-12-23T19:45:59.000Z found all settings right");
  });

  it("an uptime failure does not skip the alert emails", async () => {
    const real = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    await real.put(
      "alert:messaging-gateway:0190a1b2-0000-7000-8000-000000000002",
      JSON.stringify({ source: "messaging-gateway", kind: "reapply_failed", settings: ["number"] }),
    );
    const kv = {
      get: real.get.bind(real),
      list: real.list.bind(real),
      delete: real.delete.bind(real),
      put: (key: string, value: string, options?: KVNamespacePutOptions) =>
        key === "uptime:lastRun" ? Promise.reject(new Error("kv")) : real.put(key, value, options),
    } as unknown as KVNamespace;
    const sent: string[] = [];
    await worker.scheduled(
      { cron: CRON.uptime, scheduledTime: Date.now(), noRetry: () => undefined },
      {
        ...good,
        HEALTH_URLS: "[]",
        OPS_KV: kv,
        HYPERDRIVE: {} as Hyperdrive,
        EMAIL: {
          send: (message: { to: string }) => {
            sent.push(message.to);
            return Promise.resolve();
          },
        } as unknown as SendEmail,
      },
    );
    expect(sent).toEqual(["someone@example.com"]);
  });

  it("a stored record that cannot be read leaves an error in the log, with its name and no value", async () => {
    const real = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    await real.put("alert:messaging-gateway:0001", "{}");
    const lines: string[] = [];
    const spies = (["log", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level).mockImplementation((line: unknown) => {
        lines.push(typeof line === "string" ? line : JSON.stringify(line));
      }),
    );
    const failing = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("no network here"));
    try {
      await worker.scheduled(
        { cron: CRON.uptime, scheduledTime: Date.now(), noRetry: () => undefined },
        {
          ...good,
          HEALTH_URLS: JSON.stringify(["https://www-staging.heydovo.com/health"]),
          OPS_KV: {
            get: () => Promise.reject(new TypeError("detail that stays out of the log")),
            put: real.put.bind(real),
            list: real.list.bind(real),
            delete: real.delete.bind(real),
          } as unknown as KVNamespace,
          HYPERDRIVE: {} as Hyperdrive,
          EMAIL: { send: () => Promise.resolve() } as unknown as SendEmail,
        },
      );
    } finally {
      for (const spy of [...spies, failing]) spy.mockRestore();
      await real.delete("alert:messaging-gateway:0001");
    }
    const errors = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((entry) => entry["level"] === "error");
    expect(errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ message: "store read failed", error: "TypeError" }),
        expect.objectContaining({ message: "uptime checked", unsent: 1 }),
        expect.objectContaining({ message: "alerts sent", sent: 0, unsent: 1 }),
      ]),
    );
    expect(lines.join()).not.toContain("detail that stays");
  });

  it("a database binding that cannot be used is reported, and never skips the backup check", async () => {
    const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    const sent: string[] = [];
    await worker.scheduled(
      {
        cron: CRON.database,
        scheduledTime: Date.parse("2026-12-07T03:17:00Z"),
        noRetry: () => undefined,
      },
      {
        ...good,
        OPS_KV: kv,
        HYPERDRIVE: {
          get connectionString(): string {
            throw new Error("binding not available");
          },
        } as unknown as Hyperdrive,
        EMAIL: {
          send: (message: { to: string }) => {
            sent.push(message.to);
            return Promise.resolve();
          },
        } as unknown as SendEmail,
      },
    );
    // One email from the database check (it could not read) and one from the backup check (no pass
    // is on record here).
    expect(sent).toHaveLength(2);
    expect(JSON.parse((await kv.get("db:last")) ?? "{}")).toMatchObject({
      ok: false,
      problems: ["the check could not read the database (connection or query failed)"],
    });
  });

  it("asks what waits in the outboxes once a quarter of an hour, after the uptime checks", async () => {
    const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      asked.push("health");
      return Promise.resolve(Response.json({ status: "ok" }));
    });
    const run = (time: string) =>
      worker.scheduled(
        { cron: CRON.uptime, scheduledTime: Date.parse(time), noRetry: () => undefined },
        {
          ...good,
          OPS_KV: kv,
          HYPERDRIVE: {
            get connectionString(): string {
              asked.push("database");
              throw new Error("binding not available");
            },
          } as unknown as Hyperdrive,
          EMAIL: { send: () => Promise.reject(new Error("no email")) },
        },
      );
    for (const minute of ["00", "05", "10", "15", "20", "25", "30", "35", "40", "45", "50", "55"])
      await run(`2026-12-24T10:${minute}:07Z`);
    const quarter = ["health", "database", "health", "health"];
    expect(asked).toEqual([...quarter, ...quarter, ...quarter, ...quarter]);
  });

  it("a database that cannot say what waits is a line in the log, and an email after an hour of it", async () => {
    const kv = (env as unknown as { OPS_KV: KVNamespace }).OPS_KV;
    // The test before leaves a look that failed.
    await kv.delete("outbox:first-failed");
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    const sent: string[] = [];
    const look = (at: string) =>
      worker.scheduled(
        { cron: CRON.uptime, scheduledTime: Date.parse(at), noRetry: () => undefined },
        {
          ...good,
          HEALTH_URLS: "[]",
          OPS_KV: kv,
          HYPERDRIVE: {
            get connectionString(): string {
              throw Object.assign(new Error("detail that stays out of the log"), { code: "3F000" });
            },
          } as unknown as Hyperdrive,
          EMAIL: {
            send: async (message: { "EmailMessage::raw": BodyInit }) => {
              sent.push(await new Response(message["EmailMessage::raw"]).text());
            },
          } as unknown as SendEmail,
        },
      );
    await look("2026-12-24T11:00:00Z");
    expect(sent).toEqual([]);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      expect.objectContaining({ level: "info", message: "uptime checked" }),
      expect.objectContaining({ level: "info", message: "alerts sent" }),
      expect.objectContaining({
        level: "warn",
        message: "outboxes not read",
        error: "Error",
        code: "3F000",
      }),
    ]);
    expect(await kv.get("outbox:last")).toBeNull();
    await look("2026-12-24T11:45:00Z");
    expect(sent).toEqual([]);
    await look("2026-12-24T12:00:00Z");
    await look("2026-12-24T12:15:00Z");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Cannot check for stuck messages inside Dovo");
    expect([...lines, ...sent].join()).not.toContain("detail that stays");
  });

  it("refuses to run with a missing secret, and sends nothing", async () => {
    const { ALERT_TO: _unused, ...rest } = good;
    await expect(
      worker.scheduled(
        { cron: CRON.weekly, scheduledTime: Date.now(), noRetry: () => undefined },
        {
          ...rest,
          OPS_KV: {} as KVNamespace,
          HYPERDRIVE: {} as Hyperdrive,
          EMAIL: {} as SendEmail,
        },
      ),
    ).rejects.toThrow(/ALERT_TO: missing/);
  });
});
