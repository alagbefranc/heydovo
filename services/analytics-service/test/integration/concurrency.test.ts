import { inject, beforeEach, describe, expect, it } from "vitest";

import { handleEvent } from "../../src/events";
import type { Deps } from "../../src/events";
import { runRetention } from "../../src/jobs";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import {
  accepted,
  closed,
  completed,
  confirmed,
  connect,
  counts,
  DAY,
  depsWith,
  drafted,
  heldBefore,
  HOUR,
  ids,
  refunded,
  registered,
  sql,
  take,
  untilSomeoneWaits,
  wholeOrder,
  wipe,
} from "./helpers";
import type { Event } from "./helpers";

/**
 * Two transactions at once on the real database: an event held open just before a statement of
 * its own while the daily retention or an erasure runs, and the other way round.
 */

const { skip } = inject("integration");
const AT = Date.parse("2027-03-10T17:00:00.000Z");
/** 26 months later: everything about AT is past its time. */
const LATER = Date.parse("2029-05-12T12:00:00.000Z");

const lines: string[] = [];
const log = createLogger({
  service: "it",
  correlationId: uuidv7(),
  sink: (line) => lines.push(line),
});
const handle = (deps: Deps, event: Event) => handleEvent(deps, event.queue, event.body);
const isCommit = (text: string) => text === "commit";
const linksOf = (kind: string) =>
  sql<{ subject_id: string | null }>(
    "select subject_id from analytics.pseudonyms where kind = $1",
    [kind],
  );

