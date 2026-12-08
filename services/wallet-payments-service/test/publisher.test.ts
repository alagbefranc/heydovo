import { privacyEvents, walletPaymentsEvents } from "@heydovo/contracts";
import type { EventDef } from "@heydovo/contracts";
import { EVENT_FIXTURES } from "@heydovo/contracts/fixtures";
import { buildEnvelope } from "@heydovo/sdk";
import { createMemoryDb } from "@heydovo/sdk/testing";
import { env } from "cloudflare:workers";
import { describe, expect, it, vi } from "vitest";

import wranglerText from "../wrangler.jsonc?raw";
import worker from "../src/index";
import { DAILY_CRON } from "../src/privacy";
import { uuidv7 } from "../src/lib/ids";
import { createLogger } from "../src/lib/logger";
import { INBOX_BINDINGS, LANE_BINDINGS, publish, routes } from "../src/publisher";

/**
 * The outbox publisher (src/publisher.ts): every event the wallet alone publishes goes to each
 * consumer's private lane `<receiver>-from-wallet` (D-058), the shared erasure answer to
 * user-service's ordinary inbox; nothing goes to a queue the contract does not name for it.
 */

const PUBLISHED = { ...walletPaymentsEvents, ...privacyEvents } as Record<string, EventDef>;
const OURS = Object.entries(PUBLISHED).filter(([, def]) =>
  (def.producers as readonly string[]).includes("wallet-payments-service"),
);
// Both maps have a user-service key (its lane and its inbox), so the names are listed, not merged.
const ALL_BINDINGS: readonly string[] = [
  ...Object.values(LANE_BINDINGS),
  ...Object.values(INBOX_BINDINGS),
];

const named = (name: string) => ({ name, send: () => Promise.resolve() });
const everyQueue = () =>
  Object.fromEntries(ALL_BINDINGS.map((binding) => [binding, named(binding)]));
const namesOf = (queues: readonly unknown[] | undefined) =>
  (queues ?? []).map((q) => (q as { name: string }).name);

const NOW = Date.UTC(2026, 11, 4, 12);
const envelopeOf = (type: string) => {
  const def = PUBLISHED[type];
  const data = EVENT_FIXTURES[type]?.valid[0];
  if (def === undefined || data === undefined) throw new Error(`no fixture for ${type}`);
  return buildEnvelope(
    def,
    { data, correlationId: uuidv7(), idempotencyKey: `t-${uuidv7()}`, actor: { kind: "system" } },
    () => NOW,
  );
};
const quiet = createLogger({
  service: "wallet-payments-service",
  correlationId: uuidv7(),
  sink: () => undefined,
});

describe("the publisher's routes (from the contracts, D-058)", () => {
  it("sends each wallet-only event to the private lane of every consumer the contract names", () => {
    const routed = routes(everyQueue());
    for (const [type, def] of OURS) {
      if (def.producers.length !== 1) continue;
      expect(namesOf(routed[type]), type).toEqual(
        def.consumers.map((consumer) => LANE_BINDINGS[consumer as keyof typeof LANE_BINDINGS]),
      );
    }
    expect(namesOf(routed["payment.succeeded"])).toEqual([
      "LANE_ORDER_BOOKING",
      "LANE_AGENT_ORCHESTRATOR",
    ]);
    expect(namesOf(routed["hold.created"])).toEqual(["LANE_ORDER_BOOKING", "LANE_ANALYTICS"]);
  });

  it("sends the shared erasure answer to user-service's ordinary inbox, never a lane", () => {
    expect(namesOf(routes(everyQueue())["privacy.erasure_completed"])).toEqual(["TO_USER_SERVICE"]);
  });

  it("routes exactly the events this service publishes, never to a queue the contract does not name", () => {
    const routed = routes(everyQueue());
    expect(Object.keys(routed).sort()).toEqual(OURS.map(([type]) => type).sort());
    const lanes = new Set<string>(Object.values(LANE_BINDINGS));
    for (const [type, def] of OURS) {
      const got = namesOf(routed[type]);
      expect(got, type).toHaveLength(def.consumers.length);
      // A wallet-only (lane-only) event never reaches an ordinary inbox, and a shared one never a lane.
      for (const name of got)
        expect(lanes.has(name), `${type} → ${name}`).toBe(def.producers.length === 1);
    }
    // Only receivers the contracts name have a lane binding (private-lanes.json follows the same table).
    const receivers = new Set(
      OURS.filter(([, d]) => d.producers.length === 1).flatMap(([, d]) => d.consumers),
    );
    expect(Object.keys(LANE_BINDINGS).sort()).toEqual([...receivers].sort());
  });

  it("keeps an event in the outbox when one of its consumers' queues is not bound", () => {
    const { LANE_AGENT_ORCHESTRATOR: _missing, ...rest } = everyQueue();
    const routed = routes(rest);
    expect(routed["payment.succeeded"]).toEqual([]);
    expect(namesOf(routed["hold.created"])).toEqual(["LANE_ORDER_BOOKING", "LANE_ANALYTICS"]);
    expect(routes({})["privacy.erasure_completed"]).toEqual([]);
  });
});

