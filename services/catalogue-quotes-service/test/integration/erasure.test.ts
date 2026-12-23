import {
  catalogueQuotesEvents,
  privacyEvents,
  userServiceEvents,
  vendorServiceEvents,
} from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it, vi } from "vitest";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * D-212, for real: what this service writes leaves through real local queues to every consumer the
 * contract names, and a closed account's quote requests are erased and answered. `user.closed`
 * arrives on this Worker's own inbox queue, as user-service's publisher will send it, and
 * user-service's real Worker records the answer against the open delete request. Real Postgres,
 * each service on its own role under RLS. The closed account itself is seeded as the superuser
 * (closing one needs its owner's code), and `inspect` reads rows no method shows.
 */

const setup: Integration = inject("integration");
const bindings = env as unknown as Env & { INSPECT_DB: Hyperdrive; INBOX: Queue; SINK: Fetcher };

type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
const stubs = exports as unknown as Record<string, Stub>;
async function call(entrypoint: string, method: string, input: unknown): Promise<unknown> {
  const fn = stubs[entrypoint]?.[method];
  if (fn === undefined) throw new Error(`no ${entrypoint}.${method}`);
  return await fn(input, { correlationId: uuidv7() });
}

async function inspect<Row = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<Row[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as Row[];
  } finally {
    await client.end();
  }
}

/** Queues deliver in batches, about a second apart here. */
const eventually = <T>(check: () => Promise<T>) =>
  vi.waitFor(check, { timeout: 20_000, interval: 200 });

interface Arrived {
  queue: string;
  envelope: { id: string; type: string; data: Record<string, unknown> };
}
const arrived = async (type: string, about: Record<string, unknown>): Promise<string[]> =>
  (await (await bindings.SINK.fetch("http://sink/")).json<Arrived[]>())
    .filter(
      ({ envelope }) =>
        envelope.type === type &&
        Object.entries(about).every(([field, value]) => envelope.data[field] === value),
    )
    .map(({ queue }) => queue)
    .sort();
const inboxes = (def: { consumers: readonly string[] }) =>
  def.consumers.map((consumer) => `heydovo-local-${consumer}`).sort();

const about = () => ({
  actor: { kind: "system" as const },
  correlationId: uuidv7(),
  idempotencyKey: `it-${uuidv7()}`,
});
const wire = (envelope: unknown): unknown => JSON.parse(JSON.stringify(envelope));
const closing = (userId: string) =>
  wire(
    buildEnvelope(
      userServiceEvents["user.closed"],
      {
        data: {
          userId,
          mode: "delete",
          closedAt: new Date().toISOString(),
          erasureDueAt: new Date(Date.now() + 29 * 86_400_000).toISOString(),
        },
        ...about(),
      },
      () => Date.now(),
    ),
  );

/** A closed account with its open delete request, as user-service's `closeAccount` leaves it. */
async function closedAccount(userId: string): Promise<string> {
  const requestId = uuidv7();
  await inspect(
    `insert into users.users (id, status, closed_at, close_mode)
     values ($1, 'closed', now(), 'delete')`,
    [userId],
  );
  await inspect(
    `insert into users.privacy_requests (id, user_id, kind, mode, due_at)
     values ($1, $2, 'delete', 'delete', now() + interval '29 days')`,
    [requestId, userId],
  );
  return requestId;
}
const answers = async (requestId: string) =>
  (
    await inspect<{ service: string }>(
      "select service from users.erasure_answers where request_id = $1",
      [requestId],
    )
  ).map((row) => row.service);
