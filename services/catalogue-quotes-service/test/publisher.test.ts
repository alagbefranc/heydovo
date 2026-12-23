import { catalogueQuotesEvents, privacyEvents } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { describe, expect, it } from "vitest";

import wranglerText from "../wrangler.jsonc?raw";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { INBOX_BINDINGS, publishAndReport, routes } from "../src/publisher";
import { MINUTE, START } from "./helpers";

/**
 * The outbox publisher (packages/sdk, the house pattern; D-212): every event this service writes to
 * `catalogue.outbox` (its own, and the erasure answer) reaches the inbox of each consumer the
 * contract names, and never half-sent. Sent for real in test/integration.
 */

const PUBLISHED = [
  ...Object.values(catalogueQuotesEvents),
  privacyEvents["privacy.erasure_completed"],
];
const queue = () => ({ send: () => Promise.resolve() });
const everyQueue = () =>
  Object.fromEntries(Object.values(INBOX_BINDINGS).map((name) => [name, queue()]));

describe("the outbox publisher", () => {
  it("every event this service writes has a binding for each of its consumers, and no binding is spare", () => {
    const consumers = new Set(PUBLISHED.flatMap((def) => [...def.consumers]));
    expect(Object.keys(INBOX_BINDINGS).sort()).toEqual([...consumers].sort());
  });

  it("wrangler.jsonc binds exactly those producers, local and staging, each to its consumer's own inbox", () => {
    const json = wranglerText.replace(/^\s*\/\/.*$/gm, "").replace(/,(\s*[}\]])/g, "$1");
    interface Queues {
      queues: { producers?: { binding: string; queue: string }[] };
    }
    const config = JSON.parse(json) as Queues & { env: { staging: Queues } };
    for (const [at, queues] of [
      ["local", config.queues],
      ["staging", config.env.staging.queues],
    ] as const) {
      const bound = Object.fromEntries((queues.producers ?? []).map((p) => [p.binding, p.queue]));
      expect(bound, at).toEqual(
        Object.fromEntries(
          Object.entries(INBOX_BINDINGS).map(([consumer, name]) => [
            name,
            `heydovo-${at}-${consumer}`,
          ]),
        ),
      );
    }
  });

  it("routes each type to all its consumers' queues, and nothing this service does not write", () => {
    const bindings = everyQueue();
    const all = routes(bindings);
    expect(Object.keys(all).sort()).toEqual(PUBLISHED.map((def) => def.type).sort());
    for (const def of PUBLISHED) {
      expect(all[def.type], def.type).toEqual(
        def.consumers.map(
          (consumer) => bindings[INBOX_BINDINGS[consumer as keyof typeof INBOX_BINDINGS]],
        ),
      );
    }
  });

  it("one missing queue keeps the event whole in the outbox; the others still leave", () => {
    const { TO_NOTIFICATION: _gone, ...rest } = everyQueue();
    const some = routes(rest);
    expect(some["quote.requested"]).toEqual([]);
    expect(some["privacy.erasure_completed"]).toEqual([rest["TO_USER_SERVICE"]]);
    expect(some["stock.changed"]).toEqual([rest["TO_ANALYTICS"]]);
  });

  it("each run says how long the oldest event has waited, and warns outbox_stale past 15 minutes", async () => {
    let clock = START;
    const memory = createMemoryDb(() => clock);
    const lines: string[] = [];
    const log = createLogger({
      service: "catalogue-quotes-service",
      correlationId: uuidv7(),
      sink: (line) => lines.push(line),
    });
    const userId = uuidv7();
    const event = buildEnvelope(
      privacyEvents["privacy.erasure_completed"],
      {
        data: { userId, service: "catalogue-quotes-service" },
        actor: { kind: "system" },
        correlationId: uuidv7(),
        idempotencyKey: `erasure:catalogue-quotes-service:${userId}`,
      },
      () => clock,
    );
    await memory.db.transaction((tx) => memory.outbox.insert(tx, event));
    const { TO_USER_SERVICE, ...rest } = everyQueue();
    const run = async (bindings: Record<string, unknown>) => {
      await publishAndReport(memory.db, bindings, log, memory.outbox);
      return JSON.parse(lines.at(-1) ?? "{}") as Record<string, unknown>;
    };
    expect(await run(rest)).toMatchObject({
      level: "warn",
      message: "outbox_publish_failed",
      failed: 1,
      oldestMs: 0,
    });
    clock += 16 * MINUTE;
    expect(await run(rest)).toMatchObject({
      level: "warn",
      message: "outbox_stale",
      failed: 1,
      oldestMs: 16 * MINUTE,
    });
    clock += 5 * MINUTE;
    expect(await run({ ...rest, TO_USER_SERVICE })).toMatchObject({
      level: "info",
      message: "outbox_published",
      sent: 1,
      oldestMs: null,
    });
    expect(lines.join("\n")).not.toContain(userId);
  });
});
