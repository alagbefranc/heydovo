import { privacyEvents } from "@heydovo/contracts";
import { parseEvent } from "@heydovo/sdk";
import { inject, beforeEach, describe, expect, it, vi } from "vitest";

import {
  answersFor,
  closed,
  counts,
  DAY,
  HOUR,
  ids,
  refunded,
  registered,
  send,
  sql,
  wholeOrder,
  wipe,
} from "./helpers";

/**
 * Through the real local queues, as wrangler.jsonc binds them: the inbox and the wallet's lane into
 * the real Postgres, and the answer to an erasure into user-service's inbox. Every other file hands
 * its events to the queue handler, which shows what became of each message.
 */

const { skip } = inject("integration");
const AT = Date.parse("2027-03-10T17:00:00.000Z");

/** Queues deliver in batches, up to five seconds apart. */
const eventually = (check: () => Promise<void>) =>
  vi.waitFor(check, { timeout: 40_000, interval: 250 });
const handled = async () =>
  (await sql<{ n: number }>("select count(*)::int as n from analytics.processed_events"))[0]?.n;

describe.skipIf(skip !== undefined)(`the real queues ${skip ?? ""}`, () => {
  beforeEach(wipe);

  it("counts each event once, however often a queue brings it, from the inbox and the lane", async () => {
    const o = ids();
    const events = [registered(o.userId, AT), ...wholeOrder(o, AT), refunded(o, AT + HOUR)];
    for (const one of [...events, ...events]) await send(one);
    // Another person's, last on each queue: once these are in, all the repeats have been taken.
    const last = ids();
    await send(registered(last.userId, AT));
    await send(refunded(last, AT + HOUR));
    await eventually(async () => {
      expect(await handled()).toBe(events.length + 2);
    });
    expect(await counts()).toMatchObject({ people: 2, orders: 2, refunds: 2 });
    const [order] = await sql(
      "select items_cents, completed_at from analytics.orders where completed_at is not null",
    );
    expect(order).toMatchObject({ items_cents: 2000 });
  });

  it("answers a closing in user-service's inbox, and keeps nothing that names the person", async () => {
    const { userId } = ids();
    await send(registered(userId, AT));
    await eventually(async () => {
      expect(await counts()).toMatchObject({ people: 1 });
    });
    await send(closed(userId, AT + DAY));
    await eventually(async () => {
      expect(await answersFor(userId)).toHaveLength(1);
    });
    const def = privacyEvents["privacy.erasure_completed"];
    const parsed = parseEvent(def, (await answersFor(userId))[0]);
    expect(parsed).toMatchObject({
      ok: true,
      event: {
        data: { userId, service: "analytics-service" },
        idempotencyKey: `erasure_completed:${userId}`,
      },
    });
    expect(await counts()).toMatchObject({ people: 0 });
    await eventually(async () => {
      expect(await sql("select 1 from analytics.outbox")).toEqual([]);
    });
  });
});
