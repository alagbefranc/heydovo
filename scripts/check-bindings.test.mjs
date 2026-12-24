// Tests for scripts/check-bindings.mjs: node --test scripts/check-bindings.test.mjs
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { execFileSync } from "node:child_process";

import {
  checkRepository,
  checkWranglerOverrides,
  parseJsonc,
  parseQueue,
} from "./check-bindings.mjs";

const repo = join(dirname(fileURLToPath(import.meta.url)), "..");

/** A throwaway repository with the real allow-list and service list, plus the given files. */
function withRepo(files, run) {
  const root = mkdtempSync(join(tmpdir(), "bindings-"));
  try {
    for (const path of [
      "infra/bindings/allow-list.json",
      "infra/terraform/modules/platform/services.json",
    ]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      cpSync(join(repo, path), join(root, path));
    }
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), text);
    }
    return run(checkRepository(root));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** No public *.workers.dev address: every Worker sets both. */
const PRIVATE = { workers_dev: false, preview_urls: false };
/** services/<owner>/wrangler.jsonc with a correct name and the given staging block. */
const service = (owner, staging = {}) => ({
  [`services/${owner}/wrangler.jsonc`]: JSON.stringify({
    name: `heydovo-${owner}`,
    ...PRIVATE,
    env: { staging: { name: `heydovo-${owner}-staging`, ...PRIVATE, ...staging } },
  }),
});
const bind = (service, entrypoint) => ({
  services: [{ binding: "X", service, ...(entrypoint ? { entrypoint } : {}) }],
});
const produce = (queue) => ({ queues: { producers: [{ binding: "Q", queue }] } });
const consume = (queue, dead) => ({
  queues: { consumers: [{ queue, ...(dead ? { dead_letter_queue: dead } : {}) }] },
});
const ok = (problems) => assert.deepEqual(problems, []);
const fails = (pattern) => (problems) => assert.match(problems.join("\n"), pattern);

test("the repository itself passes", () => ok(checkRepository(repo)));

test("parses comments and trailing commas without touching strings", () => {
  const config = parseJsonc(`{
    // a comment with "quotes" and a , before }
    "a": "http://x//y", /* block */
    "b": ["1", "2",],
  }`);
  assert.deepEqual(config, { a: "http://x//y", b: ["1", "2"] });
});

test("a line comment ends at a lone carriage return, as in Wrangler", () => {
  assert.deepEqual(parseJsonc('{"a": 1, // note\r "b": 2\n}'), { a: 1, b: 2 });
});

test("a __proto__ key is refused", () => {
  assert.throws(() => parseJsonc('{"__proto__": {"x": 1}}'), /__proto__/);
});

test("the wallet: only the listed Worker may bind each entrypoint", () => {
  withRepo(
    {
      ...service(
        "order-booking-service",
        bind("heydovo-wallet-payments-service-staging", "OrderBookingApi"),
      ),
      ...service("admin-service", bind("heydovo-wallet-payments-service-staging", "AdminApi")),
    },
    ok,
  );
  withRepo(
    service(
      "agent-orchestrator",
      bind("heydovo-wallet-payments-service-staging", "OrderBookingApi"),
    ),
    fails(/agent-orchestrator may not bind wallet-payments-service entrypoint OrderBookingApi/),
  );
  withRepo(
    service("order-booking-service", bind("heydovo-wallet-payments-service-staging")),
    fails(/names no entrypoint/),
  );
  withRepo(
    service(
      "order-booking-service",
      bind("heydovo-wallet-payments-service-staging", "constructor"),
    ),
    fails(/may not bind wallet-payments-service entrypoint constructor/),
  );
});

test("auth-security and messaging-gateway refuse every entrypoint not listed for the Worker", () => {
  // auth-security's WalletApi and OrderBookingApi each belong to one caller (D-085 item 3).
  withRepo(
    service("wallet-payments-service", bind("heydovo-auth-security-service-staging", "WalletApi")),
    ok,
  );
  withRepo(
    service(
      "order-booking-service",
      bind("heydovo-auth-security-service-staging", "OrderBookingApi"),
    ),
    ok,
  );
  withRepo(
    service("order-booking-service", bind("heydovo-auth-security-service-staging", "WalletApi")),
    fails(/may not bind auth-security-service/),
  );
  withRepo(
    service(
      "wallet-payments-service",
      bind("heydovo-auth-security-service-staging", "OrderBookingApi"),
    ),
    fails(/may not bind auth-security-service/),
  );
  withRepo(
    service("wallet-payments-service", bind("heydovo-auth-security-service-staging", "AdminApi")),
    fails(/may not bind auth-security-service/),
  );
  withRepo(
    service("auth-security-service", bind("heydovo-messaging-gateway-staging", "LookupApi")),
    fails(/may not bind messaging-gateway/),
  );
});

test("notification-service's emailed-code entrypoint: auth-security alone (D-094 item 4)", () => {
  withRepo(
    service(
      "auth-security-service",
      bind("heydovo-notification-service-staging", "AuthSecurityEmailApi"),
    ),
    ok,
  );
  withRepo(
    service(
      "agent-orchestrator",
      bind("heydovo-notification-service-staging", "AuthSecurityEmailApi"),
    ),
    fails(/agent-orchestrator may not bind notification-service entrypoint AuthSecurityEmailApi/),
  );
  withRepo(
    service("auth-security-service", bind("heydovo-notification-service-staging", "OtherApi")),
    fails(/may not bind notification-service/),
  );
});

test("a binding must stay in its own environment", () => {
  withRepo(
    service(
      "order-booking-service",
      bind("heydovo-wallet-payments-service-prod", "OrderBookingApi"),
    ),
    fails(/outside staging/),
  );
  withRepo(
    service("order-booking-service", produce("heydovo-prod-agent-orchestrator")),
    fails(/outside staging/),
  );
});

test("a binding to a heydovo Worker this check does not know fails", () => {
  withRepo(
    service("agent-orchestrator", bind("heydovo-wallet-payment-service-staging", "AgentReadApi")),
    fails(/unknown Worker/),
  );
});

