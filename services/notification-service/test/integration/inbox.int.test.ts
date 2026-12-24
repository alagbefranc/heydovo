import { ALL_EVENTS, EVENTS } from "@heydovo/contracts";
import { EVENT_FIXTURES } from "@heydovo/contracts/fixtures";
import {
  createExecutionContext,
  createMessageBatch,
  getQueueResult,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";

import wranglerJsonc from "../../wrangler.jsonc?raw";
import type { ActionTokens, AlertRecipients } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import worker from "../../src/index";
import { misplaced } from "../../src/lanes";
import { uuidv7 } from "../../src/lib/ids";
import { DELIVERIES } from "../../src/queue";
import type { Store, Tx } from "../../src/store";
import { DAY, envelope, MINUTE } from "../helpers";
import {
  count,
  deliver,
  INBOX,
  orderConfirmed,
  realDeps,
  seedVendor,
  sql,
  testEnv,
} from "./support";

/**
 * The inbox on real dependencies: nobody gets the same message twice, and nothing old reaches
 * anybody. First through the real local queue, its consumer and dead-letter queue as wrangler.jsonc
 * has them, with user-service's real Worker reading our answer; then the cases a queue makes only
 * by chance (two deliveries at once, a Worker stopped half way), made on purpose on the real
 * Postgres. auth-security is a labelled stand-in (test/integration/support.ts).
 */

const bindings = testEnv as unknown as { INBOX: Queue; SINK: Fetcher };
const DLQ = `${INBOX}-dlq`;

/** Queues deliver in batches, about a second apart here. */
const WAIT = { timeout: 30_000, interval: 200 };
const eventually = <T>(check: () => Promise<T>) => vi.waitFor(check, WAIT);
const arrived = async () =>
  (await bindings.SINK.fetch("http://sink/")).json<
    { queue: string; body: { id?: string; type?: string } }[]
  >();
/** As it comes off a queue: plain JSON. */
const wire = <T>(event: T): T => JSON.parse(JSON.stringify(event)) as T;

const consent = (userId: string, granted: boolean, at = Date.now()) =>
  envelope(
    EVENTS["consent.changed"],
    { userId, kind: "marketing_casl", granted, version: "2026-12" },
    at,
  );
const closing = (userId: string, at = Date.now()) =>
  envelope(
    EVENTS["user.closed"],
    {
      userId,
      mode: "delete",
      closedAt: new Date(at).toISOString(),
      erasureDueAt: new Date(at + 30 * DAY).toISOString(),
    },
    at,
  );
const accepted = (orderId: string, vendorId = uuidv7(), at = Date.now()) =>
  envelope(EVENTS["order.accepted"], { orderId, ref: "D4821", vendorId }, at);
const orderOf = (event: { data: unknown }) => (event.data as { orderId: string }).orderId;

/** The texts waiting for one order, by template (the outbox; nothing publishes in these tests). */
const texts = async (template: string, eventId: string) =>
  sql(
    `select envelope->'data'->>'toE164' as phone, envelope->'data'->'buttons'->0->>'id' as button
       from notify.outbox where type = 'message.send' and envelope->'data'->>'templateKey' = $1
        and envelope->>'idempotencyKey' like $2`,
    [template, `%${eventId}%`],
  );

afterEach(async () => {
  await sql("delete from notify.outbox");
});

describe("the inbox, a real queue", () => {
  it("a closing that comes twice erases once, and user-service hears it once", async () => {
    const userId = uuidv7();
    const requestId = uuidv7();
    await sql(
      `insert into users.users (id, status, closed_at, close_mode)
       values ($1, 'closed', now(), 'delete')`,
      [userId],
    );
    await sql(
      `insert into users.privacy_requests (id, user_id, kind, mode, due_at)
       values ($1, $2, 'delete', 'delete', now() + interval '29 days')`,
      [requestId, userId],
    );
    const given = wire(consent(userId, true));
    await bindings.INBOX.sendBatch([{ body: given }, { body: given }]);
    await eventually(async () => {
      expect(await count("notify.marketing_consents", "user_id = $1 and granted", [userId])).toBe(
        1,
      );
    });
    const closed = wire(closing(userId));
    await bindings.INBOX.sendBatch([{ body: closed }, { body: closed }]);
    const answers = () =>
      sql("select service from users.erasure_answers where request_id = $1", [requestId]);
    await eventually(async () => {
      expect(await answers()).toEqual([{ service: "notification-service" }]);
    });
    expect(await count("notify.marketing_consents", "user_id = $1", [userId])).toBe(0);
    expect(await count("notify.tombstones", "ref_id = $1", [userId])).toBe(1);
    // The second one, and a consent that comes after the closing, change nothing.
    await bindings.INBOX.send(wire(consent(userId, true)));
    const marker = uuidv7();
    await bindings.INBOX.send(wire(accepted(marker)));
    await eventually(async () => {
      expect(await count("notify.tombstones", "ref_id = $1", [marker])).toBe(1);
    });
    expect(await count("notify.marketing_consents", "user_id = $1", [userId])).toBe(0);
    expect(await answers()).toHaveLength(1);
  });

  it("a forged lane-only event, a malformed one and one not meant for us end in the dead-letter queue; one we do not act on does not", async () => {
    const forged = wire(envelope(EVENTS["pin.reset"], { userId: uuidv7() }, Date.now()));
    const malformed = { ...wire(closing(uuidv7())), data: { userId: "not-an-id" } };
    const elsewhere = { id: uuidv7(), type: "no.such.event" };
    const delivered = EVENT_FIXTURES["message.delivered"]?.valid[0];
    const unhandled = wire(envelope(EVENTS["message.delivered"], delivered as never, Date.now()));
    for (const body of [forged, malformed, elsewhere, unhandled]) await bindings.INBOX.send(body);
    await eventually(async () => {
      const dead = (await arrived())
        .filter(({ queue }) => queue === DLQ)
        .map(({ body }) => body.id);
      expect(dead).toEqual(expect.arrayContaining([forged.id, malformed.id, elsewhere.id]));
    });
    expect((await arrived()).some(({ body }) => body.id === unhandled.id)).toBe(false);
    expect(
      await count("notify.processed_events", "event_id = any($1)", [[forged.id, malformed.id]]),
    ).toBe(0);
  });

  it("a backlog of four days: no text to anybody, though the alerts are on; what must be recorded is", async () => {
    const v = await seedVendor();
    const at = Date.now() - 4 * DAY;
    const people = Array.from({ length: 10 }, () => uuidv7());
    const orders = Array.from({ length: 10 }, () => {
      const event = orderConfirmed(v.here, v.vendorId);
      const acceptDeadline = new Date(at + 10 * MINUTE).toISOString();
      return wire({
        ...event,
        occurredAt: new Date(at).toISOString(),
        data: { ...event.data, acceptDeadline },
      });
    });
    const backlog = [
      ...orders,
      ...people.map((userId) => wire(consent(userId, true, at))),
      ...orders.map((o) => wire(accepted(orderOf(o), v.vendorId, at))),
      // Out of order: the later choice first in the queue's hands.
      ...people.map((userId) => wire(consent(userId, false, at + MINUTE))),
    ].reverse();
    for (const body of backlog) await bindings.INBOX.send(body);
    await eventually(async () => {
      expect(
        await count("notify.processed_events", "event_id = any($1)", [
          backlog.filter((e) => e.type !== "order.confirmed").map((e) => e.id),
        ]),
      ).toBe(30);
      expect(
        await count("notify.marketing_consents", "user_id = any($1) and not granted", [people]),
      ).toBe(10);
    });
    expect(await count("notify.vendor_alerts", "vendor_id = $1", [v.vendorId])).toBe(0);
    expect(await count("notify.outbox", "true", [])).toBe(0);
    expect(
      await count("notify.notification_log", "recipient_id = any($1)", [[v.owner, v.manager]]),
    ).toBe(0);
    expect((await arrived()).filter(({ body }) => body.type === "message.send")).toEqual([]);
  });
});

describe("as staging is configured: what goes out to a person is nothing", () => {
  it("every kind of event that can arrive, today's and four days old, each twice", async () => {
    const vars = (JSON.parse(stripComments(wranglerJsonc)) as Wrangler).env.staging.vars;
    expect(vars).toEqual({
      SERVICE_NAME: "notification-service",
      ENVIRONMENT: "staging",
      LOG_LEVEL: "info",
      NEW_ORDER_ALERTS: "off",
    });
    // Only what staging has: its variables, database, Email Service and peers, none of the tests'
    // own bindings. Without queues, whatever would leave stays in the outbox, where this test can
    // see it.
    const { HYPERDRIVE, EMAIL, USER_SERVICE, VENDOR_SERVICE } = testEnv;
    const bound = { HYPERDRIVE, EMAIL, USER_SERVICE, VENDOR_SERVICE };
    const staging = { ...bound, ...vars, LOG_LEVEL: "error" };
    const kept = async () => [
      await count("notify.notification_log", "true", []),
      await count("notify.vendor_alerts", "true", []),
    ];
    const before = await kept();
    const events = ALL_EVENTS.filter((def) => misplaced(INBOX, { type: def.type }) === undefined);
    expect(events.length).toBeGreaterThan(30);
    const bodies = events.flatMap((def) =>
      (EVENT_FIXTURES[def.type]?.valid ?? []).flatMap((data) =>
        [0, 4 * DAY].map((age) => wire(envelope(def, data as never, Date.now() - age))),
      ),
    );
    for (const pass of [1, 2]) {
      const batch = createMessageBatch(
        INBOX,
        bodies.map((body) => ({ id: uuidv7(), timestamp: new Date(), attempts: pass, body })),
      );
      const ctx = createExecutionContext();
      await worker.queue(batch, staging as never, ctx);
      await waitOnExecutionContext(ctx);
      const result = await getQueueResult(batch, ctx);
      expect(result.explicitAcks).toHaveLength(bodies.length);
    }
    expect(await sql("select distinct type from notify.outbox")).toEqual([
      { type: "privacy.erasure_completed" },
    ]);
    expect(await kept()).toEqual(before);
  });
});

describe("the alert on the real database: no alert twice, none missed", () => {
  /** auth-security's stand-in, answering only when told to. */
  function slowTokens() {
    let answer = () => undefined as unknown;
    const told = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let asked = 0;
    const actions: ActionTokens = {
      issue: async () => {
        asked += 1;
        const token = `slow${String(asked)}${uuidv7().replaceAll("-", "")}`;
        await told;
        return { buttonToken: token };
      },
    };
    return { actions, answer: () => answer(), asked: () => asked };
  }

  it("once per person, however often it comes: two at once, then again as after a crash before the acknowledgement", async () => {
    const v = await seedVendor();
    const event = wire(orderConfirmed(v.here, v.vendorId));
    const { deps, issued } = realDeps({});
    // Two Workers: each its own handlers.
    const both = await Promise.all([1, 2].map(() => createHandlers(deps).handleEvent(event)));
    expect(both).toContain("processed");
    expect(both.filter((outcome) => outcome === "processed")).toHaveLength(1);
    // Committed, then stopped before the queue heard of it: the queue sends the same event again.
    await expect(createHandlers(deps).handleEvent(event)).resolves.toBe("duplicate");
    const sent = await texts("vendor.new_order", event.id);
    expect(new Set(sent.map((t) => t["phone"])).size).toBe(2);
    expect(sent).toHaveLength(2);
    expect(issued).toHaveLength(2);
    expect(
      await sql(
        `select status, count(*)::int as n from notify.notification_log
          where idempotency_key like $1 group by status`,
        [`vendor.new_order:${orderOf(event)}:%`],
      ),
    ).toEqual([{ status: "queued", n: 2 }]);
  });

  it("a Worker stopped between its claim and its texts: the next delivery waits, then sends them, once", async () => {
    const v = await seedVendor();
    const event = wire(orderConfirmed(v.here, v.vendorId));
    const slow = slowTokens();
    const stopped = createHandlers(realDeps({}, { actions: slow.actions }).deps).handleEvent(event);
    await vi.waitFor(() => {
      expect(slow.asked()).toBe(2);
    }, WAIT);
    const next = createHandlers(realDeps({}).deps);
    await expect(next.handleEvent(event)).resolves.toBe("busy");
    await sql(
      `update notify.notification_log set created_at = created_at - interval '1 minute'
        where status = 'sending' and idempotency_key like $1`,
      [`vendor.new_order:${orderOf(event)}:%`],
    );
    await expect(next.handleEvent(event)).resolves.toBe("processed");
    // Should it wake up after all, it writes nothing.
    slow.answer();
    await expect(stopped).resolves.toBe("duplicate");
    const sent = await texts("vendor.new_order", event.id);
    expect(sent).toHaveLength(2);
    expect(JSON.stringify(sent)).not.toContain("va:slow");
    expect(await count("notify.notification_log", "status = 'sending'", [])).toBe(0);
  });

  it("auth-security down: the queue is asked to come back before the store's time is over, and the last delivery names the lost order", async () => {
    const v = await seedVendor();
    const event = wire(orderConfirmed(v.here, v.vendorId));
    const lines: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void lines.push(line));
    try {
      const delays: (number | undefined)[] = [];
      for (let attempts = 1; attempts <= DELIVERIES; attempts++) {
        const batch = createMessageBatch(INBOX, [
          { id: uuidv7(), timestamp: new Date(), attempts, body: event },
        ]);
        // getQueueResult does not report the delay, so it is read from the call.
        const [message] = batch.messages;
        if (message === undefined) throw new Error("the batch is empty");
        const retry = vi.spyOn(message, "retry");
        const ctx = createExecutionContext();
        // The Worker as it is: auth-security has no entrypoint for it yet, so every token is refused.
        await worker.queue(batch, { ...testEnv, LOG_LEVEL: "info" }, ctx);
        await waitOnExecutionContext(ctx);
        delays.push(retry.mock.calls[0]?.[0]?.delaySeconds);
      }
      expect(delays[0]).toBe(30);
      for (const delay of delays) expect(delay).toBeLessThan(10 * 60);
    } finally {
      vi.restoreAllMocks();
    }
    const unseen = lines.filter((line) => line.includes('"new_order_unseen"'));
    expect(unseen).toEqual([expect.stringContaining(orderOf(event))]);
    expect(await texts("vendor.new_order", event.id)).toEqual([]);
    expect(await count("notify.notification_log", "status = 'sending'", [])).toBe(0);
  });

  it("the reminder: two runs at once, and one more, remind each person once", async () => {
    const v = await seedVendor();
    const event = wire(orderConfirmed(v.here, v.vendorId));
    const { deps } = realDeps({});
    await createHandlers(deps).handleEvent(event);
    await sql("update notify.vendor_alerts set remind_at = now() where order_id = $1", [
      orderOf(event),
    ]);
    await Promise.all([1, 2].map(() => createHandlers(deps).sendDueReminders(uuidv7())));
    await createHandlers(deps).sendDueReminders(uuidv7());
    expect(await texts("vendor.order_reminder", event.id)).toHaveLength(2);
  });

  it("vendor-service slow for six orders at once: no connection is held, and other work goes on", async () => {
    let answer = () => undefined as unknown;
    const told = new Promise<void>((resolve) => {
      answer = resolve;
    });
    let asked = 0;
    const recipients: AlertRecipients = {
      list: async () => {
        asked += 1;
        await told;
        return [];
      },
    };
    const v = await seedVendor();
    const slow = createHandlers(realDeps({}, { recipients }).deps);
    const waiting = Array.from({ length: 6 }, () =>
      slow.handleEvent(wire(orderConfirmed(v.here, v.vendorId))),
    );
    await vi.waitFor(() => {
      expect(asked).toBe(6);
    }, WAIT);
    expect(
      await count(
        "pg_stat_activity",
        "usename = 'svc_notify_app' and state like 'idle in transaction%'",
        [],
      ),
    ).toBe(0);
    await expect(deliver(wire(accepted(uuidv7())))).resolves.toMatchObject({ acked: true });
    answer();
    await expect(Promise.all(waiting)).resolves.toEqual(Array(6).fill("processed"));
  });
});

