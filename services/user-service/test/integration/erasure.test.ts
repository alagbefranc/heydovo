import { privacyEvents, USER_MESSAGING_ENTRYPOINT, userServiceMethods } from "@heydovo/contracts";
import { buildEnvelope, createRpcClient } from "@heydovo/sdk";
import type { RpcStub } from "@heydovo/sdk";
import { createExecutionContext, createMessageBatch, getQueueResult } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { noServedArea, SYSTEM } from "../../src/deps";
import type { ReviewItems } from "../../src/deps";
import { createHandlers } from "../../src/handlers";
import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { ERASING_SERVICES, recordErasureAnswer } from "../../src/privacy";
import type { Integration } from "./global-setup";

/**
 * D-119 and the daily job against Postgres as `svc_user_app` under RLS (D-126): the number a closing
 * leaves with its delete request, read as messaging-gateway will (a real binding to
 * `MessagingErasureApi` on the Wrangler bundle, through the packages/sdk client), dropped by its
 * `privacy.erasure_completed` on the Worker's own queue handler; repeats, answers at the same moment
 * and two daily runs at once on real connections. The closing and the daily job run in-process on
 * the Worker's real store: over the binding closeAccount answers UNAVAILABLE until order-booking can
 * say whether orders are open, and the review queue is not built (src/deps.ts).
 */

const setup: Integration = inject("integration");