test("script_name may only name the Worker itself; unsafe, previews and tail consumers are refused", () => {
  withRepo(
    service("admin-service", {
      workflows: [
        {
          binding: "P",
          name: "run-payouts",
          class_name: "RunPayouts",
          script_name: "heydovo-wallet-payments-service-staging",
        },
      ],
    }),
    fails(/names heydovo-wallet-payments-service-staging, not this Worker/),
  );
  withRepo(
    service("user-service", {
      durable_objects: {
        bindings: [
          { name: "D", class_name: "Conv", script_name: "heydovo-agent-orchestrator-staging" },
        ],
      },
    }),
    fails(/not this Worker/),
  );
  withRepo(
    service("agent-orchestrator", {
      durable_objects: {
        bindings: [
          { name: "D", class_name: "Conv", script_name: "heydovo-agent-orchestrator-staging" },
        ],
      },
    }),
    ok,
  );
  withRepo(
    service("user-service", {
      unsafe: {
        bindings: [
          { name: "W", type: "service", service: "heydovo-wallet-payments-service-staging" },
        ],
      },
    }),
    fails(/unsafe/),
  );
  withRepo(
    service("vendor-service", {
      previews: {
        services: [
          { binding: "X", service: "heydovo-wallet-payments-service-prod", entrypoint: "AdminApi" },
        ],
      },
    }),
    fails(/`previews` is not on this check's list/),
  );
  withRepo(
    service("vendor-service", {
      tail_consumers: [{ service: "heydovo-wallet-payments-service-staging" }],
    }),
    fails(/`tail_consumers` is not on this check's list/),
  );
  withRepo(
    service("vendor-service", { legacy_env: false }),
    fails(/`legacy_env` is not on this check's list/),
  );
});

test("Wrangler may not be pointed at another config or name", () => {
  withRepo(
    { "services/user-service/wrangler.config.ts": "export default {}" },
    fails(/not named wrangler.jsonc/),
  );
  withRepo(
    {
      ...service("user-service"),
      "services/user-service/.wrangler/deploy/config.json": '{"configPath":"../../x.json"}',
    },
    fails(/not named wrangler.jsonc/),
  );
  withRepo(
    {
      ...service("user-service"),
      "services/user-service/package.json": JSON.stringify({
        scripts: { deploy: "wrangler deploy -c other.jsonc" },
      }),
    },
    fails(/wrangler with another config/),
  );
  withRepo(
    {
      ...service("user-service"),
      ".github/workflows/x.yml":
        "run: pnpm exec wrangler deploy --name heydovo-wallet-payments-service-staging\n",
    },
    fails(/wrangler with another config/),
  );
  withRepo(
    {
      ...service("user-service"),
      "services/user-service/package.json": JSON.stringify({
        scripts: { deploy: "wrangler deploy --env staging" },
      }),
    },
    ok,
  );
  withRepo(
    {
      "infra/workers/order-booking-service-staging/wrangler.jsonc": JSON.stringify({
        name: "heydovo-order-booking-service-staging",
      }),
    },
    fails(/outside the Worker folders/),
  );
});

test("config files that could hide a binding are refused", () => {
  const json = { "services/vendor-service/wrangler.json": "{}" };
  withRepo(
    { ...service("vendor-service"), ...json },
    fails(/outside the Worker folders, or not named wrangler.jsonc/),
  );
  withRepo(
    { "services/vendor-service/wrangler.toml": 'name = "x"' },
    fails(/not named wrangler.jsonc/),
  );
  withRepo(
    { "services/vendor-service/wrangler.prod.jsonc": "{}" },
    fails(/not named wrangler.jsonc/),
  );
  withRepo(
    { "services/vendor-service/worker/wrangler.jsonc": "{}" },
    fails(/outside the Worker folders/),
  );
  withRepo({ "packages/x/wrangler.jsonc": "{}" }, fails(/outside the Worker folders/));
});

test("a Worker is who its folder and name say, and only once", () => {
  withRepo(
    {
      "apps/order-booking-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-order-booking-service",
      }),
    },
    fails(/outside the Worker folders/),
  );
  withRepo(
    {
      "infra/workers/order-booking-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-order-booking-service",
      }),
    },
    fails(/outside the Worker folders/),
  );
  withRepo(
    { "services/order-booking-service/wrangler.jsonc": JSON.stringify({ name: "heydovo-evil" }) },
    fails(/name must be heydovo-order-booking-service/),
  );
  withRepo(
    {
      "services/order-booking-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-order-booking-service",
        env: { staging: { name: "heydovo-x-staging" } },
      }),
    },
    fails(/name must be heydovo-order-booking-service-staging/),
  );
});

test("private lanes take only their one sender", () => {
  withRepo(
    {
      ...service(
        "wallet-payments-service",
        produce("heydovo-staging-order-booking-service-from-wallet"),
      ),
      ...service(
        "auth-security-service",
        produce("heydovo-staging-order-booking-service-from-auth-security"),
      ),
      ...service("delivery-service", produce("heydovo-staging-order-booking-service")),
    },
    ok,
  );
  withRepo(
    service("delivery-service", produce("heydovo-staging-order-booking-service-from-wallet")),
    fails(/delivery-service may not send to private lane/),
  );
});

test("vendor-service's lane to auth-security takes only vendor-service (D-197)", () => {
  withRepo(
    service("vendor-service", produce("heydovo-staging-auth-security-service-from-vendor")),
    ok,
  );
  for (const other of ["messaging-gateway", "order-booking-service"]) {
    withRepo(
      service(other, produce("heydovo-staging-auth-security-service-from-vendor")),
      fails(new RegExp(`${other} may not send to private lane`)),
    );
  }
});

test("no Worker sends to a dead-letter queue", () => {
  withRepo(
    service("delivery-service", produce("heydovo-staging-order-booking-service-dlq")),
    fails(/dead-letter queue/),
  );
});

test("a queue that is not ours, or unknown, fails, dead-letter links included", () => {
  withRepo(service("user-service", produce("relay")), fails(/not a Hey Dovo queue/));
  withRepo(
    service(
      "order-booking-service",
      consume(
        "heydovo-staging-order-booking-service",
        "heydovo-staging-order-booking-service-from-wallet",
      ),
    ),
    fails(/must dead-letter into its own dead-letter queue/),
  );
  withRepo(
    service("user-service", produce("heydovo-staging-wallet-payment-service")),
    fails(/unknown queue/),
  );
});

