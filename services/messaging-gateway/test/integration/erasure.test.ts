import { privacyEvents, userServiceEvents } from "@heydovo/contracts";
import type { Envelope } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { phoneHash } from "../../src/webhook";
import { FAKE_OPT_OUT_HASH_KEY } from "../fake-keys";
import type { Integration } from "./global-setup";

/**
 * A closed account's messages erased for real (D-119, D-230): `user.closed` through this Worker's
 * queue handler, its own rows in Postgres under RLS and photos in R2, the number asked of
 * user-service's real Worker over the real binding, and the answer through the outbox and the real
 * queue to user-service, which then drops the number. The first test sends the event through the
 * real inbox too; the others call the handler, to read what it did with each delivery. The closing is
 * seeded as user-service's `tombstone` leaves it: over its binding closeAccount answers UNAVAILABLE
 * until order-booking can say whether orders are open.
 */

const setup: Integration = inject("integration");

interface Bindings {
  INBOX: Queue;
  MEDIA_BUCKET: R2Bucket;
  TO_USER_SERVICE: Queue;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as Bindings;

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** One superuser connection for `work`, so it can hold a lock while the Workers run. */
async function inspect<T>(work: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return await work(client);
  } finally {
    await client.end();
  }
}
const sql = <Row = Record<string, unknown>>(text: string, values: unknown[] = []): Promise<Row[]> =>
  inspect(async (client) => (await client.query(text, values)).rows as Row[]);

let next = 110;
/** Made-up numbers in the reserved 555-01xx range. */
const phone = () => `+1204555${String(next++).padStart(4, "0")}`;

interface Closing {
  userId: string;
  number: string | undefined;
  closedAt: number;
}

/** A closed account as user-service leaves it: the tombstone, and the open request with the number. */
async function closing(number: string | undefined, closedAt = Date.now() - HOUR): Promise<Closing> {
  const userId = uuidv7();
  await sql(
    `insert into users.users (id, status, closed_at, close_mode, created_at)
     values ($1, 'closed', $2, 'delete', $3)`,
    [userId, new Date(closedAt), new Date(closedAt - 30 * DAY)],
  );
  await sql(
    `insert into users.privacy_requests (id, user_id, kind, status, mode, created_at, due_at, phone_e164)
     values ($1, $2, 'delete', 'open', 'delete', $3, $4, $5)`,
    [uuidv7(), userId, new Date(closedAt), new Date(closedAt + 30 * DAY), number ?? null],
  );
  return { userId, number, closedAt };
}

const event = (closed: Closing): Envelope =>
  buildEnvelope(userServiceEvents["user.closed"], {
    data: {
      userId: closed.userId,
      mode: "delete",
      closedAt: new Date(closed.closedAt).toISOString(),
      erasureDueAt: new Date(closed.closedAt + 30 * DAY).toISOString(),
    },
    correlationId: uuidv7(),
    idempotencyKey: `close-${uuidv7()}`,
    actor: { kind: "system" },
  });

/** A text in, a photo in and a text out at `at`, the contact, a day of model use and an opt-out. */
async function messages(number: string, at: number) {
  const when = new Date(at);
  const photo = uuidv7();
  for (const [id, type, keys] of [
    [uuidv7(), "text", []],
    [photo, "media", [`inbound/${photo}/0`]],
  ] as const) {
    await sql(
      `insert into messaging.inbound_messages (id, provider_message_id, from_e164, channel, type,
         text_redacted, received_at, media_keys)
       values ($1, $2, $3, 'sms', $4, 'soup please', $5, $6)`,
      [uuidv7(), id, number, type, when, keys],
    );
  }
  await bindings.MEDIA_BUCKET.put(`inbound/${photo}/0`, "photo");
  await sql(
    `insert into messaging.outbound_messages (id, idempotency_key, to_e164, priority, text_redacted,
       status, created_at)
     values ($1, $2, $3, 'normal', 'your order', 'delivered', $4)`,
    [uuidv7(), `it-${uuidv7()}`, number, when],
  );
  await sql(
    `insert into messaging.contact_channels (phone_e164, last_inbound_channel, last_inbound_at)
     values ($1, 'sms', $2) on conflict (phone_e164) do update set last_inbound_at = $2`,
    [number, when],
  );
  const hash = await phoneHash(FAKE_OPT_OUT_HASH_KEY, number);
  await sql(
    `insert into messaging.relay_usage (phone_hash, day, turns, tokens, last_key)
     values ($1, $2, 1, 10, 'it-key-0001') on conflict do nothing`,
    [hash, when.toISOString().slice(0, 10)],
  );
  await sql(
    `insert into messaging.opt_outs (phone_hash, keyword, at) values ($1, 'STOP', $2)
     on conflict do nothing`,
    [hash, when],
  );
  return `inbound/${photo}/0`;
}

