import { NOTIFICATION_SECURITY_ENTRYPOINT, notificationMethods } from "@heydovo/contracts";
import { exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import allowListJson from "../../../infra/bindings/allow-list.json?raw";
import wranglerJsonc from "../wrangler.jsonc?raw";
import { Config } from "../src/config";
import worker, { AuthSecurityEmailApi, CRON, VendorPortalApi } from "../src/index";
import { checkEnv } from "../src/lib/env";
import { cloudflareMailer, MailRefused } from "../src/mailer";
import { meta } from "./helpers";

/**
 * The Worker as deployed: its one entrypoint, its configuration, the Email Service binding's use,
 * and failing closed without a database.
 */

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
async function call(method: string, input: unknown): Promise<unknown> {
  const fn = stubs["AuthSecurityEmailApi"]?.[method];
  if (fn === undefined) throw new Error("no stub");
  return await fn(input, meta());
}

describe("entrypoints", () => {
  it("AuthSecurityEmailApi is the contract's name and the allow-list's row for auth-security; VendorPortalApi is api-gateway's", () => {
    expect(NOTIFICATION_SECURITY_ENTRYPOINT).toBe("AuthSecurityEmailApi");
    const allow = JSON.parse(allowListJson) as {
      guarded: Record<string, Record<string, string[]>>;
      send_email: string[];
    };
    expect(allow.guarded["notification-service"]).toEqual({
      AuthSecurityEmailApi: ["auth-security-service"],
      VendorPortalApi: ["api-gateway"],
    });
    expect(allow.send_email).toContain("notification-service");
    const methods = Object.getOwnPropertyNames(AuthSecurityEmailApi.prototype)
      .filter((m) => m !== "constructor")
      .sort();
    // Every internal method but Meta Muse's, which is on no entrypoint yet (test/client-link.test.ts).
    const { sendClientLink, ...others } = notificationMethods;
    expect(sendClientLink.callers).toEqual(["mcp-connector-service"]);
    const internal = Object.values(others).filter((d) => d.web === undefined);
    expect(methods).toEqual(internal.map((d) => d.name).sort());
    for (const def of internal) expect(def.callers).toEqual(["auth-security-service"]);
  });

  it("VendorPortalApi carries exactly the vendor portal's methods, and no security email", () => {
    const methods = Object.getOwnPropertyNames(VendorPortalApi.prototype)
      .filter((m) => m !== "constructor")
      .sort();
    const web = Object.values(notificationMethods).filter((d) => d.web !== undefined);
    expect(methods).toEqual(web.map((d) => d.name).sort());
    for (const def of web) expect(def.web?.entrypoint).toBe("VendorPortalApi");
  });

  it("without a database the real Worker fails closed (UNAVAILABLE), logging no code or hash", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await expect(
      call("sendSecurityCode", {
        userId: "0192f5a0-0000-7000-8000-000000000001",
        addressHash: "a".repeat(64),
        addressKeyVersion: 1,
        purpose: "pin_reset",
        code: "135792",
        expiresAt: "2026-12-03T12:10:00.000Z",
        locale: "en",
        idempotencyKey: "email-code:x1",
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    await expect(call("sendSecurityCode", {})).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
    expect(lines.join("\n")).not.toMatch(/135792|aaaaaaaa/);
    vi.restoreAllMocks();
  });

  it("answers GET /health and nothing else", async () => {
    const env = { SERVICE_NAME: "notification-service", ENVIRONMENT: "local", LOG_LEVEL: "error" };
    const ok = worker.fetch(new Request("https://x/health"), env as never);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({
      status: "ok",
      service: "notification-service",
      environment: "local",
    });
    expect(worker.fetch(new Request("https://x/other"), env as never).status).toBe(404);
    expect(
      worker.fetch(new Request("https://x/health", { method: "POST" }), env as never).status,
    ).toBe(405);
  });

  it("the crons in wrangler.jsonc are CRON's", () => {
    for (const cron of Object.values(CRON)) expect(wranglerJsonc).toContain(`"${cron}"`);
  });
});

describe("Config (docs/ENV.md)", () => {
  const BASE = { SERVICE_NAME: "notification-service", ENVIRONMENT: "local", LOG_LEVEL: "info" };

  it("serves with no hash key, and with well-formed ones", () => {
    expect(checkEnv(Config, BASE).EMAIL_HASH_KEY_V1).toBeUndefined();
    const key = "k".repeat(40);
    expect(checkEnv(Config, { ...BASE, EMAIL_HASH_KEY_V2: key }).EMAIL_HASH_KEY_V2).toBe(key);
  });

  it("refuses a malformed key, naming the variable and never its value", () => {
    for (const bad of ["short", `${"k".repeat(40)} space`]) {
      expect(() => checkEnv(Config, { ...BASE, EMAIL_HASH_KEY_V1: bad })).toThrow(
        "Environment is not valid: EMAIL_HASH_KEY_V1: invalid",
      );
    }
  });
});

describe("cloudflareMailer", () => {
  function binding() {
    const sent: unknown[] = [];
    const fake = {
      send(message: unknown) {
        sent.push(message);
        return Promise.resolve({ messageId: "m-1@heydovo.com" });
      },
    };
    return { sent, fake };
  }

  it("sends with the builder form, from Hey Dovo's address, to one recipient", async () => {
    const { sent, fake } = binding();
    await expect(
      cloudflareMailer(fake).send({
        from: "security@heydovo.com",
        to: "ada@example.com",
        subject: "Your Hey Dovo security code",
        text: "body",
      }),
    ).resolves.toEqual({ messageId: "m-1@heydovo.com" });
    expect(sent).toEqual([
      {
        from: { email: "security@heydovo.com", name: "Hey Dovo" },
        to: "ada@example.com",
        subject: "Your Hey Dovo security code",
        text: "body",
      },
    ]);
  });

  it("refuses a second recipient or a header smuggled into the subject, sending nothing", async () => {
    const { sent, fake } = binding();
    const mailer = cloudflareMailer(fake);
    for (const bad of [
      { to: "a@example.com, b@example.com", subject: "s" },
      { to: "a@example.com\r\nBcc: b@example.com", subject: "s" },
      { to: "a@example.com", subject: "s\r\nBcc: b@example.com" },
    ]) {
      await expect(
        mailer.send({ from: "security@heydovo.com", text: "t", ...bad }),
      ).rejects.toThrow();
    }
    expect(sent).toEqual([]);
  });

  it("a definite refusal is MailRefused; a timeout or an internal error is not (Email Service may have taken it)", async () => {
    const failing = (error: Error) => ({ send: () => Promise.reject(error) });
    const email = { from: "security@heydovo.com", to: "a@example.com", subject: "s", text: "t" };
    const refused = Object.assign(new Error("rate"), { code: "E_RATE_LIMIT_EXCEEDED" });
    await expect(cloudflareMailer(failing(refused)).send(email)).rejects.toBeInstanceOf(
      MailRefused,
    );
    await expect(
      cloudflareMailer(failing(new TypeError("bad"))).send(email),
    ).rejects.toBeInstanceOf(MailRefused);
    await expect(
      cloudflareMailer(binding().fake).send({ ...email, subject: "s\r\nBcc: b@example.com" }),
    ).rejects.toBeInstanceOf(MailRefused);
    for (const unclear of [
      Object.assign(new Error("internal"), { code: "E_INTERNAL_SERVER_ERROR" }),
      Object.assign(new Error("delivery"), { code: "E_DELIVERY_FAILED" }),
      new Error("timed out"),
    ]) {
      const error: unknown = await cloudflareMailer(failing(unclear))
        .send(email)
        .catch((e: unknown) => e);
      expect(error).toBe(unclear);
    }
  });
});