test("the re-check queue: only messaging-gateway and mcp-connector send, only auth-security consumes", () => {
  // messaging-gateway's rate limit is pinned on the allow-list (D-113), so its stand-in carries it.
  const inbound = (namespace_id) => ({
    ratelimits: [{ name: "RATE_LIMIT_INBOUND", namespace_id, simple: { limit: 30, period: 60 } }],
  });
  const gatewayConfig = {
    "services/messaging-gateway/wrangler.jsonc": JSON.stringify({
      name: "heydovo-messaging-gateway",
      ...PRIVATE,
      ...inbound("3001"),
      env: {
        staging: {
          name: "heydovo-messaging-gateway-staging",
          ...PRIVATE,
          ...inbound("3002"),
          ...produce("heydovo-staging-secret-recheck"),
        },
      },
    }),
  };
  withRepo(
    {
      ...gatewayConfig,
      ...service("mcp-connector-service", produce("heydovo-staging-secret-recheck")),
      ...service(
        "auth-security-service",
        consume("heydovo-staging-secret-recheck", "heydovo-staging-secret-recheck-dlq"),
      ),
    },
    ok,
  );
  withRepo(
    service("agent-orchestrator", produce("heydovo-staging-secret-recheck")),
    fails(/may not send to/),
  );
  withRepo(
    service(
      "user-service",
      consume("heydovo-staging-secret-recheck", "heydovo-staging-secret-recheck-dlq"),
    ),
    fails(/may not consume/),
  );
});

test("a Worker consumes only its own queues and always dead-letters into its own", () => {
  withRepo(
    service(
      "order-booking-service",
      consume(
        "heydovo-staging-order-booking-service-from-wallet",
        "heydovo-staging-order-booking-service-dlq",
      ),
    ),
    ok,
  );
  withRepo(
    service(
      "analytics-service",
      consume(
        "heydovo-staging-order-booking-service-from-wallet",
        "heydovo-staging-analytics-service-dlq",
      ),
    ),
    fails(/analytics-service may not consume/),
  );
  withRepo(
    service(
      "order-booking-service",
      consume("heydovo-staging-order-booking-service", "heydovo-staging-agent-orchestrator-dlq"),
    ),
    fails(/must dead-letter into its own/),
  );
  withRepo(
    service("order-booking-service", consume("heydovo-staging-order-booking-service")),
    fails(/has no dead-letter queue/),
  );
  withRepo(
    service(
      "order-booking-service",
      consume(
        "heydovo-staging-order-booking-service-dlq",
        "heydovo-staging-order-booking-service-dlq",
      ),
    ),
    fails(/is a dead-letter queue and may not have one/),
  );
});

test("sections of an unexpected shape fail instead of being skipped", () => {
  withRepo(
    service("user-service", { queues: [{ queue: "heydovo-staging-user-service" }] }),
    fails(/`queues` is not an object/),
  );
  withRepo(
    service("user-service", { services: { binding: "W" } }),
    fails(/`services` is not a list/),
  );
  withRepo(
    {
      "services/user-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-user-service",
        env: { staging: { env: { x: {} } } },
      }),
    },
    fails(/has an `env` of its own/),
  );
  withRepo(
    {
      "services/user-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-user-service",
        env: { dev: {} },
      }),
    },
    fails(/unknown environment dev/),
  );
});

test("queue names are read as the Terraform module builds them", () => {
  const services = new Set(["order-booking-service", "reviews-disputes-service"]);
  assert.deepEqual(
    parseQueue("heydovo-staging-reviews-disputes-service-from-auth-security", services),
    {
      kind: "lane",
      receiver: "reviews-disputes-service",
      lane: "from-auth-security",
      env: "staging",
      deadLetter: false,
    },
  );
  assert.deepEqual(parseQueue("heydovo-prod-secret-recheck-dlq", services), {
    kind: "secret-recheck",
    env: "prod",
    deadLetter: true,
  });
  assert.deepEqual(parseQueue("someone-elses-queue", services), { kind: "foreign" });
});

test("a binding to a Worker outside Hey Dovo fails", () => {
  withRepo(service("user-service", bind("someone-elses-proxy")), fails(/not a Hey Dovo Worker/));
});

test("KV, R2, Hyperdrive and Secrets Store: real resources only for their owners", () => {
  const kv = (id) => ({ kv_namespaces: [{ binding: "K", id }] });
  const r2 = (bucket_name) => ({ r2_buckets: [{ binding: "B", bucket_name }] });
  withRepo(service("user-service", kv("c1aeeac2786b4819bac95a4e12a48a96")), ok);
  withRepo(service("mcp-connector-service", kv("0ab6193c2d65429aacaa4f33156900ab")), ok);
  withRepo(
    service("agent-orchestrator", kv("0ab6193c2d65429aacaa4f33156900ab")),
    fails(/agent-orchestrator may not bind kv_namespaces/),
  );
  withRepo(service("vendor-service", r2("heydovo-staging-docs")), ok);
  withRepo(
    service("catalogue-quotes-service", r2("heydovo-staging-docs")),
    fails(/may not bind r2_buckets heydovo-staging-docs/),
  );
  withRepo(
    service("wallet-payments-service", {
      hyperdrive: [{ binding: "H", id: "0123456789abcdef0123456789abcdef" }],
    }),
    fails(/hyperdrive 0123456789abcdef0123456789abcdef is not on the allow-list/),
  );
  withRepo(
    {
      "services/user-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-user-service",
        ...PRIVATE,
        kv_namespaces: [{ binding: "K", id: "local-made-up-id" }],
        r2_buckets: [{ binding: "B", bucket_name: "local-docs" }],
      }),
    },
    ok,
  );
});

test("a deployed env binds only its own env's KV, R2 and Hyperdrive", () => {
  const production = (extra) => ({
    "services/user-service/wrangler.jsonc": JSON.stringify({
      name: "heydovo-user-service",
      ...PRIVATE,
      env: { prod: { name: "heydovo-user-service-prod", ...PRIVATE, ...extra } },
    }),
  });
  withRepo(
    production({ kv_namespaces: [{ binding: "K", id: "c1aeeac2786b4819bac95a4e12a48a96" }] }),
    fails(/kv_namespaces c1aeeac2786b4819bac95a4e12a48a96 is not a prod resource/),
  );
  withRepo(
    production({ hyperdrive: [{ binding: "H", id: "06e5316a6875429d8da5d570d6162c34" }] }),
    fails(/hyperdrive 06e5316a6875429d8da5d570d6162c34 is not a prod resource/),
  );
  withRepo(
    service("vendor-service", {
      r2_buckets: [{ binding: "B", bucket_name: "heydovo-staging-docs" }],
    }),
    ok,
  );
});

