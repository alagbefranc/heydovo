import { adminServiceMethods, EVENTS, WEB_ENTRYPOINT } from "@heydovo/contracts";
import { env, exports } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CONSUMED, onItsQueue } from "../src/events";
import worker, { AdminPortalApi } from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { GENERIC_MESSAGE } from "../src/refuse";
import wranglerText from "../wrangler.jsonc?raw";

/**
 * One entrypoint, for the admin portal through api-gateway, exposing exactly the contract's
 * methods; the Worker's real configuration (no database in these tests) failing closed.
 */
type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
async function call(method: string, input: unknown, m: unknown = meta()): Promise<unknown> {
  const fn = (exports as unknown as Record<string, Stub | undefined>)["AdminPortalApi"]?.[method];
  if (fn === undefined) throw new Error("no AdminPortalApi");
  return await fn(input, m);
}
const meta = () => ({ correlationId: uuidv7() });
const actor = { kind: "staff", id: crypto.randomUUID(), role: "support", via: "admin_portal" };

const logs = () => {
  const lines: string[] = [];
  vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(String(line));
  });
  return lines;
};
afterEach(() => vi.restoreAllMocks());

describe("entrypoints", () => {
  it("AdminPortalApi has exactly the contract's methods, all of them the portal's", () => {
    expect(WEB_ENTRYPOINT["admin-portal"]).toBe("AdminPortalApi");
    const own = Object.getOwnPropertyNames(AdminPortalApi.prototype).filter(
      (name) => name !== "constructor",
    );
    expect(own.sort()).toEqual(Object.keys(adminServiceMethods).sort());
    for (const def of Object.values(adminServiceMethods)) {
      expect(def.web?.entrypoint).toBe("AdminPortalApi");
      expect(def.callers).toEqual([]);
    }
  });

  it("nothing internal is reachable over RPC", async () => {
    for (const method of ["changeSettings", "setFlag", "handleEvent", "runSweep"]) {
      await expect(call(method, {})).rejects.toThrow(/does not implement/);
    }
  });

  it("the default export serves /health, the events and the jobs, and no other route", async () => {
    expect(Object.keys(worker).sort()).toEqual(["fetch", "queue", "scheduled"]);
    const health = await exports.default.fetch("https://admin.test/health");
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: "ok", service: "admin-service" });
    expect((await exports.default.fetch("https://admin.test/other")).status).toBe(404);
    const post = await exports.default.fetch("https://admin.test/health", { method: "POST" });
    expect(post.status).toBe(405);
  });
});

describe("a call", () => {
  const listed = { actor };
  it.each([
    ["no staff actor", {}, meta()],
    ["a vendor", { actor: { ...actor, kind: "vendor" } }, meta()],
    ["a role that does not exist", { actor: { ...actor, role: "admin" } }, meta()],
    ["an unknown field", { ...listed, staffId: actor.id }, meta()],
    ["no correlation id", listed, {}],
  ])("with %s is refused before anything runs", async (_, input, m) => {
    await expect(call("listReviewItems", input, m)).rejects.toMatchObject({
      code: "VALIDATION_FAILED",
    });
  });

  it("fails closed when the database cannot be reached, logging no input", async () => {
    const lines = logs();
    await expect(
      call("resolveReviewItem", {
        actor,
        reviewItemId: uuidv7(),
        resolution: "secret words here",
        idempotencyKey: `unit-${uuidv7()}`,
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join("\n")).not.toContain("secret words");
  });
});

describe("a failure outside a call is logged by its type and code, never the error itself", () => {
  const parsed = (lines: string[]) => lines.map((l) => JSON.parse(l) as Record<string, unknown>);

  it("a request", () => {
    const lines = logs();
    const broken = { ...env, ENVIRONMENT: "nowhere" };
    const response = worker.fetch(new Request("https://admin.test/health"), broken);
    expect(response.status).toBe(503);
    const failed = parsed(lines).find((l) => l["message"] === "request failed");
    expect(failed).toMatchObject({ level: "error", errorType: "AppError", code: "UNAVAILABLE" });
    expect(failed).not.toHaveProperty("error");
  });

  it.each(["*/15 * * * *", "41 5 * * *"])(
    "a job (%s) still fails, with nothing of why",
    async (cron) => {
      const lines = logs();
      const job = { cron, scheduledTime: Date.now(), noRetry: () => undefined };
      // No database here: the driver's own error names the host and the role.
      await expect(worker.scheduled(job, env)).rejects.toMatchObject({
        code: "UNAVAILABLE",
        message: GENERIC_MESSAGE,
      });
      expect(parsed(lines).at(-1)).toMatchObject({ level: "error", message: "job_failed", cron });
      expect(lines.join("\n")).not.toMatch(/127\.0\.0\.1|svc_admin_app|54322/);
    },
  );
});

describe("the events consumed", () => {
  const all: Record<string, { consumers: readonly string[]; producers: readonly string[] }> =
    EVENTS;

  it("are exactly those whose contract lists admin-service", () => {
    const listed = Object.keys(all).filter((type) =>
      all[type]?.consumers.includes("admin-service"),
    );
    expect(Object.keys(CONSUMED).sort()).toEqual(listed.sort());
    expect(listed).toContain("security.block_set");
  });

  it("auth-security's and the wallet's arrive only on their own lanes, the rest only on the inbox", () => {
    const inbox = "heydovo-staging-admin-service";
    const lanes: Record<string, string> = {
      "auth-security-service": `${inbox}-from-auth-security`,
      "wallet-payments-service": `${inbox}-from-wallet`,
    };
    for (const type of Object.keys(CONSUMED)) {
      const own = lanes[all[type]?.producers[0] ?? ""] ?? inbox;
      for (const queue of [inbox, ...Object.values(lanes)]) {
        expect(onItsQueue(queue, { type }), `${type} on ${queue}`).toBe(queue === own);
      }
    }
  });

  it.each(["local", "staging"])(
    "%s: binds its inbox and both lanes, and no other queue",
    (name) => {
      const json = wranglerText.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
      const config = JSON.parse(json) as {
        queues?: unknown;
        env: Record<string, { queues?: unknown }>;
      };
      const block = name === "local" ? config : config.env[name];
      const inbox = `heydovo-${name}-admin-service`;
      expect(block?.queues).toEqual({
        consumers: [inbox, `${inbox}-from-auth-security`, `${inbox}-from-wallet`].map((queue) => ({
          queue,
          max_batch_size: 10,
          max_retries: 4,
          dead_letter_queue: `${inbox}-dlq`,
        })),
      });
    },
  );

  it("retries a message it cannot read or does not know, logging no body", async () => {
    const lines = logs();
    const outcomes: string[] = [];
    const message = (body: unknown) => ({
      id: uuidv7(),
      timestamp: new Date(),
      body,
      attempts: 1,
      ack: () => outcomes.push("ack"),
      retry: () => outcomes.push("retry"),
    });
    await worker.queue(
      {
        queue: "heydovo-staging-admin-service",
        messages: [
          message({ type: "handoff.requested", data: { userId: "words" } }),
          message({ type: "user.closed", data: { userId: "words" } }),
          message(null),
        ],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as never,
      env,
    );
    expect(outcomes).toEqual(["retry", "retry", "retry"]);
    expect(lines.join("\n")).not.toContain("words");
  });
});