describe.skipIf(skip !== undefined)(`at the same time ${skip ?? ""}`, () => {
  beforeEach(async () => {
    lines.length = 0;
    await wipe();
  });

  describe("an event and the daily retention", () => {
    const retention = (at = LATER) => runRetention(depsWith({ now: () => at }), log);

    it.each([
      ["names both", (o: ReturnType<typeof ids>) => drafted(o, LATER - HOUR)],
      ["names the vendor alone", (o: ReturnType<typeof ids>) => accepted(o, LATER - HOUR)],
    ])(
      "keeps the person and the vendor of an order that comes in as their old one goes: it %s",
      async (what, make) => {
        const old = ids();
        const fresh = ids({ userId: old.userId, vendorId: old.vendorId });
        await take([registered(old.userId, AT), ...wholeOrder(old, AT)]);
        const [person, vendor] = [await linksOf("user"), await linksOf("vendor")];
        const event = heldBefore(isCommit);
        const taking = handle(depsWith({ connect: event.connect }), make(fresh));
        await Promise.race([event.held, taking]);
        const cleaning = retention();
        await untilSomeoneWaits();
        event.release();
        expect(await taking).toBe("processed");
        await cleaning;
        // The same random ids as before, so what comes next still adds up to one vendor and person.
        expect(await linksOf("vendor")).toEqual(vendor);
        if (what !== "names both") return;
        expect(await linksOf("user")).toEqual(person);
        expect(
          await sql(
            "select person_id as subject_id from analytics.people where registered_at > 'epoch'",
          ),
        ).toEqual(person);
        expect(await sql("select person_id as subject_id from analytics.orders")).toEqual(person);
      },
    );

    it.each([
      ["its order's row", "insert into analytics.orders"],
      ["its person's row", "insert into analytics.people"],
      ["its commit", "commit"],
    ])("neither fails when a late event stops before %s", async (_where, start) => {
      const old = ids();
      await take([registered(old.userId, AT), ...wholeOrder(old, AT)]);
      const event = heldBefore((text) => text.startsWith(start));
      const taking = handle(depsWith({ connect: event.connect }), confirmed(old, LATER - HOUR));
      await Promise.race([event.held, taking]);
      const cleaning = retention();
      await untilSomeoneWaits();
      event.release();
      expect(await taking).toBe("processed");
      await cleaning;
      // The order was heard of again before its row went, so it is kept, still one order.
      expect(await counts()).toMatchObject({ orders: 1, people: 1 });
      expect(await linksOf("order")).toHaveLength(1);
    });

    it("starts one new order when the event waited for the old one to go", async () => {
      const old = ids();
      await take([registered(old.userId, AT), ...wholeOrder(old, AT)]);
      const cleaner = heldBefore(isCommit);
      const cleaning = runRetention(depsWith({ now: () => LATER, connect: cleaner.connect }), log);
      await Promise.race([cleaner.held, cleaning]);
      const taking = handle(depsWith(), confirmed(old, LATER - HOUR));
      await untilSomeoneWaits();
      cleaner.release();
      expect(await taking).toBe("processed");
      await cleaning;
      const orders = await sql<{ order_id: string; person_id: string }>(
        "select order_id, person_id from analytics.orders",
      );
      expect(orders).toHaveLength(1);
      expect(await linksOf("order")).toEqual([{ subject_id: orders[0]?.order_id }]);
      expect(await linksOf("user")).toEqual([{ subject_id: orders[0]?.person_id }]);
    });

    it("does the rest when one part fails, names that part, and ends as a failure", async () => {
      const old = ids();
      await take([
        ...wholeOrder(old, AT),
        refunded(ids(), AT, 100, { refType: "booking" }),
        closed(uuidv7(), AT),
      ]);
      // The sdk's prune goes by the database's own clock.
      await sql("update analytics.processed_events set processed_at = now() - interval '91 days'");
      await sql(`update analytics.pseudonyms set erased_at = timestamptz '2027-03-10'
        where erased_at is not null`);
      const broken: Deps = depsWith({
        now: () => LATER,
        connect: async () => {
          const real = await connect();
          return {
            ...real,
            query: (text, values) =>
              text.includes("delete from analytics.orders")
                ? Promise.reject(Object.assign(new Error(`no ${old.orderId}`), { code: "40P01" }))
                : real.query(text, values),
          };
        },
      });
      await expect(runRetention(broken, log)).rejects.toThrow("retention");
      expect(await counts()).toMatchObject({ orders: 1, refunds: 0 });
      expect((await linksOf("user")).every((l) => l.subject_id !== null)).toBe(true);
      expect(await sql("select 1 from analytics.processed_events")).toEqual([]);
      const failures = lines
        .map((line) => JSON.parse(line) as Record<string, unknown>)
        .filter((line) => line["level"] === "error");
      expect(failures).toMatchObject([
        { message: "retention_failed", part: "orders", sqlState: "40P01" },
      ]);
      expect(lines.join("\n")).not.toContain(old.orderId);

      // The next day's run does what was left.
      await retention();
      expect(await counts()).toEqual({
        pseudonyms: 0,
        people: 0,
        orders: 0,
        refunds: 0,
        over_cap: 0,
      });
    });

    it("clears more than one batch in one run", async () => {
      await sql(`insert into analytics.orders (order_id, last_at)
        select gen_random_uuid(), timestamptz '2027-03-10' from generate_series(1, 1201)`);
      await sql(`insert into analytics.pseudonyms (key_version, hash, kind, subject_id)
        select 1, encode(sha256(order_id::text::bytea), 'hex'), 'order', order_id
        from analytics.orders`);
      await retention();
      expect(await counts()).toMatchObject({ orders: 0, pseudonyms: 0 });
    });
  });

  describe("an event and an erasure", () => {
    const erased = async () => {
      expect(await counts()).toMatchObject({ people: 0 });
      expect(await linksOf("user")).toEqual([{ subject_id: null }]);
      for (const { subject_id } of await linksOf("order")) expect(subject_id).toBeNull();
    };

    it.each([
      ["one that names only the order", (o: ReturnType<typeof ids>) => completed(o, AT + HOUR)],
      ["one that names the vendor", (o: ReturnType<typeof ids>) => accepted(o, AT + HOUR)],
      ["one that names the person", (o: ReturnType<typeof ids>) => confirmed(o, AT + HOUR)],
      ["a refund", (o: ReturnType<typeof ids>) => refunded(o, AT + HOUR)],
    ])("both end when the erasure meets %s", async (_what, make) => {
      for (const first of ["event", "erasure"] as const) {
        await wipe();
        const o = ids();
        await take([registered(o.userId, AT), drafted(o, AT)]);
        const pair = {
          event: make(o),
          erasure: closed(o.userId, AT + DAY),
        };
        const second = first === "event" ? "erasure" : "event";
        const holding = heldBefore(isCommit);
        const one = handle(depsWith({ connect: holding.connect }), pair[first]);
        await Promise.race([holding.held, one]);
        const two = handle(depsWith(), pair[second]);
        await untilSomeoneWaits();
        holding.release();
        expect(await Promise.all([one, two]), first).toEqual(["processed", "processed"]);
        await erased();
      }
    });

    it("both end when a new order of theirs comes in", async () => {
      const o = ids();
      const next = ids({ userId: o.userId, vendorId: o.vendorId });
      await take([registered(o.userId, AT), drafted(o, AT)]);
      const holding = heldBefore(isCommit);
      const ordering = handle(depsWith({ connect: holding.connect }), drafted(next, AT + HOUR));
      await Promise.race([holding.held, ordering]);
      const erasing = handle(depsWith(), closed(o.userId, AT + DAY));
      await untilSomeoneWaits();
      holding.release();
      expect(await Promise.all([ordering, erasing])).toEqual(["processed", "processed"]);
      await erased();
      expect(await linksOf("order")).toHaveLength(2);
    });
  });
});
