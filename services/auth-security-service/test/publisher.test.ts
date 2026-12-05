import { authSecurityEvents } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";

import { LANE_BINDINGS, routes } from "../src/publisher";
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

  it("binds every lane, locally and in staging, and nothing to an inbox (wrangler.jsonc)", () => {
    const rows = [...wranglerText.matchAll(/"binding": "(LANE_[A-Z_]+)",\s*"queue": "([^"]+)"/g)];
    const expected = (envName: string) =>
      Object.entries(LANE_BINDINGS).map(([service, binding]) => [
        binding,
        `heydovo-${envName}-${service}-from-auth-security`,
      ]);
    expect(rows.map((m) => [m[1], m[2]])).toEqual([...expected("local"), ...expected("staging")]);
    // No other queue: no inbox, no dead-letter queue.
    expect([...wranglerText.matchAll(/"queue": "/g)]).toHaveLength(rows.length);
    const routed = routes(env as unknown as Record<string, unknown>);
    for (const [type, def] of Object.entries(authSecurityEvents)) {
      expect(routed[type], type).toHaveLength(def.consumers.length);
    }
  });
});