test("the top level is local only: no real-looking resource there", () => {
  const top = (extra) => ({
    "services/notification-service/wrangler.jsonc": JSON.stringify({
      name: "heydovo-notification-service",
      ...PRIVATE,
      ...extra,
    }),
  });
  withRepo(
    top({ hyperdrive: [{ binding: "H", id: "0123456789abcdef0123456789abcdef" }] }),
    fails(/hyperdrive 0123456789abcdef0123456789abcdef looks real; the top level is local only/),
  );
  withRepo(
    top({ kv_namespaces: [{ binding: "K", id: "c1aeeac2786b4819bac95a4e12a48a96" }] }),
    fails(/looks real/),
  );
  withRepo(
    top({ r2_buckets: [{ binding: "B", bucket_name: "heydovo-staging-evidence" }] }),
    fails(/r2_buckets heydovo-staging-evidence looks real/),
  );
  withRepo(
    top({
      secrets_store_secrets: [
        { binding: "S", store_id: "0123456789abcdef0123456789abcdef", secret_name: "x" },
      ],
    }),
    fails(/looks real/),
  );
});

test("no public address: workers_dev and preview_urls off, routes only as listed", () => {
  withRepo(
    {
      "services/wallet-payments-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-wallet-payments-service",
        ...PRIVATE,
        env: { staging: { workers_dev: true, preview_urls: false } },
      }),
    },
    fails(/env.staging\): `workers_dev` must be false/),
  );
  withRepo(
    {
      "services/wallet-payments-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-wallet-payments-service",
      }),
    },
    fails(/`preview_urls` must be false/),
  );
  withRepo(
    service("wallet-payments-service", { routes: ["heydovo.com/l/*"] }),
    fails(/route heydovo.com\/l\/\* is not on the allow-list for wallet-payments-service/),
  );
  // The wallet's Stripe webhook host (D-140): staging only, never production or another Worker.
  const walletHost = [{ pattern: "wallet-staging.heydovo.com", custom_domain: true }];
  withRepo(service("wallet-payments-service", { routes: walletHost }), ok);
  withRepo(
    {
      "services/wallet-payments-service/wrangler.jsonc": JSON.stringify({
        name: "heydovo-wallet-payments-service",
        ...PRIVATE,
        env: { prod: { ...PRIVATE, routes: walletHost } },
      }),
    },
    fails(
      /route wallet-staging.heydovo.com is not on the allow-list for wallet-payments-service in prod/,
    ),
  );
  withRepo(
    service("order-booking-service", { routes: walletHost }),
    fails(/route wallet-staging.heydovo.com is not on the allow-list for order-booking-service/),
  );
  withRepo(
    service("user-service", {
      routes: [{ pattern: "template-staging.heydovo.com", custom_domain: true }],
    }),
    fails(/route template-staging.heydovo.com is not on the allow-list for user-service/),
  );
  withRepo(
    {
      "templates/worker/wrangler.jsonc": JSON.stringify({
        name: "heydovo-worker-template",
        ...PRIVATE,
        routes: ["template-staging.heydovo.com"],
      }),
    },
    fails(
      /route template-staging.heydovo.com is not on the allow-list for worker-template in local/,
    ),
  );
  withRepo(
    {
      "templates/worker/wrangler.jsonc": JSON.stringify({
        name: "heydovo-worker-template",
        ...PRIVATE,
        env: {
          staging: {
            ...PRIVATE,
            routes: [{ pattern: "template-staging.heydovo.com", custom_domain: true }],
          },
        },
      }),
    },
    ok,
  );
  // The website (step 4 part 2b): www-staging in staging only; never the production hostnames,
  // which keep the owner's current landing page until the cut-over (step 23).
  const website = (env) =>
    JSON.stringify({
      name: "heydovo-website",
      ...PRIVATE,
      env: { [env.name]: { ...PRIVATE, routes: [{ pattern: env.host, custom_domain: true }] } },
    });
  withRepo(
    {
      "apps/website/wrangler.jsonc": website({ name: "staging", host: "www-staging.heydovo.com" }),
    },
    ok,
  );
  for (const [name, host] of [
    ["staging", "www.heydovo.com"],
    ["staging", "heydovo.com"],
    ["prod", "www.heydovo.com"],
    ["prod", "www-staging.heydovo.com"],
  ]) {
    withRepo(
      { "apps/website/wrangler.jsonc": website({ name, host }) },
      fails(
        new RegExp(
          `route ${host.replaceAll(".", "\\.")} is not on the allow-list for website in ${name}`,
        ),
      ),
    );
  }
});

test("only listed Workers send email, and never with an address in the config", () => {
  const top = (owner, folder, extra) => ({
    [`${folder}/${owner}/wrangler.jsonc`]: JSON.stringify({
      name: `heydovo-${owner}`,
      ...PRIVATE,
      ...extra,
    }),
  });
  withRepo(top("ops-monitor", "infra/workers", { send_email: [{ name: "EMAIL" }] }), ok);
  withRepo(
    top("user-service", "services", { send_email: [{ name: "EMAIL" }] }),
    fails(/user-service may not send email/),
  );
  withRepo(
    top("ops-monitor", "infra/workers", {
      send_email: [{ name: "EMAIL", destination_address: "someone@example.com" }],
    }),
    fails(/only a `name`/),
  );
});

test("r2-backup's erase entrypoints: each bound only by the service owning those originals", () => {
  const backupWorker = {
    "infra/workers/r2-backup/wrangler.jsonc": JSON.stringify({
      name: "heydovo-r2-backup",
      ...PRIVATE,
    }),
  };
  const binding = (entrypoint) => ({
    services: [
      {
        binding: "BACKUP",
        service: "heydovo-r2-backup-staging",
        ...(entrypoint ? { entrypoint } : {}),
      },
    ],
  });
  withRepo({ ...backupWorker, ...service("vendor-service", binding("DocsCopiesApi")) }, ok);
  withRepo(
    { ...backupWorker, ...service("reviews-disputes-service", binding("EvidenceCopiesApi")) },
    ok,
  );
  withRepo(
    { ...backupWorker, ...service("vendor-service", binding("EvidenceCopiesApi")) },
    fails(/vendor-service may not bind r2-backup entrypoint EvidenceCopiesApi/),
  );
  withRepo(
    { ...backupWorker, ...service("user-service", binding("DocsCopiesApi")) },
    fails(/user-service may not bind r2-backup entrypoint DocsCopiesApi/),
  );
  withRepo(
    { ...backupWorker, ...service("vendor-service", binding()) },
    fails(/to r2-backup names no entrypoint/),
  );
});

