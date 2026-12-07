import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// @ts-expect-error: a plain .mjs script without types.
import { parseJsonc } from "../../../scripts/check-bindings.mjs";

/**
 * The staging deploy (D-107 item 1, D-108, D-139): staging.heydovo.com, whose only content is the
 * secure pages under /l/; the API_GATEWAY binding to the staging gateway; the build stamp's
 * environment; invocation logs off (the path is the credential, D22).
 */
interface Config {
  name: string;
  vars?: Record<string, string>;
  services?: { binding: string; service: string; entrypoint?: string }[];
  routes?: { pattern: string; custom_domain?: boolean }[];
  observability?: { logs?: { invocation_logs?: boolean } };
  workers_dev?: boolean;
  preview_urls?: boolean;
  env?: Record<string, Config>;
}
const config = (parseJsonc as (text: string) => Config)(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
);
const staging = config.env?.["staging"];

describe("wrangler.jsonc", () => {
  it("the top level stays local", () => {
    expect(config.vars).toEqual({ ENVIRONMENT: "local", VAULT_PAGE_ENABLED: "false" });
    expect(config.routes).toBeUndefined();
  });

  it("staging serves staging.heydovo.com as its own Worker", () => {
    expect(staging?.name).toBe("heydovo-secure-pages-staging");
    expect(staging?.routes).toEqual([{ pattern: "staging.heydovo.com", custom_domain: true }]);
    expect(staging?.workers_dev).toBe(false);
    expect(staging?.preview_urls).toBe(false);
  });

  it("staging runs as a staging build and reaches only the staging gateway", () => {
    expect(staging?.vars).toEqual({ ENVIRONMENT: "staging", VAULT_PAGE_ENABLED: "true" });
    expect(staging?.services).toEqual([
      { binding: "API_GATEWAY", service: "heydovo-api-gateway-staging" },
    ]);
  });

  it("no invocation log keeps the token in its URL, in any environment", () => {
    expect(config.observability?.logs?.invocation_logs).toBe(false);
    const own = staging?.observability;
    if (own !== undefined) expect(own.logs?.invocation_logs).toBe(false);
  });

  it("the Vault page is off by default and on for staging only (D-156 owner amendment 2026-12-07, item 4)", () => {
    // The top level carries the production-shaped names: off there, so a deploy from it never opens
    // the Vault. The e2e server turns it on for itself (package.json `e2e:serve`, `--var`).
    expect(config.vars?.["VAULT_PAGE_ENABLED"]).toBe("false");
    expect(staging?.vars?.["VAULT_PAGE_ENABLED"]).toBe("true");
    for (const [name, env] of Object.entries(config.env ?? {})) {
      if (name === "staging") continue;
      // Another environment (production when it is added) is on only by a deliberate change here.
      expect(env.vars?.["VAULT_PAGE_ENABLED"], name).not.toBe("true");
    }
  });
});
