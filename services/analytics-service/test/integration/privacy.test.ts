import { env } from "cloudflare:workers";
import { inject, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import { createReports } from "../../src/metrics";
import {
  absorbed,
  accepted,
  closed,
  completed,
  confirmed,
  counts,
  DAY,
  deliver,
  depsWith,
  drafted,
  everythingStored,
  HOUR,
  ids,
  INBOX,
  MINUTE,
  refunded,
  registered,
  runDaily,
  sql,
  take,
  verified,
  WALLET_LANE,
  wholeOrder,
  wipe,
} from "./helpers";
import type { Event } from "./helpers";

const { skip } = inject("integration");
const AT = Date.parse("2027-03-10T17:00:00.000Z");

/** The Worker's env while user-service's inbox takes nothing. */
const inboxDown = {
  ...env,
  TO_USER_SERVICE: { send: () => Promise.reject(new Error("the queue is down")) },
};
/** The Worker's env, with what it sends to user-service's inbox in hand. */
function withInbox() {
  const sent: { type: string; data: unknown; idempotencyKey: string }[] = [];
  return {
    sent,
    bound: {
      ...env,
      TO_USER_SERVICE: { send: (body: never) => (sent.push(body), Promise.resolve()) },
    },
  };
}
const outbox = () =>
  sql<{ type: string; envelope: { data: unknown } }>("select type, envelope from analytics.outbox");
const people = () => sql<{ person_id: string }>("select person_id from analytics.people");
const orders = () =>
  sql<{ person_id: string | null; items_cents: number | null }>(
    "select person_id, items_cents from analytics.orders order by last_at",
  );
const links = () =>
  sql<{ key_version: number; kind: string; subject_id: string | null }>(
    "select key_version, kind, subject_id from analytics.pseudonyms order by kind, key_version",
  );

describe.skipIf(skip !== undefined)(`privacy ${skip ?? ""}`, () => {
  beforeEach(wipe);
  afterEach(() => vi.useRealTimers());

  describe("erasure (docs/ALGORITHMS.md §22)", () => {
    it("forgets the person, keeps their order for nobody, and answers user-service", async () => {
      const gone = ids();
      const stays = ids({ vendorId: gone.vendorId });
      const { bound, sent } = withInbox();
      await take([registered(gone.userId, AT), verified(gone.userId, AT + MINUTE)]);
      await take([...wholeOrder(gone, AT + HOUR), registered(stays.userId, AT)]);
      await take(wholeOrder(stays, AT + 2 * HOUR));
      await take([closed(gone.userId, AT + DAY)], bound);

      expect(await people()).toHaveLength(1);
      const [erased, kept] = await orders();
      expect(erased).toEqual({ person_id: null, items_cents: 2000 });
      expect(kept?.person_id).not.toBeNull();
      expect(
        (await links()).filter((l) => l.kind === "user" && l.subject_id === null),
      ).toHaveLength(1);
      expect(sent).toEqual([
        expect.objectContaining({
          type: "privacy.erasure_completed",
          data: { userId: gone.userId, service: "analytics-service" },
          idempotencyKey: `erasure_completed:${gone.userId}`,
        }),
      ]);
      // The answer named them; once sent, nothing here does.
      expect(await outbox()).toEqual([]);
    });

    it("keeps the answer when it cannot be sent, and the daily job sends it", async () => {
      const { userId } = ids();
      await take([closed(userId, AT)], inboxDown);
      expect((await outbox()).map((r) => r.envelope.data)).toEqual([
        { userId, service: "analytics-service" },
      ]);
      await sql("update analytics.outbox set available_at = now(), claimed_until = null");
      const { bound, sent } = withInbox();
      await runDaily(bound);
      expect(sent).toHaveLength(1);
      expect(await outbox()).toEqual([]);
    });

    it("never starts a person again from what arrives after they were erased", async () => {
      const gone = ids();
      await take([closed(gone.userId, AT + DAY)]);
      await take([
        registered(gone.userId, AT),
        verified(gone.userId, AT + MINUTE),
        ...wholeOrder(gone, AT + HOUR),
      ]);
      expect(await people()).toEqual([]);
      // An order that names them is dropped too: kept, its link would lead back to them.
      expect(await orders()).toEqual([]);
      expect((await links()).every((l) => l.kind === "vendor" || l.subject_id === null)).toBe(true);
    });

    it("leaves no way from their orders and refunds to what is kept of them", async () => {
      const gone = ids();
      const stays = ids({ vendorId: gone.vendorId });
      await take([
        ...wholeOrder(gone, AT),
        absorbed(gone, AT + 10 * MINUTE),
        refunded(gone, AT + HOUR),
        refunded(gone, AT + HOUR, 100, { refType: "booking", refId: uuidv7() }),
        ...wholeOrder(stays, AT),
        refunded(stays, AT + HOUR),
      ]);
      await take([closed(gone.userId, AT + DAY)]);
      const left = await links();
      const emptied = left.filter((l) => l.subject_id === null).map((l) => l.kind);
      expect(emptied).toEqual(["order", "refund", "refund", "user"]);
      expect(left.filter((l) => l.subject_id !== null).map((l) => l.kind)).toEqual([
        "order",
        "refund",
        "user",
        "vendor",
      ]);
      // What they were part of is still counted, for nobody.
      expect(await counts()).toMatchObject({ people: 1, orders: 2, refunds: 3, over_cap: 1 });
    });

    it("drops what still arrives for their orders, and a refund sent again", async () => {
      const gone = ids();
      const [draft, confirm, accept, complete] = wholeOrder(gone, AT) as [
        Event,
        Event,
        Event,
        Event,
      ];
      const refund = refunded(gone, AT + HOUR, 300);
      await take([draft, confirm, accept, refund, closed(gone.userId, AT + DAY)]);
      const before = await everythingStored();
      await take([
        complete,
        absorbed(gone, AT + 10 * MINUTE),
        refunded(gone, AT + 2 * DAY),
        refunded(gone, AT + 2 * DAY, 100, { refType: "booking", refId: uuidv7() }),
        { ...refund, body: { ...refund.body, id: uuidv7() } },
      ]);
      expect((await counts()).refunds).toBe(1);
      expect((await counts()).over_cap).toBe(0);
      const facts = (stored: string) =>
        stored
          .split("\n")
          .filter((row) => !row.startsWith("pseudonyms "))
          .join("\n");
      expect(facts(await everythingStored())).toBe(facts(before));
      expect((await links()).every((l) => l.kind === "vendor" || l.subject_id === null)).toBe(true);
    });

    it("empties the link of an order begun by an event that did not name them", async () => {
      const gone = ids();
      await take([closed(gone.userId, AT + DAY), accepted(gone, AT + 5 * MINUTE)]);
      expect((await links()).find((l) => l.kind === "order")?.subject_id).not.toBeNull();
      await take([confirmed(gone, AT + 2 * MINUTE)]);
      expect((await links()).find((l) => l.kind === "order")?.subject_id).toBeNull();
      expect(await orders()).toEqual([{ person_id: null, items_cents: null }]);
    });

    it("answers a second closing again and changes nothing", async () => {
      const gone = ids();
      const { bound, sent } = withInbox();
      await take([...wholeOrder(gone, AT), closed(gone.userId, AT + DAY)], bound);
      const before = await everythingStored();
      await take([closed(gone.userId, AT + 2 * DAY)], bound);
      expect(await everythingStored()).toBe(before);
      expect(sent).toHaveLength(2);
      expect(await outbox()).toEqual([]);
    });
  });

  describe("a new pseudonym key", () => {
    const rotated = { ...env, PSEUDONYM_KEY_V2: "integration-test-only-pseudonym-key-two" };
    const newKeyOnly = { ...rotated, PSEUDONYM_KEY_V1: undefined };
    const kinds = async (kind: string) =>
      new Set((await links()).filter((l) => l.kind === kind).map((l) => l.subject_id)).size;

    it("splits nobody and no order, and stands alone once each was seen under it", async () => {
      const o = ids();
      await take([registered(o.userId, AT), drafted(o, AT + MINUTE)]);
      await take([confirmed(o, AT + 2 * MINUTE)], rotated);
      expect((await links()).map((l) => `${l.kind} v${String(l.key_version)}`)).toEqual([
        "order v1",
        "order v2",
        "user v1",
        "user v2",
        "vendor v1",
        "vendor v2",
      ]);
      await take([completed(o, AT + HOUR)], newKeyOnly);
      expect(await counts()).toMatchObject({ people: 1, orders: 1 });
    });

    it("keeps one person, vendor and order while Workers with and without it run together", async () => {
      const o = ids();
      await take([registered(o.userId, AT), drafted(o, AT + MINUTE)], rotated);
      await take([verified(o.userId, AT + 2 * MINUTE), confirmed(o, AT + 3 * MINUTE)], env);
      await take([completed(o, AT + HOUR), refunded(o, AT + 2 * HOUR)], rotated);
      await take([refunded(o, AT + 3 * HOUR)], env);
      expect(await counts()).toMatchObject({ people: 1, orders: 1, refunds: 2 });
      expect([await kinds("user"), await kinds("vendor"), await kinds("order")]).toEqual([1, 1, 1]);
    });

    it("takes the same person's events at the same moment, with and without it, as one", async () => {
      const o = ids();
      await Promise.all([
        take([registered(o.userId, AT)], rotated),
        take([verified(o.userId, AT + MINUTE)], env),
        take([drafted(o, AT + 2 * MINUTE)], rotated),
        take([confirmed(o, AT + 3 * MINUTE)], env),
      ]);
      expect(await counts()).toMatchObject({ people: 1, orders: 1 });
    });

    it("forgets after a rollback whoever was first seen under it", async () => {
      const o = ids();
      await take([registered(o.userId, AT), ...wholeOrder(o, AT)], rotated);
      await take([closed(o.userId, AT + DAY)], env);
      expect(await people()).toEqual([]);
      expect((await links()).every((l) => l.kind === "vendor" || l.subject_id === null)).toBe(true);
      await take([verified(o.userId, AT)], rotated);
      expect(await people()).toEqual([]);
    });

    it("keeps someone erased under it erased after a rollback", async () => {
      const o = ids();
      await take([closed(o.userId, AT + DAY)], rotated);
      await take([registered(o.userId, AT)], env);
      expect(await people()).toEqual([]);
    });

    it("counts a refund once when it is sent again after a rollback", async () => {
      const refund = refunded(ids(), AT);
      await take([refund], rotated);
      await take([{ ...refund, body: { ...refund.body, id: uuidv7() } }], env);
      expect(await counts()).toMatchObject({ refunds: 1 });
    });

    it("forgets every part of a person whom a lost key had split", async () => {
      const o = ids();
      const second = ids({ userId: o.userId });
      await take([registered(o.userId, AT), ...wholeOrder(o, AT)], env);
      await take([verified(o.userId, AT), ...wholeOrder(second, AT)], newKeyOnly);
      expect(await people()).toHaveLength(2);
      await take([closed(o.userId, AT + DAY)], rotated);
      expect(await people()).toEqual([]);
      expect((await orders()).map((row) => row.person_id)).toEqual([null, null]);
      expect((await links()).every((l) => l.kind === "vendor" || l.subject_id === null)).toBe(true);
    });

    it("still forgets a person first seen under the old one, in every version", async () => {
      const o = ids();
      await take(wholeOrder(o, AT));
      await take([closed(o.userId, AT + DAY)], rotated);
      await take([registered(o.userId, AT)], newKeyOnly);
      expect(await people()).toEqual([]);
      expect((await links()).filter((l) => l.kind === "user").map((l) => l.subject_id)).toEqual([
        null,
        null,
      ]);
    });
  });

  describe("the queue", () => {
    it("keeps nothing of an event no report uses", async () => {
      const ignored = {
        queue: INBOX,
        body: { id: uuidv7(), type: "message.received", data: { fromE164: "x", text: "hello" } },
      };
      expect(await deliver([ignored])).toEqual(["ack"]);
      expect(await counts()).toEqual({
        pseudonyms: 0,
        people: 0,
        orders: 0,
        refunds: 0,
        over_cap: 0,
      });
      expect(await sql("select * from analytics.processed_events")).toEqual([]);
    });

    it("hands back a refund from the inbox and anything but the wallet's from its lane", async () => {
      const forged: Event[] = [
        { ...refunded(ids(), AT), queue: INBOX },
        { ...closed(uuidv7(), AT), queue: WALLET_LANE },
      ];
      expect(await deliver(forged)).toEqual(["retry", "retry"]);
      expect(await counts()).toMatchObject({ refunds: 0, orders: 0, pseudonyms: 0 });
      expect(await outbox()).toEqual([]);
    });

    it("logs one line for each erasure, and none for a repeat", async () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
      const [a, b] = [closed(ids().userId, AT), closed(ids().userId, AT)];
      await deliver([a, b, a]);
      spy.mockRestore();
      const said = lines.map((line) => JSON.parse(line) as { level: string; message: string });
      expect(said.filter((line) => line.message === "erasure_done")).toHaveLength(2);
      for (const userId of [a, b].map((e) => (e.body.data as { userId: string }).userId)) {
        expect(lines.join("\n")).not.toContain(userId);
      }
    });

    it("logs no id of a person, vendor, order or event", async () => {
      const lines: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((line: string) => lines.push(line));
      const o = ids();
      const events = [...wholeOrder(o, AT), refunded(o, AT + HOUR), closed(o.userId, AT + DAY)];
      const broken = { queue: INBOX, body: { ...events[0]?.body, data: { orderId: o.orderId } } };
      await deliver([...events, broken as Event]);
      await runDaily();
      spy.mockRestore();
      expect(lines.length).toBeGreaterThan(1);
      const subjects = await sql<{ id: string }>(
        "select subject_id::text as id from analytics.pseudonyms where subject_id is not null",
      );
      for (const id of [
        o.orderId,
        o.userId,
        o.vendorId,
        ...events.map((e) => e.body.id),
        ...subjects.map((s) => s.id),
      ]) {
        expect(lines.join("\n")).not.toContain(id);
      }
    });
  });

  describe("retention", () => {
    /** The clock of the daily job alone: the facts carry the events' own times. */
    const runDailyAt = async (at: number) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(at);
      await runDaily();
      vi.useRealTimers();
    };

    it("deletes facts 25 months after the last event about them, with their links", async () => {
      const old = ids();
      const recent = ids();
      await take([
        registered(old.userId, AT),
        ...wholeOrder(old, AT + MINUTE),
        refunded(old, AT + HOUR),
        refunded(ids(), AT, 100, { refType: "booking" }),
        ...wholeOrder(recent, AT + 40 * DAY),
      ]);
      const before = await counts();
      expect(before).toMatchObject({ orders: 2, people: 3, refunds: 2 });
      // 25 calendar months after AT is 2029-04-10T17:00Z.
      await runDailyAt(Date.parse("2029-04-10T16:59:00.000Z"));
      expect(await counts()).toEqual(before);
      await runDailyAt(Date.parse("2029-04-10T18:01:00.000Z"));
      expect(await counts()).toEqual({
        pseudonyms: 3,
        people: 1,
        orders: 1,
        refunds: 0,
        over_cap: 0,
      });
    });

    it("keeps an order whole while a refund of it can still be reported", async () => {
      const o = ids();
      const issued = AT + 60 * DAY;
      await take([...wholeOrder(o, AT), refunded(o, issued, 300)]);
      const reports = createReports(depsWith({ now: () => Date.parse("2029-04-20T12:00:00Z") }));
      const day = { from: "2027-05-09", to: "2027-05-09" };
      const before = await reports.refunds(day);
      expect(before.byReason).toMatchObject([{ refunds: 1, amountCents: 300 }]);
      await runDailyAt(Date.parse("2029-04-20T12:00:00.000Z"));
      expect(await reports.refunds(day)).toEqual(before);
      expect(await counts()).toMatchObject({ orders: 1, refunds: 1, people: 1 });
      await runDailyAt(Date.parse("2029-06-10T00:00:00.000Z"));
      expect(await counts()).toEqual({
        pseudonyms: 0,
        people: 0,
        orders: 0,
        refunds: 0,
        over_cap: 0,
      });
    });

    it("keeps a person, however old, while an order of theirs is kept", async () => {
      const first = ids();
      const second = ids({ userId: first.userId });
      await take([
        registered(first.userId, AT),
        ...wholeOrder(first, AT + MINUTE),
        ...wholeOrder(second, AT + 60 * DAY),
      ]);
      await runDailyAt(Date.parse("2029-04-11T00:00:00.000Z"));
      expect(await counts()).toMatchObject({ orders: 1, people: 1 });
      expect((await orders())[0]?.person_id).toBe((await people())[0]?.person_id);
    });

    it("drops an erased person's empty link and the handled event ids after 90 days", async () => {
      const real = Date.now();
      await take([closed(uuidv7(), AT)]);
      await sql(
        "insert into analytics.processed_events (event_id, processed_at) values ($1, now() - interval '91 days')",
        [uuidv7()],
      );
      await runDailyAt(real + 89 * DAY);
      expect(await counts()).toMatchObject({ pseudonyms: 1 });
      expect(await sql("select 1 as n from analytics.processed_events")).toHaveLength(1);
      await runDailyAt(real + 91 * DAY);
      expect(await counts()).toMatchObject({ pseudonyms: 0 });
    });
  });
});
