import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

// @ts-expect-error: a plain .mjs script without types.
import { parseJsonc } from "../../../scripts/check-bindings.mjs";

/**
 * The staging deploy (D-054 host, D-167, D-200): vendors-staging.heydovo.com as its own Worker,
 * the staging Supabase project's public values, the API_GATEWAY binding to the staging gateway,
 * the /auth/* rate limits under staging's own namespace ids; and the deploy workflow's build:
 * stamped for staging, the staging Turnstile site key, the Orders page on (D-198 item 11).
 */
interface RateLimit {
  name: string;
  namespace_id: string;
  simple: { limit: number; period: number };
}
interface Config {
  name: string;
  vars?: Record<string, string>;
  services?: { binding: string; service: string; entrypoint?: string }[];
  routes?: { pattern: string; custom_domain?: boolean }[];
  ratelimits?: RateLimit[];
  durable_objects?: { bindings: { name: string; class_name: string; script_name?: string }[] };
  migrations?: { tag: string; new_sqlite_classes?: string[] }[];
  observability?: { logs?: { invocation_logs?: boolean } };
  workers_dev?: boolean;
  preview_urls?: boolean;
  env?: Record<string, Config>;
}
const config = (parseJsonc as (text: string) => Config)(
  readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"),
);
const staging = config.env?.["staging"];
const workflow = readFileSync(
  new URL("../../../.github/workflows/deploy-staging.yml", import.meta.url),
  "utf8",
);

describe("wrangler.jsonc", () => {
  it("the top level stays local", () => {
    expect(config.vars?.["ENVIRONMENT"]).toBe("local");
    expect(config.vars?.["SUPABASE_URL"]).toBe("http://127.0.0.1:54321");
    expect(config.routes).toBeUndefined();
  });

  it("staging serves vendors-staging.heydovo.com as its own Worker", () => {
    expect(staging?.name).toBe("heydovo-vendor-portal-staging");
    expect(staging?.routes).toEqual([
      { pattern: "vendors-staging.heydovo.com", custom_domain: true },
    ]);
    expect(staging?.workers_dev).toBe(false);
    expect(staging?.preview_urls).toBe(false);
  });

  it("staging runs as a staging build on the staging Supabase project, with a publishable key only", () => {
    expect(staging?.vars?.["ENVIRONMENT"]).toBe("staging");
    expect(staging?.vars?.["SUPABASE_URL"]).toBe("https://ednytqndxmqbiuuukxbr.supabase.co");
    expect(staging?.vars?.["SUPABASE_PUBLISHABLE_KEY"]).toMatch(/^sb_publishable_[A-Za-z0-9_-]+$/);
    expect(Object.keys(staging?.vars ?? {}).sort()).toEqual([
      "ENVIRONMENT",
      "SUPABASE_PUBLISHABLE_KEY",
      "SUPABASE_URL",
    ]);
  });

  it("staging reaches only the staging gateway", () => {
    expect(staging?.services).toEqual([
      { binding: "API_GATEWAY", service: "heydovo-api-gateway-staging" },
    ]);
  });

  it("staging keeps the /auth/* limits, with namespace ids of its own", () => {
    const limits = (c?: Config) => (c?.ratelimits ?? []).map((r) => [r.name, r.simple]);
    expect(limits(staging)).toEqual(limits(config));
    const local = new Set((config.ratelimits ?? []).map((r) => r.namespace_id));
    for (const r of staging?.ratelimits ?? [])
      expect(local.has(r.namespace_id), r.name).toBe(false);
  });

  it("every environment counts wrong codes in the Worker's own object (D-257)", () => {
    const own = { bindings: [{ name: "VP_CODE_CAP", class_name: "CodeCapObject" }] };
    // Bindings are not inherited: each block names it, a later production block too, or that
    // environment refuses every code. The migration is inherited, and `wrangler deploy` applies it.
    for (const [name, block] of [
      ["top level", config] as const,
      ...Object.entries(config.env ?? {}),
    ])
      expect(block.durable_objects, name).toEqual(own);
    expect(config.migrations).toEqual([{ tag: "v1", new_sqlite_classes: ["CodeCapObject"] }]);
    const entry = readFileSync(new URL("../worker.ts", import.meta.url), "utf8");
    expect(entry).toMatch(/^export \{ CodeCapObject \} from "\.\/src\/worker\/code-cap-object";$/m);
  });

  it("no invocation log, in any environment", () => {
    expect(config.observability?.logs?.invocation_logs).toBe(false);
    const own = staging?.observability;
    if (own !== undefined) expect(own.logs?.invocation_logs).toBe(false);
  });
});

describe("deploy-staging.yml", () => {
  const build = /- name: Build the vendor portal for staging\n([\s\S]*?)\n {6}- name:/.exec(
    workflow,
  )?.[1];

  it("builds the portal for staging with the staging site key and its flagged pages on", () => {
    expect(build).toBeDefined();
    expect(build).toMatch(/^\s+ENVIRONMENT: staging$/m);
    expect(build).toMatch(/^\s+NEXT_PUBLIC_TURNSTILE_SITE_KEY: 0x4AAAAAAGeeYKYR0plesXqn$/m);
    expect(build).toMatch(/^\s+NEXT_PUBLIC_VP_ORDERS_ENABLED: "true"$/m);
    expect(build).toMatch(/^\s+NEXT_PUBLIC_VP_CATALOGUE_ENABLED: "true"$/m);
    expect(build).toMatch(/^\s+NEXT_PUBLIC_VP_IMPORT_ENABLED: "true"$/m);
    expect(build).toMatch(/^\s+NEXT_PUBLIC_VP_EARNINGS_ENABLED: "true"$/m);
    expect(build).toMatch(/run: pnpm --filter @heydovo\/vendor-portal build:worker$/m);
  });

  it("offers the bank page there only when the wallet can open Stripe's page", () => {
    const wallet = readFileSync(
      new URL("../../../services/wallet-payments-service/wrangler.jsonc", import.meta.url),
      "utf8",
    );
    const staging = wallet.slice(wallet.indexOf('"staging": {'));
    const opens = /"PAYOUT_SETUP_ENABLED": "(\w+)"/.exec(staging)?.[1];
    const shows = /^\s+NEXT_PUBLIC_VP_PAYOUTS_ENABLED: "(\w+)"$/m.exec(build ?? "")?.[1];
    expect(opens).toBeDefined();
    expect(shows).toBe(opens);
  });

  it("checks the stamp, deploys only after the gateway, and checks the live host", () => {
    expect(workflow).toMatch(
      /working-directory: apps\/vendor-portal\n\s+run: \|\n\s+grep -qxF 'export const BUILD_ENVIRONMENT = "staging";'/,
    );
    expect(workflow).toMatch(
      /id: vendor-portal-build\n\s+if: \$\{\{ !cancelled\(\) && steps\.api-gateway\.outcome == 'success' \}\}/,
    );
    expect(workflow).toMatch(/SITE: https:\/\/vendors-staging\.heydovo\.com/);
    expect(workflow).toMatch(/^\s+- "apps\/vendor-portal\/\*\*"$/m);
  });
});