/** One event through this Worker's queue handler, on its real bindings; what its message was told. */
async function deliver(body: unknown, on: unknown = env): Promise<string[]> {
  const outcomes: string[] = [];
  await worker.queue(
    {
      queue: "heydovo-local-catalogue-quotes-service",
      messages: [
        {
          id: uuidv7(),
          timestamp: new Date(),
          body,
          attempts: 1,
          ack: () => outcomes.push("ack"),
          retry: () => outcomes.push("retry"),
        },
      ],
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as never,
    on as never,
  );
  return outcomes;
}
const everyMinute = (on: unknown = env) =>
  worker.scheduled(
    { cron: "* * * * *", scheduledTime: Date.now(), noRetry: () => undefined },
    on as never,
  );

/** Runs `during` while a transaction of the test's own holds what `text` locks, then lets go. */
async function holding(text: string, values: unknown[], during: () => Promise<void>) {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    await client.query("begin");
    await client.query(text, values);
    await during();
  } finally {
    await client.query("rollback");
    await client.end();
  }
}
/** Until `n` of this service's transactions wait for a lock, or `work` is over (it never waited). */
async function stopped(n: number, work: Promise<unknown>): Promise<void> {
  let over = false;
  const done = () => (over = true);
  work.then(done, done);
  await eventually(async () => {
    const [row] = await inspect<{ n: number }>(
      `select count(*)::int as n from pg_stat_activity
        where usename = 'svc_catalogue_app' and wait_event_type = 'Lock'`,
    );
    expect(over || row?.n === n).toBe(true);
  });
}
const waiting = (userId: string) =>
  inspect<{ type: string; last_error: string | null }>(
    "select type, last_error from catalogue.outbox where envelope->'data'->>'userId' = $1",
    [userId],
  );

