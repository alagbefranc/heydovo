import { createExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";

import worker, { AdminPortalApi, SecurePagesApi, VendorPortalApi } from "../src/index";
import { LIVE_SESSION_EVENT } from "../src/live-session";
import { claimsFor, meta, newSigningKey, signEs256 } from "./helpers";

/**
 * A Worker without SUPABASE_PUBLISHABLE_KEY (staging until the owner adds it, D-084): resolveLink
 * and /health keep working; every session check answers UNAVAILABLE and logs the live-session
 * failure at error. Its own file, so the isolate's key cache starts empty.
 */

const noKey = { ...env, SUPABASE_PUBLISHABLE_KEY: undefined } as unknown as Env;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("a Worker without the publishable key", () => {
  it("keeps serving resolveLink and /health", async () => {
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const ctx = createExecutionContext();
    // A malformed token is refused by the link check itself, not by the configuration.
    await expect(
      new SecurePagesApi(ctx, noKey).resolveLink({ token: "short" }, meta()),
    ).rejects.toMatchObject({ code: "LINK_INVALID", status: 404 });
    expect(worker.fetch(new Request("https://worker.test/health"), noKey).status).toBe(200);
  });

  it("answers UNAVAILABLE to every session check, after the token's own checks, and logs it at error", async () => {
    const key = await newSigningKey();
    const jwksUrl = (env as unknown as Record<string, string>)["SUPABASE_JWKS_URL"] ?? "";
    const issuer = `${(env as unknown as Record<string, string>)["SUPABASE_URL"] ?? ""}/auth/v1`;
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input) => {
      const url = input instanceof Request ? input.url : input.toString();
      asked.push(url);
      if (url === jwksUrl) return Promise.resolve(Response.json({ keys: [key.publicJwk] }));
      return Promise.reject(new Error("no other call expected"));
    });
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    const ctx = createExecutionContext();
    // The Worker reads the real clock, so the token is dated now.
    const nowS = Math.floor(Date.now() / 1000);
    const jwt = await signEs256(key, {
      ...claimsFor(crypto.randomUUID()),
      iss: issuer,
      iat: nowS - 10,
      exp: nowS + 3000,
      amr: [{ method: "totp", timestamp: nowS - 60 }],
    });
    for (const call of [
      () => new VendorPortalApi(ctx, noKey).verifyVendorSession({ jwt }, meta()),
      () => new VendorPortalApi(ctx, noKey).verifyApplicantSession({ jwt }, meta()),
      () => new AdminPortalApi(ctx, noKey).verifyStaffSession({ jwt }, meta()),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "UNAVAILABLE" });
    }
    // Only the keys were fetched: Supabase's user endpoint was never called without a key.
    expect(asked.every((url) => url === jwksUrl)).toBe(true);
    const failures = lines
      .map((line) => JSON.parse(line) as Record<string, unknown>)
      .filter((line) => line["message"] === LIVE_SESSION_EVENT);
    expect(failures).toHaveLength(3);
    for (const line of failures) {
      expect(line).toMatchObject({ level: "error", reason: "not_configured" });
    }
  });
});
