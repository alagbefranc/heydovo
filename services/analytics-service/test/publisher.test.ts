import { ALL_EVENTS, privacyEvents } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import type { OutboxStore } from "@heydovo/sdk";
import { describe, expect, it } from "vitest";

import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { publishAndReport, STALE_AFTER_MS } from "../src/publisher";

const answer = (): Envelope =>
  buildEnvelope(privacyEvents["privacy.erasure_completed"], {
    data: { userId: uuidv7(), service: "analytics-service" },
    actor: { kind: "system" },
    correlationId: uuidv7(),
    idempotencyKey: `erasure_completed:${uuidv7()}`,
  });

function outbox(rows: Envelope[], oldest: number | null = null) {
  const removed: string[] = [];
  const kept: { ids: readonly string[]; code: string }[] = [];
  const store: OutboxStore = {
    insert: () => Promise.resolve(),
    claim: () =>
      Promise.resolve(rows.map((envelope) => ({ id: envelope.id, envelope, attempts: 1 }))),
    release: () => Promise.resolve(),
    remove: (_tx, ids) => (removed.push(...ids), Promise.resolve()),
    retryLater: (_tx, ids, _delay, code) => (kept.push({ ids, code }), Promise.resolve()),
    oldestPendingAgeMs: () => Promise.resolve(oldest),
  };
  return { store, removed, kept };
}

const db = {
  transaction: <T>(fn: (tx: { query: () => Promise<[]> }) => Promise<T>) =>
    fn({ query: () => Promise.resolve([]) }),
};

function logger() {
  const lines: Record<string, unknown>[] = [];
  return {
    lines,
    log: createLogger({
      service: "test",
      correlationId: uuidv7(),
      sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
    }),
  };
}

describe("the outbox publisher", () => {
  it("publishes the one event the contracts let this service send, to its one consumer", () => {
    const produced = ALL_EVENTS.filter((def) =>
      (def.producers as readonly string[]).includes("analytics-service"),
    );
    expect(produced.map((def) => [def.type, def.consumers])).toEqual([
      ["privacy.erasure_completed", ["user-service"]],
    ]);
  });

  it("sends an erasure answer to user-service's inbox, then deletes its row", async () => {
    const envelope = answer();
    const { store, removed } = outbox([envelope]);
    const sent: unknown[] = [];
    const { log, lines } = logger();
    const queue = { send: (body: unknown) => (sent.push(body), Promise.resolve()) };
    expect(await publishAndReport(db, { TO_USER_SERVICE: queue }, log, store)).toEqual({
      sent: 1,
      failed: 0,
    });
    expect(sent).toEqual([envelope]);
    expect(removed).toEqual([envelope.id]);
    expect(lines[0]).toMatchObject({ level: "info", message: "outbox_published", sent: 1 });
  });

  it("keeps the row when user-service's queue is not bound, and says so without its content", async () => {
    const envelope = answer();
    const { store, removed, kept } = outbox([envelope]);
    const { log, lines } = logger();
    await publishAndReport(db, {}, log, store);
    expect(removed).toEqual([]);
    expect(kept).toEqual([{ ids: [envelope.id], code: "NO_ROUTE" }]);
    expect(lines[0]).toMatchObject({ level: "warn", message: "outbox_publish_failed", failed: 1 });
    expect(JSON.stringify(lines)).not.toContain((envelope.data as { userId: string }).userId);
  });

  it("warns when an answer has waited too long", async () => {
    const { log, lines } = logger();
    await publishAndReport(db, {}, log, outbox([], STALE_AFTER_MS + 1).store);
    expect(lines[0]).toMatchObject({ level: "warn", message: "outbox_stale" });
  });
});
