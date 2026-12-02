import { authSecurityMethods, WEB_ENTRYPOINT } from "@heydovo/contracts";
import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import worker, { AdminPortalApi, SecurePagesApi, VendorPortalApi } from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { claimsFor, meta, newLinkToken, newSigningKey, signEs256 } from "./helpers";

/**
 * The entrypoints api-gateway binds (packages/contracts WEB_ENTRYPOINT, infra/bindings/allow-list.json),
 * each with only its own methods, and the Worker's real configuration failing closed.
 */

const EXPECTED: Record<string, readonly string[]> = {
  SecurePagesApi: ["resolveLink"],
  VendorPortalApi: ["verifyApplicantSession", "verifyVendorSession"],
  AdminPortalApi: ["listBlocks", "verifyStaffSession"],
};
const CLASSES = { SecurePagesApi, VendorPortalApi, AdminPortalApi };
const ALL_METHODS = Object.keys(authSecurityMethods);
const SLICE_METHODS = Object.values(EXPECTED).flat();

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub | undefined>;

/** Awaited inside an async function, so a rejection is handled once (see the template's rpc test). */
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no stub for ${entrypoint}`);
  return await fn(input, meta());
}

describe("entrypoints", () => {
  it("are the three web entrypoints the contracts name", () => {
    expect(Object.keys(EXPECTED).sort()).toEqual(Object.values(WEB_ENTRYPOINT).sort());
  });

  it("each exposes exactly its own methods, and only methods of the contract", () => {
    for (const [name, cls] of Object.entries(CLASSES)) {
      const own = Object.getOwnPropertyNames(cls.prototype)
        .filter((key) => key !== "constructor")
        .sort();
      expect(own).toEqual(EXPECTED[name]);
      for (const method of own) expect(ALL_METHODS).toContain(method);
    }
  });

  it("puts each method where its contract's web route says", () => {
    for (const method of SLICE_METHODS) {
      const route = authSecurityMethods[method as keyof typeof authSecurityMethods].web;
      if (route === undefined) {
        // The session checks are not routes: the gateway calls them to verify a proof.
        const home = method === "verifyStaffSession" ? "AdminPortalApi" : "VendorPortalApi";
        expect(EXPECTED[home]).toContain(method);
      } else {
        expect(EXPECTED[route.entrypoint]).toContain(method);
      }
    }
  });

  it("has no other contract method anywhere on its prototype chain", () => {
    for (const [name, cls] of Object.entries(CLASSES)) {
      for (const method of ALL_METHODS) {
        expect(method in cls.prototype).toBe(EXPECTED[name]?.includes(method) ?? false);
      }
    }
  });

  it("refuses over RPC each slice method on the entrypoints it does not belong to", async () => {
    for (const entrypoint of Object.keys(EXPECTED)) {
      for (const method of SLICE_METHODS) {
        if (EXPECTED[entrypoint]?.includes(method)) continue;
        await expect(call(entrypoint, method, {})).rejects.toThrow(/does not implement/);
      }
    }
  });

  it("the default export serves HTTP only, with no RPC methods", async () => {
    expect(Object.keys(worker)).toEqual(["fetch"]);
    for (const method of SLICE_METHODS) {
      await expect(call("default", method, {})).rejects.toThrow();
    }
  });
});

describe("the real configuration over RPC", () => {
  it("keeps the contract's error code across the RPC boundary", async () => {
    await expect(call("SecurePagesApi", "resolveLink", { token: "short" })).rejects.toMatchObject({
      code: "LINK_INVALID",
      status: 404,
    });
    await expect(
      call("AdminPortalApi", "verifyStaffSession", { jwt: "not-a-jwt" }),
    ).rejects.toMatchObject({ code: "SESSION_INVALID", status: 401 });
  });

  it("fails closed when the database cannot be reached", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await expect(
      call("SecurePagesApi", "resolveLink", { token: newLinkToken() }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
  });

  it("fails closed when the project's keys cannot be fetched", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const key = await newSigningKey();
    const jwt = await signEs256(key, claimsFor(crypto.randomUUID()));
    for (const [entrypoint, method] of [
      ["AdminPortalApi", "verifyStaffSession"],
      ["VendorPortalApi", "verifyVendorSession"],
      ["VendorPortalApi", "verifyApplicantSession"],
    ] as const) {
      await expect(call(entrypoint, method, { jwt })).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
    await expect(
      call("AdminPortalApi", "listBlocks", {
        staffJwt: jwt,
        subject: { type: "user", userId: uuidv7() },
      }),
    ).rejects.toMatchObject({ code: "UNAVAILABLE" });
  });
});

describe("a Worker with a bad environment refuses to serve", () => {
  const badEnvs = [
    { ...env, ENVIRONMENT: "production" },
    { ...env, SUPABASE_URL: undefined },
    { ...env, ENVIRONMENT: "staging" },
    // A secret key where the publishable key goes refuses to serve at all.
    { ...env, SUPABASE_PUBLISHABLE_KEY: "sb_secret_made-up-for-tests" },
  ] as unknown as Env[];

  it("refuses every RPC method with UNAVAILABLE", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const bad of badEnvs) {
      const ctx = createExecutionContext();
      await expect(
        new SecurePagesApi(ctx, bad).resolveLink({ token: newLinkToken() }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
      await expect(
        new VendorPortalApi(ctx, bad).verifyVendorSession({ jwt: "a.b.c" }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(
        new VendorPortalApi(ctx, bad).verifyApplicantSession({ jwt: "a.b.c" }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(
        new AdminPortalApi(ctx, bad).verifyStaffSession({ jwt: "a.b.c" }, meta()),
      ).rejects.toMatchObject({ code: "UNAVAILABLE" });
      await expect(new AdminPortalApi(ctx, bad).listBlocks({}, meta())).rejects.toMatchObject({
        code: "UNAVAILABLE",
      });
    }
  });

  it("answers /health with a generic 503", () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    for (const bad of badEnvs) {
      const response = worker.fetch(new Request("https://worker.test/health"), bad);
      expect(response.status).toBe(503);
    }
  });
});
