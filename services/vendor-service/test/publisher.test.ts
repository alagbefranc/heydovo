import { vendorServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import { INBOX_BINDINGS, routes } from "../src/publisher";

/**
 * The outbox publisher (packages/sdk, the house pattern; D-197): every event vendor-service writes
 * to `vendors.outbox` reaches the inbox of each consumer the contract names, and never half-sent.
 * auth-security takes them only on vendor-service's private lane (D-197 item 5), which only this
 * service may send to: never its shared inbox, where any service could forge a membership.
 */

/** The queue each consumer receives vendor-service's events on. */
const queueOf = (env: string, consumer: string) =>
  consumer === "auth-security-service"
    ? `heydovo-${env}-auth-security-service-from-vendor`
    : `heydovo-${env}-${consumer}`;

const queue = () => ({ send: () => Promise.resolve() });

describe("the outbox publisher", () => {
  it("every event this service produces has a binding for each of its consumers", () => {
    for (const def of Object.values(vendorServiceEvents)) {
      for (const consumer of def.consumers) {
        expect(INBOX_BINDINGS, `${def.type} → ${consumer}`).toHaveProperty(consumer);
      }
    }
  });

  it("each binding is a producer in wrangler.jsonc, local and staging, on that consumer's queue", () => {
    const compact = wranglerJsonc.replace(/\s+/g, "").replace(/,([}\]])/g, "$1");
    for (const [consumer, binding] of Object.entries(INBOX_BINDINGS)) {
      for (const env of ["local", "staging"]) {
        expect(compact, `${binding} (${env})`).toContain(
          `{"binding":"${binding}","queue":"${queueOf(env, consumer)}"}`,
        );
      }
    }
    expect(INBOX_BINDINGS["auth-security-service"]).toBe("LANE_AUTH_SECURITY");
    for (const env of ["local", "staging"]) {
      expect(compact).not.toContain(`"queue":"heydovo-${env}-auth-security-service"}`);
    }
  });

  it("routes each type to all its consumers' queues; one missing queue keeps the event", () => {
    const bindings = Object.fromEntries(Object.values(INBOX_BINDINGS).map((b) => [b, queue()]));
    const all = routes(bindings);
    for (const def of Object.values(vendorServiceEvents)) {
      expect(all[def.type], def.type).toHaveLength(def.consumers.length);
    }
    expect(all["vendor.updated"]).toContain(bindings["LANE_AUTH_SECURITY"]);
    const { LANE_AUTH_SECURITY: _gone, ...rest } = bindings;
    expect(routes(rest)["vendor.updated"]).toEqual([]);
    expect(routes(rest)["vendor.document_expiring"]).toHaveLength(2);
  });
});
