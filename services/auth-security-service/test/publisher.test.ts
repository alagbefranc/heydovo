import { authSecurityEvents } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { LANE_BINDINGS, routes } from "../src/publisher";
import workflowText from "../../../.github/workflows/deploy-staging.yml?raw";
import wranglerText from "../wrangler.jsonc?raw";

/**
 * The outbox publisher's routes (D-057, D-058): every event only this service publishes goes to
 * each consumer's private lane `<consumer>-from-auth-security`, never an inbox.
 */
describe("the publisher's routes (from the contracts)", () => {
  const queue = (name: string) => ({ name, send: () => Promise.resolve() });
  const all = Object.fromEntries(Object.values(LANE_BINDINGS).map((b) => [b, queue(b)]));
  const names = (bound: ReturnType<typeof routes>, type: string) =>
    (bound[type] as unknown as { name: string }[]).map((q) => q.name);

  it("sends each event to every consumer's lane, and keeps it when one is missing", () => {
    const bound = routes(all);
    expect(names(bound, "pin.verified")).toEqual(["LANE_ORDER_BOOKING"]);
    expect(names(bound, "security.block_set")).toEqual([
      "LANE_USER_SERVICE",
      "LANE_AGENT_ORCHESTRATOR",
      "LANE_ADMIN",
      "LANE_NOTIFICATION",
      "LANE_WALLET",
    ]);
    expect(Object.keys(bound).sort()).toEqual(Object.keys(authSecurityEvents).sort());
    for (const [type, def] of Object.entries(authSecurityEvents)) {
      // Lane-only: this service is each event's only producer (D-058).
      expect(def.producers, type).toEqual(["auth-security-service"]);
      expect(bound[type], type).toHaveLength(def.consumers.length);
    }
    const { LANE_ADMIN: _, ...noAdmin } = all;
    expect(routes(noAdmin)["pin.locked"]).toEqual([]);
    expect(routes(noAdmin)["pin.verified"]).toHaveLength(1);
  });

  it("sends the wallet a freeze and nothing else (D-152 amendment, D-164)", () => {
    // The wallet's queue takes only security.block_set from its lane and retries anything else
    // into its dead-letter queue, so no other event may reach LANE_WALLET.
    expect(LANE_BINDINGS["wallet-payments-service"]).toBe("LANE_WALLET");
    const bound = routes(all);
    const toWallet = Object.keys(bound).filter((type) =>
      names(bound, type).includes("LANE_WALLET"),
    );
    expect(toWallet).toEqual(["security.block_set"]);
    // Without the wallet's lane bound, a freeze stays in the outbox for every consumer (never
    // half-sent), while events the wallet does not receive still leave.
    const { LANE_WALLET: _, ...noWallet } = all;
    expect(routes(noWallet)["security.block_set"]).toEqual([]);
    expect(routes(noWallet)["security.block_lifted"]).toHaveLength(4);
    expect(routes(noWallet)["pin.verified"]).toEqual(routes(all)["pin.verified"]);
  });

  it("binds every lane, locally and in staging, and produces to no inbox (wrangler.jsonc)", () => {
    const rows = [...wranglerText.matchAll(/"binding": "(LANE_[A-Z_]+)",\s*"queue": "([^"]+)"/g)];
    const expected = (envName: string) =>
      Object.entries(LANE_BINDINGS).map(([service, binding]) => [
        binding,
        `heydovo-${envName}-${service}-from-auth-security`,
      ]);
    expect(rows.map((m) => [m[1], m[2]])).toEqual([...expected("local"), ...expected("staging")]);
    // No other queue but our own inbox and vendor-service's lane to us, consumed (D-197;
    // test/vendor-sync.test.ts): never a producer on an inbox.
    const inboxes = [
      ...wranglerText.matchAll(
        /"queue": "heydovo-(local|staging)-auth-security-service(-from-vendor)?"/g,
      ),
    ];
    expect(inboxes).toHaveLength(4);
    expect([...wranglerText.matchAll(/"queue": "/g)]).toHaveLength(rows.length + inboxes.length);
    const routed = routes(env as unknown as Record<string, unknown>);
    for (const [type, def] of Object.entries(authSecurityEvents)) {
      expect(routed[type], type).toHaveLength(def.consumers.length);
    }
  });

  it("deploys to staging with Wrangler's resource creation off, so a missing lane fails the deploy (deploy-staging.yml)", () => {
    // Wrangler 4.165 creates a missing producer queue on deploy unless `--experimental-provision`
    // is false: deployed before Terraform's apply, this Worker would make its lanes outside
    // Terraform (default retention, then a failed apply). Every staging deploy carries the flag.
    // Each deploy step's command (matched by its arguments: scripts/check-bindings.mjs reads any
    // line that names the tool with its deploy command as a call to it).
    const deploys = [...workflowText.matchAll(/^\s*run: .*\bdeploy (--env staging\b.*)$/gm)].map(
      (m) => m[1]?.trim(),
    );
    expect(deploys.length).toBeGreaterThanOrEqual(16);
    for (const args of deploys) {
      expect(args).toBe("--env staging --experimental-provision=false");
    }
  });
});