const ALL = { inbound: 2, outbound: 1, contacts: 1, usage: 1, optOuts: 1 };
const NONE = { inbound: 0, outbound: 0, contacts: 0, usage: 0, optOuts: 1 };

/** What this service still holds of a number. */
async function kept(number: string) {
  const [row] = await sql(
    `select
       (select count(*)::int from messaging.inbound_messages where from_e164 = $1) as inbound,
       (select count(*)::int from messaging.outbound_messages where to_e164 = $1) as outbound,
       (select count(*)::int from messaging.contact_channels where phone_e164 = $1) as contacts,
       (select count(*)::int from messaging.relay_usage where phone_hash = $2) as usage,
       (select count(*)::int from messaging.opt_outs where phone_hash = $2) as "optOuts"`,
    [number, await phoneHash(FAKE_OPT_OUT_HASH_KEY, number)],
  );
  return row;
}
const hasPhoto = async (key: string) => (await bindings.MEDIA_BUCKET.head(key)) !== null;

/** user-service's side: the number it still holds, and whether it has recorded our answer. */
async function request(closed: Closing) {
  const [row] = await sql<{ status: string; phone: string | null; answers: string[] }>(
    `select r.status, r.phone_e164 as phone,
       array(select a.service from users.erasure_answers a where a.request_id = r.id) as answers
     from users.privacy_requests r where r.user_id = $1 and r.kind = 'delete'`,
    [closed.userId],
  );
  return row;
}
const waiting = (closed: Closing) => ({
  status: "open",
  phone: closed.number ?? null,
  answers: [],
});
const ANSWERED = { status: "open", phone: null, answers: ["messaging-gateway"] };

/** Until user-service's own Worker has taken our answer off its queue. */
const recorded = (closed: Closing) =>
  vi.waitFor(
    async () => {
      expect(await request(closed)).toEqual(ANSWERED);
    },
    {
      timeout: 20_000,
      interval: 200,
    },
  );

/**
 * One delivery to the queue handler: what it told the queue, with the retry's delay (the pool's
 * `getQueueResult` does not report it, so the batch is built here), and the answers it published
 * (kept in `sent`, then passed on to user-service's real inbox, unless `hold`: still on its way).
 */
