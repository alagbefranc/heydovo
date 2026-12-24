import { agentOrchestratorEvents } from "@heydovo/contracts";
import { writeEvent } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import handler from "../src/index";
import { uuidv7 } from "../src/lib/ids";
import { LEASE_MS, outbox, publish, RETENTION_CRON } from "../src/publisher";
import wranglerText from "../wrangler.jsonc?raw";

/**
 * The outbox is published every minute (docs/SYSTEM_DESIGN.md point 18): a `handoff.requested`
 * whose first send failed no longer waits for the daily job. The claim itself (`for update skip
 * locked`, a lease) is packages/sdk's; test/integration proves it on Postgres.
 */

const worker = handler as unknown as {
  scheduled: (controller: ScheduledController, env: Env) => Promise<void>;
};
const T0 = Date.parse("2026-12-20T15:00:00Z");
const MINUTE = 60_000;

const handoff = (tx: SqlTx, store: Parameters<typeof writeEvent>[1]) =>
  writeEvent(tx, store, agentOrchestratorEvents["handoff.requested"], {
    data: { userId: uuidv7(), conversationId: uuidv7(), reason: "user_asked" },
    actor: { kind: "agent" },
    correlationId: uuidv7(),
    idempotencyKey: `test-${uuidv7()}`,
  });

/** The queues this event goes to, as fakes: `ids` of what arrived; `gate` holds a send open. */
function queues(gate?: Promise<void>) {
  const ids: string[] = [];
  const bindings = {
    TO_ADMIN: {
      send: async (body: unknown) => {
        await gate;
        ids.push((body as { id: string }).id);
      },
    },
    TO_NOTIFICATION: { send: () => Promise.resolve() },
  };
  return { ids, bindings };
}

describe("the crons (wrangler.jsonc)", () => {
  it("every minute and once a day, locally and on staging", () => {
    const crons = [...wranglerText.matchAll(/"crons": (\[[^\]]*\])/g)].map((m) => m[1]);
    const expected = `["* * * * *", "${RETENTION_CRON}"]`;
    expect(crons).toEqual([expected, expected]);
  });

  const run = async (cron: string) => {
    const lines: Record<string, unknown>[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(JSON.parse(String(line)) as Record<string, unknown>);
    });
    try {
      const controller = { cron, scheduledTime: T0, noRetry: () => undefined };
      const outcome = await worker.scheduled(controller, env).then(
        () => "resolved",
        () => "rejected",
      );
      return {
        outcome,
        messages: lines.map((l) => `${String(l["level"])} ${String(l["message"])}`),
      };
    } finally {
      spy.mockRestore();
    }
  };

  it("every minute only publishes: with no database that is one error in the log, and no retention", async () => {
    expect(await run("* * * * *")).toEqual({
      outcome: "resolved",
      messages: ["error outbox_publish_failed"],
    });
  });

  it("once a day only cleans up: with no database it fails as a run, and publishes nothing", async () => {
    expect(await run(RETENTION_CRON)).toEqual({ outcome: "rejected", messages: [] });
  });
});

describe("publish", () => {
  it("with nothing waiting is one query", async () => {
    const statements: string[] = [];
    const db: SqlDb = {
      transaction: (fn) =>
        fn({
          query: (text) => {
            statements.push(text);
            return Promise.resolve([]);
          },
        }),
    };
    expect(await publish(db, queues().bindings)).toEqual({ sent: 0, failed: 0 });
    expect(statements).toHaveLength(1);
    expect(statements[0]).toMatch(/^update agent\.outbox set claimed_until/);
    expect(statements[0]).toContain("for update skip locked");
    // The store publish uses by default is this one.
    expect(outbox).toBeDefined();
  });

  it("a run that is slow for minutes keeps its rows: the runs after it send nothing twice", async () => {
    let now = T0;
    const memory = createMemoryDb(() => now);
    const event = await memory.db.transaction((tx) => handoff(tx, memory.outbox));
    let open: () => void = () => undefined;
    const slow = queues(new Promise<void>((resolve) => (open = resolve)));
    const first = publish(memory.db, slow.bindings, memory.outbox);
    await Promise.resolve();
    const later = queues();
    // Every minute until just before the platform would have ended the first run (15 minutes).
    for (now = T0 + MINUTE; now < T0 + 15 * MINUTE; now += MINUTE) {
      expect(await publish(memory.db, later.bindings, memory.outbox)).toEqual({
        sent: 0,
        failed: 0,
      });
    }
    open();
    expect(await first).toEqual({ sent: 1, failed: 0 });
    expect(slow.ids).toEqual([event.id]);
    expect(later.ids).toEqual([]);
    expect(memory.rows()).toEqual([]);
  });

  it("holds its rows for the longest a run can live (15 minutes); a run that died loses none", async () => {
    expect(LEASE_MS).toBe(15 * MINUTE);
    let now = T0;
    const memory = createMemoryDb(() => now);
    const event = await memory.db.transaction((tx) => handoff(tx, memory.outbox));
    // Claimed by a run that never came back.
    void publish(memory.db, queues(new Promise(() => undefined)).bindings, memory.outbox);
    await Promise.resolve();
    now = T0 + LEASE_MS + 1;
    const next = queues();
    expect(await publish(memory.db, next.bindings, memory.outbox)).toEqual({ sent: 1, failed: 0 });
    expect(next.ids).toEqual([event.id]);
  });

  it("a queue that refuses puts the row back for a later minute, never for the next day", async () => {
    let now = T0;
    const memory = createMemoryDb(() => now);
    const event = await memory.db.transaction((tx) => handoff(tx, memory.outbox));
    const down = {
      TO_ADMIN: { send: () => Promise.reject(new Error("down")) },
      TO_NOTIFICATION: { send: () => Promise.resolve() },
    };
    expect(await publish(memory.db, down, memory.outbox)).toEqual({ sent: 0, failed: 1 });
    now = T0 + MINUTE;
    const up = queues();
    expect(await publish(memory.db, up.bindings, memory.outbox)).toEqual({ sent: 1, failed: 0 });
    expect(up.ids).toEqual([event.id]);
  });
});