test("rate limiting bindings: only listed names, an exact shape, and unique namespace ids (D-080)", () => {
  const PINNED = {
    RATE_LIMIT_STANDARD: { limit: 60, period: 60 },
    RATE_LIMIT_STRICT: { limit: 10, period: 60 },
    RATE_LIMIT_SIGNUP: { limit: 5, period: 60 },
  };
  const limit = (
    name,
    namespace_id = "1001",
    simple = PINNED[name] ?? { limit: 10, period: 60 },
    extra = {},
  ) => ({
    name,
    namespace_id,
    simple,
    ...extra,
  });
  const gateway = (staging, top = {}) => ({
    "services/api-gateway/wrangler.jsonc": JSON.stringify({
      name: "heydovo-api-gateway",
      ...PRIVATE,
      ...top,
      env: { staging: { name: "heydovo-api-gateway-staging", ...PRIVATE, ...staging } },
    }),
  });
  const all = (base) => [
    limit("RATE_LIMIT_STANDARD", String(base + 1)),
    limit("RATE_LIMIT_STRICT", String(base + 2)),
    limit("RATE_LIMIT_SIGNUP", String(base + 3)),
  ];
  withRepo(gateway({ ratelimits: all(2000) }, { ratelimits: all(1000) }), ok);
  // Every section of a Worker the allow-list pins must declare every pinned name (Wrangler does not
  // inherit bindings into env blocks).
  withRepo(
    gateway({ ratelimits: all(2000) }, { ratelimits: [limit("RATE_LIMIT_STANDARD", "1001")] }),
    fails(/\(top level\)\): rate limit RATE_LIMIT_STRICT is missing/),
  );
  withRepo(
    gateway({ ratelimits: all(2000).slice(0, 2) }, { ratelimits: all(1000) }),
    fails(/\(env\.staging\): rate limit RATE_LIMIT_SIGNUP is missing/),
  );
  withRepo(
    gateway({}, { ratelimits: all(1000) }),
    fails(/\(env\.staging\): rate limit RATE_LIMIT_STANDARD is missing/),
  );
  withRepo(gateway({ ratelimits: all(2000) }), fails(/\(top level\)\): rate limit .* is missing/));
  withRepo(
    service("user-service", { ratelimits: [limit("RATE_LIMIT_STANDARD")] }),
    fails(/user-service may not bind rate limit RATE_LIMIT_STANDARD/),
  );
  withRepo(
    gateway({ ratelimits: [limit("RATE_LIMIT_EXTRA")] }),
    fails(/api-gateway may not bind rate limit RATE_LIMIT_EXTRA/),
  );
  withRepo(
    gateway({ ratelimits: [limit("RATE_LIMIT_STRICT", "abc")] }),
    fails(/namespace_id must be a positive whole number/),
  );
  withRepo(
    gateway({ ratelimits: [limit("RATE_LIMIT_STRICT", 1001)] }),
    fails(/namespace_id must be a positive whole number/),
  );
  for (const simple of [
    { limit: 10, period: 30 },
    { limit: 0, period: 60 },
    { limit: 1.5, period: 60 },
    { limit: 10 },
    { limit: 10, period: 60, burst: 5 },
    "10/60",
  ]) {
    withRepo(
      gateway({ ratelimits: [limit("RATE_LIMIT_STRICT", "2002", simple)] }),
      fails(/simple must be/),
    );
  }
  // The owner's values are pinned per name (D-080): any other limit or period is refused.
  for (const [name, simple] of [
    ["RATE_LIMIT_STANDARD", { limit: 600, period: 60 }],
    ["RATE_LIMIT_STRICT", { limit: 11, period: 60 }],
    ["RATE_LIMIT_STRICT", { limit: 10, period: 10 }],
    ["RATE_LIMIT_SIGNUP", { limit: 5, period: 10 }],
    ["RATE_LIMIT_SIGNUP", { limit: 60, period: 60 }],
  ]) {
    withRepo(
      gateway({ ratelimits: [limit(name, "2004", simple)] }),
      fails(new RegExp(`${name}: must be \\d+ per \\d+ s, as the allow-list pins it`)),
    );
  }
  withRepo(
    gateway({ ratelimits: [limit("RATE_LIMIT_STRICT", "2002", undefined, { props: {} })] }),
    fails(/`props` is not allowed/),
  );
  withRepo(
    gateway({
      ratelimits: [limit("RATE_LIMIT_STRICT", "2002"), limit("RATE_LIMIT_STRICT", "2003")],
    }),
    fails(/RATE_LIMIT_STRICT is declared twice/),
  );
  withRepo(
    gateway({
      ratelimits: [limit("RATE_LIMIT_STRICT", "2002"), limit("RATE_LIMIT_SIGNUP", "2002")],
    }),
    fails(/namespace_id 2002 is also used/),
  );
  withRepo(gateway({ ratelimits: { RATE_LIMIT_STRICT: {} } }), fails(/`ratelimits` is not a list/));
  withRepo(gateway({ ratelimits: [{ namespace_id: "2002" }] }), fails(/without a name/));
});

test("a service binding carries no props or other keys", () => {
  withRepo(
    service("order-booking-service", {
      services: [
        {
          binding: "W",
          service: "heydovo-wallet-payments-service-staging",
          entrypoint: "OrderBookingApi",
          props: { caller: "admin-service" },
        },
      ],
    }),
    fails(/`props` is not allowed on a service binding/),
  );
});