async function deliver(body: Envelope, { hold = false } = {}) {
  const sent: Envelope[] = [];
  const TO_USER_SERVICE = {
    send: (message: Envelope) => {
      sent.push(message);
      return hold ? Promise.resolve() : bindings.TO_USER_SERVICE.send(message);
    },
  };
  let acked = 0;
  const retried: (number | undefined)[] = [];
  const message = {
    id: "m0",
    timestamp: new Date(),
    attempts: 1,
    body,
    ack: () => (acked += 1),
    retry: (options?: QueueRetryOptions) => retried.push(options?.delaySeconds),
  };
  const batch = {
    queue: "heydovo-local-messaging-gateway",
    messages: [message],
    ackAll: () => (acked += 1),
    retryAll: (options?: QueueRetryOptions) => retried.push(options?.delaySeconds),
  };
  const ctx = createExecutionContext();
  await worker.queue(
    batch as unknown as MessageBatch,
    { ...env, TO_USER_SERVICE } as unknown as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { acked, retried, sent };
}
const DONE = { acked: 1, retried: [] };
const RETRIED = { acked: 0, retried: [900], sent: [] };

/** Runs `work` while `lock` (one or more statements) holds, then lets go. */
const whileLocked = <T>(lock: string, values: unknown[], work: () => Promise<T>): Promise<T> =>
  inspect(async (client) => {
    await client.query("begin");
    try {
      await client.query(lock, values);
      return await work();
    } finally {
      await client.query("rollback");
    }
  });

/** The connections of this service's role that a lock holds up. */
const blocked = (count: number) =>
  vi.waitFor(
    async () => {
      const rows = await sql<{ pid: number }>(
        `select pid from pg_stat_activity
         where usename = 'svc_messaging_app' and wait_event_type = 'Lock'`,
      );
      expect(rows).toHaveLength(count);
      return rows.map((r) => r.pid);
    },
    { timeout: 4_000, interval: 50 },
  );

describe.skipIf(setup.skip !== undefined)(
  `a closed account's messages, with user-service's real Worker${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("user.closed on the real inbox: that number's messages go, everyone else's and later ones stay, and user-service drops the number", async () => {
      const mine = phone();
      const other = phone();
      const photo = await messages(mine, Date.now() - DAY);
      const otherPhoto = await messages(other, Date.now() - DAY);
      const closed = await closing(mine);
      // The number's next owner, after the closing.
      const later = await messages(mine, Date.now());
      expect(await kept(mine)).toEqual({ ...ALL, inbound: 4, outbound: 2, usage: 2 });

      await bindings.INBOX.send(event(closed));
      await recorded(closed);

      // Our copy of the text sent within a day of the closing goes too (D-120 item 3); the day's
      // model use is the closing's own day unless midnight UTC fell between the two.
      const left = await kept(mine);
      expect(left).toMatchObject({ inbound: 2, outbound: 0, contacts: 1, optOuts: 1 });
      expect(await hasPhoto(photo)).toBe(false);
      expect(await hasPhoto(later)).toBe(true);
      expect(await kept(other)).toEqual(ALL);
      expect(await hasPhoto(otherPhoto)).toBe(true);
    });

    it("delivered again, before and after the number is dropped: erased once, answered the same; once every service has answered, nothing", async () => {
      const mine = phone();
      await messages(mine, Date.now() - DAY);
      const closed = await closing(mine);
      const body = event(closed);
      // Neither answer has reached user-service, so the second delivery is given the number too.
      const first = await deliver(body, { hold: true });
      expect(first).toMatchObject(DONE);
      expect(await kept(mine)).toEqual(NONE);
      const second = await deliver(body, { hold: true });
      expect(await request(closed)).toEqual(waiting(closed));
      for (const answer of [...first.sent, ...second.sent]) {
        await bindings.TO_USER_SERVICE.send(answer);
      }
      await recorded(closed);
      const third = await deliver(body);
      for (const again of [second, third]) {
        expect(again).toMatchObject(DONE);
        expect(again.sent.map((e) => [e.type, e.idempotencyKey, e.data])).toEqual(
          first.sent.map((e) => [e.type, e.idempotencyKey, e.data]),
        );
      }
      expect(first.sent).toHaveLength(1);
      expect(privacyEvents["privacy.erasure_completed"].data.parse(first.sent[0]?.data)).toEqual({
        userId: closed.userId,
        service: "messaging-gateway",
      });
      expect(await request(closed)).toEqual(ANSWERED);

      await sql(
        `update users.privacy_requests set status = 'completed', completed_at = now()
         where user_id = $1`,
        [closed.userId],
      );
      expect(await deliver(body)).toEqual({ ...DONE, sent: [] });
    });

    it("two deliveries at the same moment: erased once, both answer the same, recorded once", async () => {
      const mine = phone();
      const photo = await messages(mine, Date.now() - DAY);
      const closed = await closing(mine);
      const body = event(closed);
      const both = await whileLocked(
        "select 1 from messaging.inbound_messages where from_e164 = $1 for update",
        [mine],
        async () => {
          const running = [deliver(body), deliver(body)];
          // Both have the number and wait to delete the same rows.
          await blocked(2);
          return running;
        },
      );
      const [a, b] = await Promise.all(both);
      expect(a).toMatchObject(DONE);
      expect(b).toMatchObject(DONE);
      await recorded(closed);
      const answers = [...(a?.sent ?? []), ...(b?.sent ?? [])];
      expect(answers).toHaveLength(2);
      expect(new Set(answers.map((e) => e.idempotencyKey)).size).toBe(1);
      expect(await kept(mine)).toEqual(NONE);
      expect(await hasPhoto(photo)).toBe(false);
    });

    it("cut off between the deletes and the answer: every row is still there, nothing is answered, and the next delivery finishes", async () => {
      const mine = phone();
      const photo = await messages(mine, Date.now() - DAY);
      const closed = await closing(mine);
      const body = event(closed);
      // Only writing the answer waits here: the last delete is on the outbox too, so a lock on the
      // whole table would stop the deletes before they are done.
      await sql(`create function messaging.it_hold() returns trigger language plpgsql as
        $$ begin perform pg_advisory_xact_lock(7); return new; end $$`);
      await sql(`create trigger it_hold before insert on messaging.outbox
        for each row execute function messaging.it_hold()`);
      try {
        await whileLocked("select pg_advisory_xact_lock(7)", [], async () => {
          const running = deliver(body);
          const [pid] = await blocked(1);
          expect(await kept(mine)).toEqual(ALL);
          await sql("select pg_terminate_backend($1)", [pid]);
          expect(await running).toEqual(RETRIED);
        });
      } finally {
        await sql("drop trigger it_hold on messaging.outbox");
        await sql("drop function messaging.it_hold()");
      }
      // The photos go first, so the rows that name them are what a later delivery needs.
      expect(await hasPhoto(photo)).toBe(false);
      expect(await kept(mine)).toEqual(ALL);
      expect(await request(closed)).toEqual(waiting(closed));

      expect(await deliver(body)).toMatchObject(DONE);
      await recorded(closed);
      expect(await kept(mine)).toEqual(NONE);
    });

    it("user-service cannot reach its database, then answers too late: retried 15 minutes later, nothing erased, the request still open; then erased", async () => {
      const mine = phone();
      const photo = await messages(mine, Date.now() - DAY);
      const closed = await closing(mine);
      const body = event(closed);
      const untouched = async () => {
        expect(await kept(mine)).toEqual(ALL);
        expect(await hasPhoto(photo)).toBe(true);
        expect(await request(closed)).toEqual(waiting(closed));
      };

      await sql("alter role svc_user_app nologin");
      try {
        expect(await deliver(body)).toEqual(RETRIED);
      } finally {
        await sql("alter role svc_user_app login");
      }
      await untouched();

      const late = await whileLocked(
        "lock table users.privacy_requests in access exclusive mode",
        [],
        () => deliver(body),
      );
      expect(late).toEqual(RETRIED);
      await untouched();

      expect(await deliver(body)).toMatchObject(DONE);
      await recorded(closed);
      expect(await kept(mine)).toEqual(NONE);
    });

    it("an account with no number is answered; one user-service knows no closing of is not, and neither erases anything", async () => {
      const someone = phone();
      await messages(someone, Date.now() - DAY);
      const none = await closing(undefined);
      expect(await deliver(event(none))).toMatchObject(DONE);
      await recorded(none);
      const forged = event({ userId: uuidv7(), number: someone, closedAt: Date.now() });
      expect(await deliver(forged)).toEqual({ ...DONE, sent: [] });
      expect(await kept(someone)).toEqual(ALL);
    });
  },
);