describe.skipIf(setup.skip !== undefined)(
  `a closed account and the outbox, real queues and Workers${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    if (setup.skip !== undefined) return;
    const { ids } = setup;

    /** A service vendor this service has heard is approved, on its inbox as vendor-service sends it. */
    const approvedVendor = async () => {
      const vendorId = uuidv7();
      await bindings.INBOX.send(
        wire(
          buildEnvelope(
            vendorServiceEvents["vendor.approved"],
            { data: { vendorId, kind: "service", status: "approved" }, ...about() },
            () => Date.now(),
          ),
        ),
      );
      await eventually(async () => {
        expect(
          await inspect("select status from catalogue.vendor_signals_cache where vendor_id = $1", [
            vendorId,
          ]),
        ).toEqual([{ status: "approved" }]);
      });
      return vendorId;
    };
    const ask = async (vendorId: string, userId: string, idempotencyKey = `it-${uuidv7()}`) =>
      (
        (await call("AgentOrchestratorApi", "createQuoteRequest", {
          userId,
          vendorId,
          description: "Water under the kitchen sink",
          photoKeys: ["inbound/it-message/0"],
          idempotencyKey,
        })) as { quoteId: string }
      ).quoteId;
    /** The vendor quotes it, with a note as personal as a vendor may write. */
    const submit = (vendorId: string, quoteId: string) =>
      call("VendorPortalApi", "submitQuote", {
        quoteId,
        actor: {
          kind: "vendor",
          id: uuidv7(),
          vendorId,
          role: "owner",
          locationIds: [uuidv7()],
          vendorStatus: "approved",
          via: "portal",
        },
        amountCents: 24_000,
        validUntil: new Date(Date.now() + 86_400_000).toISOString(),
        note: "Ring Ada at the back door",
        idempotencyKey: `it-${uuidv7()}`,
      });
    const QUOTE = `id, description, photo_keys, vendor_note, status, amount_cents,
      valid_until is not null as valid, decided_at is not null as decided,
      erased_at is not null as erased`;
    const quote = async (id: string) =>
      (await inspect(`select ${QUOTE} from catalogue.quote_requests where id = $1`, [id]))[0];
    const quotesOf = (userId: string) =>
      inspect(`select ${QUOTE} from catalogue.quote_requests where user_id = $1`, [userId]);
    /** What is left of a request nobody had quoted. */
    const ERASED = {
      description: null,
      photo_keys: [],
      vendor_note: null,
      status: "expired",
      amount_cents: null,
      valid: false,
      decided: true,
      erased: true,
    };
    const keyed = (userId: string) =>
      inspect("select method from catalogue.idempotency where user_id = $1", [userId]);

    it("user.closed on the inbox, delivered twice: the user's quote requests are erased, another's are not, and user-service records the answer", async () => {
      const vendorId = await approvedVendor();
      const [userId, otherId] = [uuidv7(), uuidv7()];
      const requestId = await closedAccount(userId);
      const [mine, others] = [await ask(vendorId, userId), await ask(vendorId, otherId)];
      expect(await quote(mine)).toMatchObject({ erased: false, photo_keys: [expect.any(String)] });
      expect(await keyed(userId)).toHaveLength(1);

      const closed = closing(userId);
      await bindings.INBOX.send(closed);
      await bindings.INBOX.send(closed);
      await eventually(async () => {
        expect(await answers(requestId)).toEqual(["catalogue-quotes-service"]);
      });

      expect(await quote(mine)).toEqual({ id: mine, ...ERASED });
      expect(await keyed(userId)).toEqual([]);
      expect(await quote(others)).toMatchObject({
        description: "Water under the kitchen sink",
        photo_keys: ["inbound/it-message/0"],
        erased: false,
      });
      expect(await keyed(otherId)).toHaveLength(1);
      // Nothing of this user is left waiting to be sent.
      await eventually(async () => {
        expect(await waiting(userId)).toEqual([]);
      });
    });

    it("what a call writes reaches the inbox of every service the contract names, once, and leaves the outbox", async () => {
      const userId = uuidv7();
      const quoteId = await ask(await approvedVendor(), userId);
      const asked = catalogueQuotesEvents["quote.requested"];
      await eventually(async () => {
        expect(await arrived("quote.requested", { quoteId })).toEqual(inboxes(asked));
      });
      await eventually(async () => {
        expect(await waiting(userId)).toEqual([]);
      });

      const actor = {
        kind: "vendor",
        id: uuidv7(),
        vendorId: ids.storeVendorId,
        role: "owner",
        locationIds: [ids.storeLocationId],
        vendorStatus: "approved",
        via: "portal",
      };
      const { productId } = (await call("VendorPortalApi", "upsertProduct", {
        actor,
        locationId: ids.storeLocationId,
        name: "Outbox yam",
        category: "groceries",
        priceCents: 500,
        taxCategory: "basic_grocery",
        inStock: true,
        idempotencyKey: `it-${uuidv7()}`,
      })) as { productId: string };
      await call("VendorPortalApi", "setProductStock", {
        actor,
        productId,
        inStock: false,
        idempotencyKey: `it-${uuidv7()}`,
      });
      await eventually(async () => {
        expect(await arrived("stock.changed", { productId })).toEqual(
          inboxes(catalogueQuotesEvents["stock.changed"]),
        );
      });
    });

    it("an answer whose queue is not bound waits whole in the outbox; the minute's run sends it once it is", async () => {
      const userId = uuidv7();
      const requestId = await closedAccount(userId);
      expect(await deliver(closing(userId), { ...env, TO_USER_SERVICE: undefined })).toEqual([
        "ack",
      ]);
      expect(await waiting(userId)).toEqual([
        { type: privacyEvents["privacy.erasure_completed"].type, last_error: "NO_ROUTE" },
      ]);
      expect(await answers(requestId)).toEqual([]);

      // Its next try is due (seconds later in life).
      await inspect(
        "update catalogue.outbox set available_at = now() where envelope->'data'->>'userId' = $1",
        [userId],
      );
      await everyMinute();
      expect(await waiting(userId)).toEqual([]);
      await eventually(async () => {
        expect(await answers(requestId)).toEqual(["catalogue-quotes-service"]);
      });
    });

    it("the store's note goes too, and what was still open ends quietly: no quote.expired names a closed account", async () => {
      const vendorId = await approvedVendor();
      const [userId, otherId] = [uuidv7(), uuidv7()];
      const [asked, quoted, accepted, others] = [
        await ask(vendorId, userId),
        await ask(vendorId, userId),
        await ask(vendorId, userId),
        await ask(vendorId, otherId),
      ];
      for (const id of [quoted, accepted, others]) await submit(vendorId, id);
      await call("AgentOrchestratorApi", "acceptQuote", {
        userId,
        quoteId: accepted,
        idempotencyKey: `it-${uuidv7()}`,
      });
      expect(await quote(quoted)).toMatchObject({ vendor_note: "Ring Ada at the back door" });

      expect(await deliver(closing(userId))).toEqual(["ack"]);
      expect(await quote(asked)).toEqual({ id: asked, ...ERASED });
      const kept = { ...ERASED, amount_cents: 24_000, valid: true };
      expect(await quote(quoted)).toEqual({ id: quoted, ...kept });
      expect(await quote(accepted)).toEqual({ id: accepted, ...kept, status: "accepted" });
      expect(await quote(others)).toMatchObject({
        status: "quoted",
        vendor_note: "Ring Ada at the back door",
      });

      // Both quotes' validity passes. Without notification-service's queue a quote.expired stays
      // in the outbox, so what the run wrote is there to see.
      await inspect(
        "update catalogue.quote_requests set valid_until = now() - interval '1 hour' where id = any($1::uuid[])",
        [[quoted, others]],
      );
      await everyMinute({ ...env, TO_NOTIFICATION: undefined });
      const types = async (id: string) => (await waiting(id)).map((row) => row.type);
      expect(await types(otherId)).toContain("quote.expired");
      expect(await types(userId)).not.toContain("quote.expired");
    });

    it("an old key retried after the account closed, or a new one, brings nothing back: NOT_FOUND", async () => {
      const vendorId = await approvedVendor();
      const userId = uuidv7();
      const key = `it-${uuidv7()}`;
      const quoteId = await ask(vendorId, userId, key);
      expect(await ask(vendorId, userId, key)).toBe(quoteId);
      expect(await deliver(closing(userId))).toEqual(["ack"]);
      await expect(ask(vendorId, userId, key)).rejects.toMatchObject({ code: "NOT_FOUND" });
      await expect(ask(vendorId, userId)).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(await quotesOf(userId)).toEqual([{ id: quoteId, ...ERASED }]);
      expect(await keyed(userId)).toEqual([]);
    });

    it("a request about to commit when its account closes: the closing waits for it, then erases it", async () => {
      const vendorId = await approvedVendor();
      const userId = uuidv7();
      const key = `it-${uuidv7()}`;
      let request: Promise<string> | undefined;
      let closed: Promise<string[]> | undefined;
      // The request writes everything, then stops on its own key, held here: not committed yet.
      await holding(
        `insert into catalogue.idempotency (method, idempotency_key, request_hash, response)
         values ('createQuoteRequest', $1, repeat('0', 64), '{}')`,
        [key],
        async () => {
          request = ask(vendorId, userId, key);
          await stopped(1, request);
          closed = deliver(closing(userId));
          await stopped(2, closed);
        },
      );
      const quoteId = await request;
      expect(await closed).toEqual(["ack"]);
      expect(await quotesOf(userId)).toEqual([{ id: quoteId, ...ERASED }]);
      expect(await keyed(userId)).toEqual([]);
    });

    it("a request that comes while its account is closing waits for it, then is refused", async () => {
      const vendorId = await approvedVendor();
      const userId = uuidv7();
      const quoteId = await ask(vendorId, userId);
      let request: Promise<unknown> | undefined;
      let closed: Promise<string[]> | undefined;
      // The closing stops on the quote held here, halfway: not committed yet.
      await holding(
        "select id from catalogue.quote_requests where id = $1 for update",
        [quoteId],
        async () => {
          closed = deliver(closing(userId));
          await stopped(1, closed);
          request = ask(vendorId, userId).catch((error: unknown) => error);
          await stopped(2, request);
        },
      );
      expect(await closed).toEqual(["ack"]);
      expect(await request).toMatchObject({ code: "NOT_FOUND" });
      expect(await quotesOf(userId)).toEqual([{ id: quoteId, ...ERASED }]);
      expect(await keyed(userId)).toEqual([]);
    });

    it("requests and a closing all at once, three times: whichever comes first, nothing is left", async () => {
      const vendorId = await approvedVendor();
      for (let round = 0; round < 3; round++) {
        const userId = uuidv7();
        const asks = () => Array.from({ length: 4 }, () => ask(vendorId, userId));
        const before = asks();
        const closed = deliver(closing(userId));
        const requests = await Promise.allSettled([...before, ...asks()]);
        expect(await closed).toEqual(["ack"]);
        for (const r of requests) {
          if (r.status === "rejected") expect(r.reason).toMatchObject({ code: "NOT_FOUND" });
        }
        const made = requests.flatMap((r) => (r.status === "fulfilled" ? [r.value] : []));
        const left = await quotesOf(userId);
        expect(left.map((q) => q["id"]).sort()).toEqual(made.sort());
        for (const q of left) expect(q).toMatchObject(ERASED);
        expect(await keyed(userId)).toEqual([]);
      }
    });
  },
);