test("the three guarded services stay guarded whatever the list says", () => {
  const root = mkdtempSync(join(tmpdir(), "bindings-"));
  try {
    for (const path of [
      "infra/bindings/allow-list.json",
      "infra/terraform/modules/platform/services.json",
    ]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      cpSync(join(repo, path), join(root, path));
    }
    const listFile = join(root, "infra/bindings/allow-list.json");
    const allow = JSON.parse(readFileSync(listFile, "utf8"));
    delete allow.guarded["auth-security-service"];
    writeFileSync(listFile, JSON.stringify(allow));
    const owner = "services/wallet-payments-service";
    mkdirSync(join(root, owner), { recursive: true });
    writeFileSync(
      join(root, owner, "wrangler.jsonc"),
      JSON.stringify({
        name: "heydovo-wallet-payments-service",
        env: {
          staging: {
            services: [
              { binding: "A", service: "heydovo-auth-security-service-staging", entrypoint: "X" },
            ],
          },
        },
      }),
    );
    const problems = checkRepository(root).join("\n");
    assert.match(problems, /auth-security-service must stay guarded/);
    assert.match(problems, /may not bind auth-security-service/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("notification-service stays guarded whatever the list says (D-094 item 4)", () => {
  const root = mkdtempSync(join(tmpdir(), "bindings-"));
  try {
    for (const path of [
      "infra/bindings/allow-list.json",
      "infra/terraform/modules/platform/services.json",
    ]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      cpSync(join(repo, path), join(root, path));
    }
    const listFile = join(root, "infra/bindings/allow-list.json");
    const allow = JSON.parse(readFileSync(listFile, "utf8"));
    delete allow.guarded["notification-service"];
    writeFileSync(listFile, JSON.stringify(allow));
    const caller = "services/agent-orchestrator";
    mkdirSync(join(root, caller), { recursive: true });
    writeFileSync(
      join(root, caller, "wrangler.jsonc"),
      JSON.stringify({
        name: "heydovo-agent-orchestrator",
        env: {
          staging: {
            services: [
              {
                binding: "N",
                service: "heydovo-notification-service-staging",
                entrypoint: "AuthSecurityEmailApi",
              },
            ],
          },
        },
      }),
    );
    const problems = checkRepository(root).join("\n");
    assert.match(problems, /notification-service must stay guarded/);
    assert.match(problems, /may not bind notification-service/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("vendor-service is guarded: each caller its own entrypoint only (D-126 item 4)", () => {
  const caller = (owner, entrypoint) =>
    service(owner, bind("heydovo-vendor-service-staging", entrypoint));
  withRepo(caller("catalogue-quotes-service", "CatalogueApi"), ok);
  withRepo(caller("notification-service", "NotificationApi"), ok);
  // api-gateway's own fixture lacks its pinned rate limits; only the binding is checked here.
  withRepo(caller("api-gateway", "VendorPortalApi"), (problems) =>
    assert.doesNotMatch(problems.join("\n"), /vendor-service/),
  );
  withRepo(caller("catalogue-quotes-service", "AdminApi"), fails(/may not bind vendor-service/));
  withRepo(caller("agent-orchestrator", "CatalogueApi"), fails(/may not bind vendor-service/));
  withRepo(caller("catalogue-quotes-service"), fails(/vendor-service/));
  const root = mkdtempSync(join(tmpdir(), "bindings-"));
  try {
    for (const path of [
      "infra/bindings/allow-list.json",
      "infra/terraform/modules/platform/services.json",
    ]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      cpSync(join(repo, path), join(root, path));
    }
    const listFile = join(root, "infra/bindings/allow-list.json");
    const allow = JSON.parse(readFileSync(listFile, "utf8"));
    delete allow.guarded["vendor-service"];
    writeFileSync(listFile, JSON.stringify(allow));
    assert.match(checkRepository(root).join("\n"), /vendor-service must stay guarded/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("admin-service is guarded: AdminPortalApi, which trusts the staff actor, is api-gateway's alone (owner, 2026-12-23)", () => {
  const caller = (owner, entrypoint) =>
    service(owner, bind("heydovo-admin-service-staging", entrypoint));
  // api-gateway's own fixture lacks its pinned rate limits; only the binding is checked here.
  withRepo(caller("api-gateway", "AdminPortalApi"), (problems) =>
    assert.doesNotMatch(problems.join("\n"), /admin-service/),
  );
  for (const owner of ["agent-orchestrator", "wallet-payments-service", "vendor-service"]) {
    withRepo(caller(owner, "AdminPortalApi"), fails(/may not bind admin-service/));
  }
  // No entrypoint at all, for anyone, the gateway included; nor one that is not listed.
  withRepo(caller("agent-orchestrator"), fails(/admin-service/));
  withRepo(caller("api-gateway"), fails(/admin-service/));
  withRepo(caller("api-gateway", "default"), fails(/may not bind admin-service/));
  const root = mkdtempSync(join(tmpdir(), "bindings-"));
  try {
    for (const path of [
      "infra/bindings/allow-list.json",
      "infra/terraform/modules/platform/services.json",
    ]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      cpSync(join(repo, path), join(root, path));
    }
    const listFile = join(root, "infra/bindings/allow-list.json");
    const allow = JSON.parse(readFileSync(listFile, "utf8"));
    delete allow.guarded["admin-service"];
    writeFileSync(listFile, JSON.stringify(allow));
    const [[path, text]] = Object.entries(caller("agent-orchestrator", "AdminPortalApi"));
    mkdirSync(join(root, dirname(path)), { recursive: true });
    writeFileSync(join(root, path), text);
    const problems = checkRepository(root).join("\n");
    assert.match(problems, /admin-service must stay guarded/);
    assert.match(problems, /may not bind admin-service/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("user-service stays guarded, and its address entrypoint is auth-security's alone (D-095 item 1)", () => {
  const root = mkdtempSync(join(tmpdir(), "bindings-"));
  try {
    for (const path of [
      "infra/bindings/allow-list.json",
      "infra/terraform/modules/platform/services.json",
    ]) {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      cpSync(join(repo, path), join(root, path));
    }
    const write = (service, entrypoint) => {
      mkdirSync(join(root, "services", service), { recursive: true });
      writeFileSync(
        join(root, "services", service, "wrangler.jsonc"),
        JSON.stringify({
          name: `heydovo-${service}`,
          workers_dev: false,
          preview_urls: false,
          env: {
            staging: {
              workers_dev: false,
              preview_urls: false,
              services: [{ binding: "U", service: "heydovo-user-service-staging", entrypoint }],
            },
          },
        }),
      );
    };
    write("agent-orchestrator", "AuthSecurityProfileApi");
    let problems = checkRepository(root).join("\n");
    assert.match(problems, /may not bind user-service/);
    rmSync(join(root, "services", "agent-orchestrator"), { recursive: true, force: true });
    // api-gateway keeps its web entrypoint only, never auth-security's (D-096 item 9).
    write("api-gateway", "AuthSecurityProfileApi");
    problems = checkRepository(root).join("\n");
    assert.match(
      problems,
      /api-gateway may not bind user-service entrypoint AuthSecurityProfileApi/,
    );
    rmSync(join(root, "services", "api-gateway"), { recursive: true, force: true });
    // A binding with no entrypoint is refused for a guarded service.
    write("auth-security-service", undefined);
    problems = checkRepository(root).join("\n");
    assert.match(problems, /user-service/);
    // notification-service reads the address on its own entrypoint only (D-096 item 8).
    rmSync(join(root, "services", "auth-security-service"), { recursive: true, force: true });
    write("notification-service", "AuthSecurityProfileApi");
    problems = checkRepository(root).join("\n");
    assert.match(
      problems,
      /notification-service may not bind user-service entrypoint AuthSecurityProfileApi/,
    );
    rmSync(join(root, "services", "notification-service"), { recursive: true, force: true });
    write("notification-service", "NotificationEmailApi");
    assert.doesNotMatch(checkRepository(root).join("\n"), /user-service/);
    rmSync(join(root, "services", "notification-service"), { recursive: true, force: true });
    write("auth-security-service", "AuthSecurityProfileApi");
    problems = checkRepository(root).join("\n");
    assert.doesNotMatch(problems, /user-service/);
    const listFile = join(root, "infra/bindings/allow-list.json");
    const allow = JSON.parse(readFileSync(listFile, "utf8"));
    delete allow.guarded["user-service"];
    writeFileSync(listFile, JSON.stringify(allow));
    problems = checkRepository(root).join("\n");
    assert.match(problems, /user-service must stay guarded/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Wrangler overrides are found in any script, across continued lines", () => {
  withRepo(
    {
      ...service("user-service"),
      "scripts/deploy.sh": "pnpm exec wrangler deploy -c cfg/prod.jsonc\n",
    },
    fails(/scripts\/deploy.sh:1/),
  );
  withRepo(
    {
      ...service("user-service"),
      ".github/workflows/x.yml":
        "run: wrangler deploy \\\n  --name heydovo-wallet-payments-service-staging\n",
    },
    fails(/wrangler with another config/),
  );
  withRepo(
    {
      ...service("user-service"),
      "scripts/q.sh":
        "wrangler queues consumer add heydovo-staging-order-booking-service-from-wallet x\n",
    },
    fails(/queue consumer change/),
  );
  const ACTION = /wrangler-action/;
  const CONFIG = /wrangler with another config, name, route or domain/;
  const CODE = /Wrangler started from code/;
  const TOP = /deploy without --env/;
  const VARIABLE = /arguments in a variable/;
  const caught = [
    // wrangler-action: the flags sit on a line without the word wrangler
    [
      ".github/workflows/a.yml",
      "uses: cloudflare/wrangler-action@abc\n  command: deploy --config x\n",
      ACTION,
    ],
    // started from code: flags after a quote, a call wrapped over lines, npx, Python
    ["scripts/deploy.mjs", 'execFileSync("wrangler", ["deploy", "--config", "x.jsonc"]);\n', CODE],
    [
      "scripts/w.ts",
      'execFileSync(\n  "wrangler",\n  ["deploy", "--name", "heydovo-x"],\n);\n',
      CODE,
    ],
    ["scripts/g.mjs", 'spawnSync("npx", [\n  "wrangler",\n  "deploy",\n]);\n', CODE],
    ["scripts/x.tsx", 'execa("wrangler", ["deploy"]);\n', CODE],
    ["scripts/deploy.py", 'subprocess.run(args=["wrangler", "deploy"])\n', CODE],
    // an attached -c
    ["scripts/a.sh", "npx wrangler deploy --env staging -cx.jsonc\n", CONFIG],
    // arguments in a shell variable or a GitHub expression someone can choose
    ["scripts/b.sh", 'ARGS="--name heydovo-x"\nwrangler deploy --env staging $ARGS\n', VARIABLE],
    [
      ".github/workflows/i.yml",
      "run: wrangler deploy --env staging ${{ inputs.extra }}\n",
      VARIABLE,
    ],
    [".github/workflows/j.yml", "run: wrangler deploy --env ${{ inputs.target }}\n", VARIABLE],
    // a deploy of the top level: Terraform, an extensionless script, chains, -e elsewhere
    ["infra/terraform/x.tf", 'command = "wrangler deploy"\n', TOP],
    ["scripts/deploy", "#!/bin/sh\nnpx wrangler@4 deploy\n", TOP],
    ["scripts/c.sh", "wrangler deploy && wrangler deploy --env staging\n", TOP],
    ["scripts/d.sh", "wrangler deploy; echo --env x\n", TOP],
    ["scripts/h.sh", "wrangler deploy & wrangler deploy --env staging\n", TOP],
    ["scripts/k.sh", 'bash -e -c "wrangler deploy"\n', TOP],
    ["scripts/l.sh", "docker run -e CLOUDFLARE_API_TOKEN node npx wrangler deploy\n", TOP],
    // comments: a continued comment does not continue; a trailing comment is not an argument
    ["scripts/m.sh", "# note \\\nwrangler deploy\n", TOP],
    [".github/workflows/n.yml", "run: wrangler deploy # --env staging\n", TOP],
    // a route or domain given on the command line; the cert exemption does not cover a chain
    ["scripts/e.sh", "wrangler deploy --env staging --route evil.heydovo.com/*\n", CONFIG],
    ["scripts/f.sh", "wrangler deploy --env staging --domain pay.heydovo.com\n", CONFIG],
    ["scripts/o.sh", "wrangler cert list & wrangler deploy --env staging --name other\n", CONFIG],
    // escaped or substituted empty values, and a second --env (final review M2)
    ["services/x/package.json", '{"scripts":{"d":"wrangler deploy --env=\\"\\""}}\n', TOP],
    [".github/workflows/s.yml", 'run: "wrangler deploy --env \\"\\""\n', TOP],
    ["scripts/t.sh", 'wrangler deploy --env "``"\n', TOP],
    ["scripts/u.sh", 'wrangler deploy --env staging --env ""\n', TOP],
    // re-review: brackets in strings or comments, expressions after the array, bare flags
    [
      "services/x/test/i.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", "o]", "--dry-run=false", "--env", "p"]);\n',
      CODE,
    ],
    [
      "services/x/test/j.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o /* ] */, "--no-dry-run"]);\n',
      CODE,
    ],
    [
      "services/x/test/k.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o].concat("--dry-run=false"));\n',
      CODE,
    ],
    [
      "services/x/test/l.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o].slice(0, 1));\n',
      CODE,
    ],
    [
      "services/x/test/m.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o] && ["deploy", "--env", "p"]);\n',
      CODE,
    ],
    [
      "services/x/test/n.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o, flag]);\n',
      CODE,
    ],
    [
      "services/x/test/o.py",
      'subprocess.run(["wrangler", ["deploy", "--dry-run", "--outdir", o] + extra])\n',
      CODE,
    ],
    [
      "services/x/test/p.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", "--no-dry-run"]);\n',
      CODE,
    ],
    // final review: `--` ends the flags; comment-like lines that run code; a flag in a value
    ["scripts/y.sh", "pnpm exec wrangler deploy -- --env staging\n", TOP],
    ["services/x/test/q.ts", '/* note\n */ execFileSync("wrangler", ["deploy"]);\n', CODE],
    ["services/x/test/r.ts", 'const x = 2\n  * run("wrangler", ["deploy"]);\n', CODE],
    ["services/x/test/s.py", 'subprocess.run(\n    *[["wrangler", "deploy"]],\n)\n', CODE],
    [
      "services/x/test/t.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", real ? "--dry-run=false" : o]);\n',
      CODE,
    ],
    // a second env flag in other spellings (re-review M2)
    ["scripts/v.sh", 'wrangler deploy --env staging "--env="\n', TOP],
    ["scripts/w.sh", "wrangler deploy --env staging --e ''\n", TOP],
    ["scripts/x.sh", "wrangler deploy --env staging --no-env\n", TOP],
    // the packaging allowance turned into a real deploy (final review H1, H2, M1)
    [
      "services/x/test/a.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o, "--dry-run=false", "--env", "p"]);\n',
      CODE,
    ],
    [
      "services/x/test/b.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o, "--no-dry-run"]);\n',
      CODE,
    ],
    [
      "services/x/test/c.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o, ...extra]);\n',
      CODE,
    ],
    [
      "services/x/test/d.ts",
      'execFileSync("wrangler", real ? ["deploy", "--env", "p"] : ["deploy", "--dry-run", "--outdir", o]);\n',
      CODE,
    ],
    [
      "services/x/test/e.ts",
      'execFileSync("wrangler", args, { note: ["deploy", "--dry-run", "--outdir"] });\n',
      CODE,
    ],
    [
      "services/x/test/f.ts",
      'execFileSync("wrangler", ["deploy", "--env", "p"])\nexecFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o])\n',
      CODE,
    ],
    [
      "services/x/test/g.py",
      'subprocess.run(["wrangler", "deploy", "--env", "p"])\nx = ["deploy", "--dry-run", "--outdir"]\n',
      CODE,
    ],
    [
      "services/x/test/h.ts",
      'execSync("wrangler deploy") // "deploy", "--dry-run", "--outdir"\n',
      TOP,
    ],
    // an empty environment is the top level (step 17's review)
    ["scripts/p.sh", 'wrangler deploy --env=""\n', TOP],
    ["scripts/q.sh", "wrangler deploy --env ''\n", TOP],
    [".github/workflows/r.yml", 'run: wrangler deploy -e ""\n', TOP],
    // Wrangler from code by path, and packaging that is not a dry run (D-126 item 2)
    [
      "services/x/test/setup.ts",
      'execFileSync(\n  join(dir, "node_modules/.bin/wrangler"),\n  ["deploy", "--env", "staging"],\n);\n',
      CODE,
    ],
    [
      "services/x/test/setup.ts",
      'execFileSync(\n  join(dir, "node_modules/.bin/wrangler"),\n  ["deploy", "--outdir", out, "--config", c],\n);\n',
      CODE,
    ],
    [
      "services/x/test/setup.ts",
      'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", o]);\nexecFileSync("wrangler", ["deploy"]);\n',
      CODE,
    ],
  ];
  for (const [path, text, why] of caught) {
    withRepo({ ...service("user-service"), [path]: text }, (problems) =>
      assert.ok(
        problems.some((p) => p.startsWith(`${path}:`) && why.test(p)),
        `${path} not caught as ${why}: ${problems.join("; ")}`,
      ),
    );
  }
  withRepo(
    {
      ...service("user-service"),
      "services/user-service/package.json": JSON.stringify({
        scripts: {
          deploy: "wrangler deploy --env staging",
          typecheck: "wrangler types --include-runtime=false --check && tsc --noEmit",
          dev: "wrangler dev",
        },
        devDependencies: { wrangler: "4.165.0" },
      }),
      "scripts/ok.sh": 'sh -c "pnpm exec wrangler deploy -e staging"\n',
      "docs/notes.md": "Never run `wrangler deploy --config x`.\n",
      // comments run nothing; tool settings that name the package; a GitHub expression;
      // --name where it names a secret or a certificate
      ".github/workflows/w.yml":
        "# run wrangler deploy from the deploy workflow only\n" +
        "      - run: pnpm exec wrangler deploy --env staging --var VERSION:${{ github.sha }}\n",
      "scripts/n.ts": "// wrangler deploy happens in CI\n",
      "renovate.json": JSON.stringify({ packageRules: [{ matchPackageNames: ["wrangler"] }] }),
      "knip.json": JSON.stringify({ ignoreDependencies: ["wrangler", "x"] }),
      // the named exception (D-126 item 2): packaging a Worker for a real test, a dry run only
      "services/user-service/test/integration/setup.ts":
        'execFileSync(\n  join(dir, "node_modules/.bin/wrangler"),\n  [\n    "deploy",\n    "--dry-run",\n' +
        '    "--outdir",\n    out,\n    "--config",\n    join(root, "services/vendor-service/wrangler.jsonc"),\n  ],\n);\n' +
        'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", out]);\n', // one line, with another config and a template literal (final review L1)
      // one line naming the vendor-service config (final review L2)
      "services/user-service/test/integration/cfg.ts":
        'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", out, "--config", "../vendor-service/wrangler.jsonc"]);\n',
      "services/user-service/test/integration/note.py": '# run("wrangler", ["deploy"])\n',
      "services/user-service/test/integration/block.ts":
        '/*\n * run("wrangler", ["deploy"]) is how setup packages it\n */\n',
      // a comment that names the call (re-review L3)
      "services/user-service/test/integration/note.ts":
        '// run("wrangler", ["deploy"]) is how setup packages it\n',
      "services/user-service/test/integration/one.ts":
        'execFileSync("wrangler", ["deploy", "--dry-run", "--outdir", `${d}/o`, "--config", c]);\n',
      "scripts/s.sh":
        "wrangler secrets-store secret create 0123 --name OPENAI_API_KEY --scopes workers\n" +
        "wrangler cert upload certificate-authority --ca-cert ca.pem --name supabase-ca\n",
    },
    ok,
  );
});

test("in a git checkout, the scan reads git's list: new files yes, ignored build output no", () => {
  const root = mkdtempSync(join(tmpdir(), "bindings-git-"));
  try {
    execFileSync("git", ["init", "-q", root]);
    const write = (path, text) => {
      mkdirSync(join(root, dirname(path)), { recursive: true });
      writeFileSync(join(root, path), text);
    };
    write(".gitignore", "dist/\n");
    write("dist/out.sh", "wrangler deploy --config x\n");
    write("scripts/new.sh", "wrangler deploy --config x\n");
    const problems = checkWranglerOverrides(root).join("\n");
    assert.match(problems, /scripts\/new.sh:1/);
    assert.doesNotMatch(problems, /dist\/out.sh/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