describe("publish (the outbox, flushed)", () => {
  const recording = () => {
    const sent: [string, string][] = [];
    let failing: string | undefined;
    const bindings = Object.fromEntries(
      ALL_BINDINGS.map((binding) => [
        binding,
        {
          send: (body: unknown) => {
            if (binding === failing) return Promise.reject(new Error("queue down"));
            sent.push([binding, (body as { type: string }).type]);
            return Promise.resolve();
          },
        },
      ]),
    );
    return { sent, bindings, fail: (binding: string | undefined) => (failing = binding) };
  };

  it("sends each event once, then deletes its row: a second run sends nothing", async () => {
    let now = NOW;
    const memory = createMemoryDb(() => now);
    for (const type of ["payment.succeeded", "hold.created", "privacy.erasure_completed"]) {
      await memory.db.transaction((tx) => memory.outbox.insert(tx, envelopeOf(type)));
    }
    const q = recording();
    expect(await publish(memory.db, q.bindings, quiet, memory.outbox)).toEqual({
      sent: 3,
      failed: 0,
    });
    expect(q.sent.sort()).toEqual(
      [
        ["LANE_ORDER_BOOKING", "payment.succeeded"],
        ["LANE_AGENT_ORCHESTRATOR", "payment.succeeded"],
        ["LANE_ORDER_BOOKING", "hold.created"],
        ["LANE_ANALYTICS", "hold.created"],
        ["TO_USER_SERVICE", "privacy.erasure_completed"],
      ].sort(),
    );
    expect(memory.rows()).toEqual([]);
    now += 120_000;
    expect(await publish(memory.db, q.bindings, quiet, memory.outbox)).toEqual({
      sent: 0,
      failed: 0,
    });
    expect(q.sent).toHaveLength(5);
  });

  it("keeps an unsent event with only an error code and sends it on a later run", async () => {
    let now = NOW;
    const memory = createMemoryDb(() => now);
    const event = envelopeOf("payment.succeeded");
    await memory.db.transaction((tx) => memory.outbox.insert(tx, event));
    const q = recording();
    q.fail("LANE_AGENT_ORCHESTRATOR");
    const warnings: string[] = [];
    const log = createLogger({
      service: "wallet-payments-service",
      correlationId: uuidv7(),
      sink: (line) => warnings.push(line),
    });
    expect(await publish(memory.db, q.bindings, log, memory.outbox)).toEqual({
      sent: 0,
      failed: 1,
    });
    const [kept] = memory.rows();
    expect(kept?.lastError).toBe("SEND_FAILED");
    expect(kept?.envelope.id).toBe(event.id);
    expect(warnings.join("\n")).toContain("outbox_publish_failed");
    expect(warnings.join("\n")).not.toContain(event.id);
    // Not due again until its backoff has passed; then sent.
    q.fail(undefined);
    expect(await publish(memory.db, q.bindings, quiet, memory.outbox)).toEqual({
      sent: 0,
      failed: 0,
    });
    now += 300_000;
    expect(await publish(memory.db, q.bindings, quiet, memory.outbox)).toEqual({
      sent: 1,
      failed: 0,
    });
    expect(memory.rows()).toEqual([]);
  });

  it("drains more than one batch in a run", async () => {
    const memory = createMemoryDb(() => NOW);
    for (let i = 0; i < 120; i++) {
      await memory.db.transaction((tx) => memory.outbox.insert(tx, envelopeOf("hold.released")));
    }
    const q = recording();
    expect(await publish(memory.db, q.bindings, quiet, memory.outbox)).toEqual({
      sent: 120,
      failed: 0,
    });
    expect(memory.rows()).toEqual([]);
  });
});