interface Bindings {
  MESSAGING_API: RpcStub & Fetcher;
  HYPERDRIVE: Hyperdrive;
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as Bindings;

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

const lines: string[] = [];
const logger = (correlationId: string) =>
  createLogger({ service: "user-service", correlationId, sink: (line) => lines.push(line) });
const store = () => postgresStore(hyperdriveConnect(bindings.HYPERDRIVE, logger(uuidv7())));

/** The Worker's handlers, with no open orders and this review queue. */
const handlers = (
  reviewItems: ReviewItems = { openErasureOverdue: () => Promise.resolve() },
  now = () => Date.now(),
) =>
  createHandlers({
    store: store(),
    now,
    logger,
    geocoder: undefined,
    servedArea: noServedArea,
    openOrders: { hasOpen: () => Promise.resolve(false) },
    reviewItems,
  });

const call = () => ({ correlationId: uuidv7() });
const key = () => `it-${uuidv7()}`;
let next = 1_000 + Math.floor(Math.random() * 3_000);
const phone = () => `+1204555${String(next++).padStart(4, "0")}`;

async function pending(phoneE164: string): Promise<string> {
  const { user } = (await handlers().createPending(
    { phoneE164, idempotencyKey: key() },
    call(),
  )) as { user: { userId: string } };
  return user.userId;
}
const close = (userId: string, h = handlers()) =>
  h.closeAccount({ userId, mode: "delete", idempotencyKey: key() }, call());

const gateway = () =>
  createRpcClient(userServiceMethods, bindings.MESSAGING_API, {
    caller: "messaging-gateway",
    methods: USER_MESSAGING_ENTRYPOINT.methods,
    sleep: () => Promise.resolve(),
  });
const target = (userId: string) => gateway().getErasureTarget({ userId }, call());

const answered = (userId: string, service: (typeof ERASING_SERVICES)[number]) =>
  JSON.parse(
    JSON.stringify(
      buildEnvelope(
        privacyEvents["privacy.erasure_completed"],
        {
          data: { userId, service },
          actor: { kind: "system" },
          correlationId: uuidv7(),
          idempotencyKey: key(),
        },
        Date.now,
      ),
    ),
  ) as unknown;

/** On the ordinary inbox, where every erasing service's answer arrives. */
async function deliver(bodies: unknown[]) {
  const batch = createMessageBatch(
    "heydovo-local-user-service",
    bodies.map((b, i) => ({ id: `m${String(i)}`, timestamp: Date.now(), attempts: 1, body: b })),
  );
  const ctx = createExecutionContext();
  await worker.queue(batch, env);
  return getQueueResult(batch, ctx);
}

const request = async (userId: string) =>
  (
    await sql<{ id: string; status: string; phone: string | null; answers: string[] }>(
      `select r.id, r.status, r.phone_e164 as phone,
         array(select a.service from users.erasure_answers a where a.request_id = r.id
               order by a.service) as answers
       from users.privacy_requests r where r.user_id = $1 and r.kind = 'delete'`,
      [userId],
    )
  )[0];

const refusal = (promise: Promise<unknown>): Promise<string> =>
  promise.then(
    () => "answered",
    (error: unknown) => (error as { code: string }).code,
  );

describe.skipIf(setup.skip !== undefined)(
  `the number to erase and the daily job on the real database${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("messaging-gateway reads the number until it has answered; its next owner is untouched", async () => {
      const number = phone();
      const first = await pending(number);
      expect(await refusal(target(first))).toBe("NOT_FOUND");
      expect(await refusal(target(uuidv7()))).toBe("NOT_FOUND");
      await close(first);
      await expect(target(first)).resolves.toEqual({ phoneE164: number });
      // The number is free at once (users.phone_e164 is unique), also while it is still held.
      const second = await pending(number);
      expect(second).not.toBe(first);
      expect(await refusal(target(second))).toBe("NOT_FOUND");

      const event = answered(first, "messaging-gateway");
      expect((await deliver([event])).explicitAcks).toEqual(["m0"]);
      await expect(target(first)).resolves.toEqual({});
      // Redelivered twice in one batch, and sent again as another event: acked, nothing changes.
      const again = await deliver([event, event, answered(first, "messaging-gateway")]);
      expect(again.explicitAcks).toEqual(["m0", "m1", "m2"]);
      expect(await request(first)).toMatchObject({
        status: "open",
        phone: null,
        answers: ["messaging-gateway", "user-service"],
      });
      expect(await sql("select id from users.users where phone_e164 = $1", [number])).toEqual([
        { id: second },
      ]);
      // In no event this service wrote about either account, and in no log.
      expect(
        await sql("select 1 from users.outbox where envelope::text like $1", [`%${number}%`]),
      ).toEqual([]);
      expect(lines.join("\n")).not.toContain(number.slice(1));
    });

    it("every service's answer at the same moment completes the request, once", async () => {
      const userId = await pending(phone());
      await close(userId);
      const events = ERASING_SERVICES.filter((s) => s !== "user-service").map((service) =>
        answered(userId, service),
      );
      // Each twice, all at once, each on its own connection.
      const results = await Promise.all([...events, ...events].map((event) => deliver([event])));
      expect(results.every((r) => r.retryMessages.length === 0)).toBe(true);
      expect(await request(userId)).toMatchObject({
        status: "completed",
        phone: null,
        answers: [...ERASING_SERVICES],
      });
      expect(await refusal(target(userId))).toBe("NOT_FOUND");
    });

    it("of two last answers, the second waits for the first and sees it", async () => {
      const userId = await pending(phone());
      await close(userId);
      const last = ["messaging-gateway", "order-booking-service"] as const;
      await deliver(
        ERASING_SERVICES.filter(
          (s) => s !== "user-service" && !(last as readonly string[]).includes(s),
        ).map((service) => answered(userId, service)),
      );
      const s = store();
      let second: Promise<void> | undefined;
      await s.tx(
        SYSTEM,
        async (tx) => {
          await recordErasureAnswer(tx, userId, last[0], new Date());
          // Starts while the first has read the answers and not committed.
          second = s.tx(
            SYSTEM,
            (other) => recordErasureAnswer(other, userId, last[1], new Date()),
            "write",
          );
          await new Promise((done) => setTimeout(done, 500));
        },
        "write",
      );
      await second;
      expect(await request(userId)).toMatchObject({ status: "completed" });
    });

    it("two daily runs at once: each person erased and flagged once; a third run changes nothing", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 5; i += 1) {
        const userId = await pending(phone());
        await close(userId);
        // As a closing whose own erasure failed eight days ago left it.
        await sql(
          `insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
           values ($1, $2, '100 Main St', 'Winnipeg', 'MB', 'R3C 1A1',
             'SRID=4326;POINT(-97.1384 49.8951)', true)`,
          [uuidv7(), userId],
        );
        await sql(
          `delete from users.erasure_answers where request_id in
             (select id from users.privacy_requests where user_id = $1)`,
          [userId],
        );
        await sql(
          `update users.privacy_requests set created_at = created_at - interval '8 days',
             due_at = due_at - interval '8 days' where user_id = $1`,
          [userId],
        );
        ids.push(userId);
      }
      // The review queue opens one item per request id (src/deps.ts ReviewItems).
      const items = new Map<string, { userId: string; missing: string[] }>();
      let asked = 0;
      const h = handlers({
        openErasureOverdue: async ({ requestId, ...item }) => {
          asked += 1;
          await new Promise((done) => setTimeout(done, 50));
          items.set(requestId, item);
        },
      });
      const events = async () => (await sql("select id from users.outbox order by id")).length;
      const before = await events();
      await Promise.all([h.runDaily(uuidv7()), h.runDaily(uuidv7())]);
      const state = () =>
        sql(
          `select r.user_id, r.status, r.overdue_flagged_at, r.phone_e164 is not null as held,
             (select count(*)::int from users.erasure_answers a where a.request_id = r.id) as answers,
             (select count(*)::int from users.addresses a where a.user_id = r.user_id) as addresses
           from users.privacy_requests r where r.user_id = any($1) order by r.user_id`,
          [ids],
        );
      const after = await state();
      expect(after).toHaveLength(5);
      for (const row of after) {
        expect(row).toMatchObject({ status: "open", held: true, answers: 1, addresses: 0 });
        expect(row["overdue_flagged_at"]).not.toBeNull();
      }
      const mine = [...items.values()].filter((item) => ids.includes(item.userId));
      expect(mine).toHaveLength(5);
      for (const item of mine) {
        expect(item.missing).toEqual(ERASING_SERVICES.filter((s) => s !== "user-service"));
      }
      const askedByTwo = asked;
      await h.runDaily(uuidv7());
      expect(asked).toBe(askedByTwo);
      expect(await state()).toEqual(after);
      expect(await events()).toBe(before);
    });

    it("a person whose row cannot be locked is left for the next day; the one after is erased", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 2; i += 1) {
        const userId = await pending(phone());
        await close(userId);
        await sql(
          `delete from users.erasure_answers where request_id in
             (select id from users.privacy_requests where user_id = $1)`,
          [userId],
        );
        ids.push(userId);
      }
      const [stuck, other] = ids as [string, string];
      lines.length = 0;
      await inspect(async (client) => {
        await client.query("begin");
        await client.query("select 1 from users.users where id = $1 for update", [stuck]);
        await expect(handlers().runDaily(uuidv7())).rejects.toThrow("daily job failed: erase_own");
        await client.query("rollback");
      });
      expect((await request(stuck))?.answers).toEqual([]);
      expect((await request(other))?.answers).toEqual(["user-service"]);
      const logged = lines.join("\n");
      expect(logged).toContain("erase_own_failed");
      expect(logged).not.toContain(stuck);
      await handlers().runDaily(uuidv7());
      expect((await request(stuck))?.answers).toEqual(["user-service"]);
    });
  },
);
