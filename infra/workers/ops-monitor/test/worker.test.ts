import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import worker, { Config, CRON } from "../src/index";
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

  it("names a missing secret without printing values", () => {
    const { ALERT_TO: _unused, ...rest } = good;
    expect(() => checkEnv(Config, rest)).toThrow(/ALERT_TO: missing/);
  });

  it("the schedules in wrangler.jsonc are the ones the code dispatches", () => {
    for (const cron of Object.values(CRON)) expect(wranglerJsonc).toContain(`"${cron}"`);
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