describe("the producer bindings (wrangler.jsonc)", () => {
  const producers = [
    ...wranglerText.matchAll(/\{\s*"binding": "([A-Z_]+)",\s*"queue": "([^"]+)",?\s*\}/g),
  ].map((m) => [m[1], m[2]]);

  it("bind each lane and inbox to its own queue, locally and on staging, and nothing else", () => {
    const expected = (envName: string) => [
      ...Object.entries(LANE_BINDINGS).map(([receiver, binding]) => [
        binding,
        `heydovo-${envName}-${receiver}-from-wallet`,
      ]),
      ...Object.entries(INBOX_BINDINGS).map(([receiver, binding]) => [
        binding,
        `heydovo-${envName}-${receiver}`,
      ]),
    ];
    const sort = (rows: (string | undefined)[][]) => rows.map((r) => r.join(" ")).sort();
    expect(sort(producers)).toEqual(sort([...expected("local"), ...expected("staging")]));
  });

  it("are present in the Worker's environment", () => {
    for (const binding of ALL_BINDINGS) expect(binding in env, binding).toBe(true);
  });

  it("run the publisher every minute and keep the daily job on its own cron, locally and on staging", () => {
    const crons = [...wranglerText.matchAll(/"crons": (\[[^\]]*\])/g)].map((m) => m[1]);
    expect(crons).toEqual([
      JSON.stringify(["* * * * *", DAILY_CRON]).replaceAll(",", ", "),
      JSON.stringify(["* * * * *", DAILY_CRON]).replaceAll(",", ", "),
    ]);
  });
});

describe("the cron (src/index.ts `scheduled`; no database in these tests)", () => {
  const run = async (cron: string) => {
    const lines: string[] = [];
    const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    try {
      const controller = { cron, scheduledTime: NOW, noRetry: () => undefined };
      const outcome = await worker
        .scheduled(controller as unknown as ScheduledController, env)
        .then(
          () => "resolved",
          () => "rejected",
        );
      return { outcome, lines: lines.join("\n") };
    } finally {
      spy.mockRestore();
    }
  };

  it("every minute only publishes; a failed publish is logged, never thrown", async () => {
    const { outcome, lines } = await run("* * * * *");
    expect(outcome).toBe("resolved");
    expect(lines).toContain("outbox_publish_failed");
  });

  it("every minute the lapse alert runs too (D-165), each step on its own: a failure is logged and the next still runs", async () => {
    const { outcome, lines } = await run("* * * * *");
    expect(outcome).toBe("resolved");
    const sweep = lines.indexOf("link_sweep_failed");
    const alert = lines.indexOf("lapse_alert_failed");
    const publish = lines.indexOf("outbox_publish_failed");
    expect(sweep).toBeGreaterThanOrEqual(0);
    expect(alert).toBeGreaterThan(sweep);
    expect(publish).toBeGreaterThan(alert);
    // The backstop failing is an error for ops (review M2), the sweep's a warning as before.
    expect(lines).toContain('"level":"error","message":"lapse_alert_failed"');
    expect(lines).toContain('"level":"warn","message":"link_sweep_failed"');
  });

  it("at DAILY_CRON runs the daily job first (it fails here, with no database), then publishes", async () => {
    const { outcome, lines } = await run(DAILY_CRON);
    expect(outcome).toBe("rejected");
    expect(lines).toContain("outbox_publish_failed");
  });
});