describe("a consent and a closing of one person at the same moment", () => {
  it("leave no consent behind, whichever is first (§22)", async () => {
    const userId = uuidv7();
    const { deps } = realDeps({});
    // The consent's transaction has looked for a closing and found none; then it is held up.
    let go = () => undefined as unknown;
    const held = new Promise<void>((resolve) => {
      go = resolve;
    });
    let looked = false;
    const store: Store = {
      tx: (actor, work, access) =>
        deps.store.tx(
          actor,
          (tx) =>
            work(
              new Proxy(tx, {
                get: (target, name: keyof Tx) =>
                  name === "hasTombstone"
                    ? async (...args: Parameters<Tx["hasTombstone"]>) => {
                        const found = await target.hasTombstone(...args);
                        looked = true;
                        await held;
                        return found;
                      }
                    : (Reflect.get(target, name) as unknown),
              }),
            ),
          access,
        ),
    };
    const granting = createHandlers({ ...deps, store }).handleEvent(wire(consent(userId, true)));
    await vi.waitFor(() => {
      expect(looked).toBe(true);
    }, WAIT);
    let over = false;
    const closed = createHandlers(deps)
      .handleEvent(wire(closing(userId)))
      .finally(() => {
        over = true;
      });
    // Until the closing waits for the consent (or, without a lock, is over before it).
    await eventually(async () => {
      const waits = await count(
        "pg_stat_activity",
        "usename = 'svc_notify_app' and wait_event_type = 'Lock'",
        [],
      );
      expect(over || waits > 0).toBe(true);
    });
    go();
    await expect(Promise.all([granting, closed])).resolves.toEqual(["processed", "processed"]);
    expect(await count("notify.marketing_consents", "user_id = $1", [userId])).toBe(0);
  });
});

interface Wrangler {
  env: { staging: { vars: Record<string, string> } };
}
/** wrangler.jsonc as JSON: whole-line comments and trailing commas out. */
function stripComments(jsonc: string): string {
  return jsonc.replaceAll(/^\s*\/\/.*$/gm, "").replaceAll(/,(\s*[}\]])/g, "$1");
}
