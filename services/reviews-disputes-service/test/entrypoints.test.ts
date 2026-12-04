import { reviewsDisputesMethods, WEB_ENTRYPOINT } from "@heydovo/contracts";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker, {
  AdminReviewsApi,
  AgentReviewsApi,
  evidenceBucket,
  evidenceCopies,
  VendorPortalApi,
} from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { key, meta, USER, vendor } from "./helpers";

/**
 * One entrypoint per caller, each exposing only methods the contract lets that caller use; the
 * Worker's real configuration (no database in tests) failing closed.
 */
const EXPECTED: Record<string, readonly string[]> = {
  AgentReviewsApi: ["addDisputeMessage", "createReview", "openDispute"],
  AdminReviewsApi: ["addDisputeMessage", "hideReview", "resolveDispute"],
  VendorPortalApi: ["addDisputeMessage", "listVendorReviews", "replyToReview"],
};
const CALLERS: Record<string, string> = {
  AgentReviewsApi: "agent-orchestrator",
  AdminReviewsApi: "admin-service",
};
const CLASSES = { AgentReviewsApi, AdminReviewsApi, VendorPortalApi };
const ALL_METHODS = Object.keys(reviewsDisputesMethods);
type Name = keyof typeof reviewsDisputesMethods;

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

describe("entrypoints", () => {
  it("each exposes exactly its own methods, each one its caller may call", () => {
    expect(WEB_ENTRYPOINT["vendor-portal"]).toBe("VendorPortalApi");
    for (const [name, cls] of Object.entries(CLASSES)) {
      const own = Object.getOwnPropertyNames(cls.prototype)
        .filter((k) => k !== "constructor")
        .sort();
      expect(own).toEqual(EXPECTED[name]);
      for (const method of own) {
        const def = reviewsDisputesMethods[method as Name];
        if (name === "VendorPortalApi") expect(def.web?.entrypoint).toBe("VendorPortalApi");
        else expect(def.callers).toContain(CALLERS[name]);
      }
    }
  });

  it("every web-facing method is on VendorPortalApi", () => {
    const web = ALL_METHODS.filter((m) => reviewsDisputesMethods[m as Name].web !== undefined);
    expect(web.sort()).toEqual(EXPECTED["VendorPortalApi"]);
  });

  it("refuses over RPC a method on an entrypoint it does not belong to", async () => {
    for (const entrypoint of Object.keys(EXPECTED)) {
      for (const method of ALL_METHODS) {
        if (EXPECTED[entrypoint]?.includes(method)) continue;
        await expect(call(entrypoint, method, {})).rejects.toThrow(/does not implement/);
      }
    }
  });

  it("each door speaks for its own kind of author only", async () => {
    const as = (type: string) =>
      type === "customer"
        ? { type, userId: USER }
        : type === "vendor"
          ? { type, actor: vendor() }
          : {
              type,
              actor: { kind: "staff", id: uuidv7(), role: "support", via: "admin_portal" },
            };
    const doors: [string, string][] = [
      ["AgentReviewsApi", "customer"],
      ["AdminReviewsApi", "staff"],
      ["VendorPortalApi", "vendor"],
    ];
    for (const [door] of doors) {
      for (const [, type] of doors) {
        if (doors.some(([d, t]) => d === door && t === type)) continue;
        await expect(
          call(door, "addDisputeMessage", {
            disputeId: uuidv7(),
            author: as(type),
            text: "hi",
            idempotencyKey: key(),
          }),
        ).rejects.toMatchObject({ code: "VALIDATION_FAILED" });
      }
    }
  });

  it("the default export serves HTTP and the jobs, with no RPC methods", async () => {
    expect(Object.keys(worker).sort()).toEqual(["fetch", "queue", "scheduled"]);
    const health = await exports.default.fetch("https://reviews.test/health");
    expect(await health.json()).toMatchObject({
      status: "ok",
      service: "reviews-disputes-service",
    });
    expect((await exports.default.fetch("https://reviews.test/other")).status).toBe(404);
  });
});

describe("the real configuration over RPC", () => {
  it("fails closed when the database cannot be reached, logging no input", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    await expect(
      call("AgentReviewsApi", "createReview", {
        userId: USER,
        refType: "order",
        refId: uuidv7(),
        rating: 5,
        text: "secret words here",
        idempotencyKey: key(),
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    expect(lines.join("\n")).not.toContain("secret words");
    vi.restoreAllMocks();
  });
});

describe("the queue handler", () => {
  it("retries a message that breaks its contract, logging no body", async () => {
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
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
        queue: "unit",
        messages: [message({ type: "order.confirmed", data: { secret: "words" } }), message(null)],
        ackAll: () => undefined,
        retryAll: () => undefined,
      } as never,
      env,
    );
    expect(outcomes).toEqual(["retry", "retry"]);
    expect(lines.join("\n")).not.toContain("words");
    vi.restoreAllMocks();
  });
});

describe("binding adapters", () => {
  it("reads only an object's head, and deletes by key", async () => {
    const calls: string[] = [];
    const bucket = {
      head: (k: string) => {
        calls.push(`head:${k}`);
        return Promise.resolve(k === "a" ? (Object.create(null) as R2Object) : null);
      },
      delete: (keys: string[]) => {
        calls.push(`delete:${keys.join(",")}`);
        return Promise.resolve();
      },
    } as unknown as R2Bucket;
    const ev = evidenceBucket(bucket);
    expect(await ev.exists("a")).toBe(true);
    expect(await ev.exists("b")).toBe(false);
    await ev.delete(["a", "b"]);
    expect(calls).toEqual(["head:a", "head:b", "delete:a,b"]);
  });

  it("checks r2-backup's answer", async () => {
    const good = evidenceCopies({ eraseCopies: () => Promise.resolve({ copiesDeleted: 2 }) });
    expect(await good.eraseCopies({ keys: ["a"], idempotencyKey: key() })).toEqual({
      copiesDeleted: 2,
    });
    const bad = evidenceCopies({ eraseCopies: () => Promise.resolve({}) });
    await expect(bad.eraseCopies({ keys: ["a"], idempotencyKey: key() })).rejects.toThrow();
  });
});
