import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// @ts-expect-error: a plain .mjs script without types.
import { parseJsonc } from "../../../scripts/check-bindings.mjs";

/**
 * The Worker's configuration while the portal has no public address (D-247): local only, bound to
 * the gateway and nothing else, no invocation log.
 */
const read = (path: string): string => readFileSync(new URL(path, import.meta.url), "utf8");
const config = (parseJsonc as (text: string) => Record<string, unknown>)(read("../wrangler.jsonc"));

describe("wrangler.jsonc", () => {
  it("is local only: no address, no other environment", () => {
    expect(config["vars"]).toEqual({
      ENVIRONMENT: "local",
      SUPABASE_URL: "http://127.0.0.1:54321",
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_local-made-up-key",
    });
    for (const key of ["routes", "route", "env", "triggers"])
      expect(config).not.toHaveProperty(key);
    expect(config).toMatchObject({ workers_dev: false, preview_urls: false });
  });

  it("reaches api-gateway and no other Worker", () => {
    expect(config["services"]).toEqual([
      { binding: "API_GATEWAY", service: "heydovo-api-gateway" },
    ]);
  });

  it("keeps no invocation log: a request's address and headers are not ours to keep", () => {
    expect(config["observability"]).toMatchObject({ logs: { invocation_logs: false } });
  });

  it("names the limits it still lacks, as long as it does (they need infra's allow-list first)", () => {
    expect(config).not.toHaveProperty("ratelimits");
    for (const name of ["AP_AUTH_IP_LIMIT", "AP_AUTH_ACCOUNT_LIMIT", "AP_AUTH_CODE_LIMIT"])
      expect(read("../wrangler.jsonc")).toContain(name);
  });
});

describe("the static files, which are served without this Worker", () => {
  it("are not indexed either", () => {
    const lines = read("../public/_headers").split("\n");
    expect(lines).toContain("/*");
    expect(lines).toContain("  X-Robots-Tag: noindex, nofollow");
    expect(lines).toContain("  X-Content-Type-Options: nosniff");
    expect(lines).toContain("  Referrer-Policy: no-referrer");
  });
});
