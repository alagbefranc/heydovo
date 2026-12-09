import { vendorServiceEvents } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import wranglerJsonc from "../wrangler.jsonc?raw";
import { INBOX_BINDINGS, routes } from "../src/publisher";

/**
 * The outbox publisher (packages/sdk, the house pattern; D-197): every event vendor-service writes
 * to `vendors.outbox` reaches the inbox of each consumer the contract names (`vendor.updated` with
 * the owner's membership reaches auth-security's), and never half-sent.
 */

const queue = () => ({ send: () => Promise.resolve() });

describe("the outbox publisher", () => {
  it("every event this service produces has a binding for each of its consumers", () => {
    for (const def of Object.values(vendorServiceEvents)) {
      for (const consumer of def.consumers) {
        expect(INBOX_BINDINGS, `${def.type} → ${consumer}`).toHaveProperty(consumer);
      }
    }
  });

  it("each binding is a producer in wrangler.jsonc, local and staging, on that consumer's inbox", () => {
    for (const [consumer, binding] of Object.entries(INBOX_BINDINGS)) {
      for (const env of ["local", "staging"]) {
        expect(wranglerJsonc, `${binding} (${env})`).toContain(
          `{ "binding": "${binding}", "queue": "heydovo-${env}-${consumer}" }`,
        );
      }
    }
  });

  it("routes each type to all its consumers' queues; one missing queue keeps the event", () => {
    const bindings = Object.fromEntries(Object.values(INBOX_BINDINGS).map((b) => [b, queue()]));
    const all = routes(bindings);
    for (const def of Object.values(vendorServiceEvents)) {
      expect(all[def.type], def.type).toHaveLength(def.consumers.length);
    }
    expect(all["vendor.updated"]).toContain(bindings["TO_AUTH_SECURITY"]);
    const { TO_AUTH_SECURITY: _gone, ...rest } = bindings;
    expect(routes(rest)["vendor.updated"]).toEqual([]);
    expect(routes(rest)["vendor.document_expiring"]).toHaveLength(2);
  });
});
