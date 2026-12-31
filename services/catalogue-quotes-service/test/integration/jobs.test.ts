import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { SYSTEM } from "../../src/deps";
import { EMBED_TRIES, runEmbeddings } from "../../src/jobs";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import { expireQuotes } from "../../src/quotes";
import type { Store } from "../../src/store";
import type { Integration } from "./global-setup";

/**
 * The minute job on real Postgres, as svc_catalogue_app under RLS: what the in-memory store cannot
 * show (two transactions at once, the order rows are taken in, a row the database refuses). Every
 * embedding is a paid call once an embedder is connected; none is, so the tests' own stands in for
 * it, counts the calls and reaches nothing outside.
 */
const setup: Integration = inject("integration");
const bindings = env as unknown as Env & { INSPECT_DB: Hyperdrive };

async function inspect<Row>(text: string, values: unknown[] = []): Promise<Row[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as Row[];
  } finally {
    await client.end();
  }
}

const NOW = new Date("2026-12-23T12:00:00.000Z");
const ago = (minutes: number) => new Date(+NOW - minutes * 60_000).toISOString();

/** A listing waiting since `minutes` ago, already tried `attempts` times. */
async function waiting(entityId: string, minutes: number, attempts = 0): Promise<string> {
  await inspect(
    `insert into catalogue.embedding_jobs (id, entity, entity_id, vendor_id, requested_at, next_at,
      attempts) values ($1, 'product', $2, $3, $4, $4, $5)`,
    [uuidv7(), entityId, uuidv7(), ago(minutes), attempts],
  );
  return entityId;
}

/** Something one side of a test waits for until the other gives it. */
function signal(): { given: Promise<void>; give: () => void } {
  let give: () => void = () => undefined;
  const given = new Promise<void>((resolve) => {
    give = resolve;
  });
  return {
    given,
    give: () => {
      give();
    },
  };
}

const store = () =>
  postgresStore(
    hyperdriveConnect(
      bindings.HYPERDRIVE,
      createLogger({ service: "catalogue-quotes-service", correlationId: uuidv7() }),
    ),
  );

describe.skipIf(setup.skip !== undefined)("the embedding job's claim", () => {
  const claim = (limit: number) =>
    store().tx(SYSTEM, (tx) => tx.claimEmbeddingJobs(NOW, EMBED_TRIES, limit), "write");

  beforeEach(async () => {
    await inspect("delete from catalogue.embedding_jobs");
  });

  it("two runs at once take a listing once", async () => {
    const id = await waiting(uuidv7(), 5);
    const held = signal();
    const taken = signal();
    const a = store().tx(
      SYSTEM,
      async (tx) => {
        const claims = await tx.claimEmbeddingJobs(NOW, EMBED_TRIES, 20);
        taken.give();
        await held.given;
        return claims;
      },
      "write",
    );
    await taken.given;
    const b = claim(20);
    // The second run is really waiting for the first one's row before the first commits.
    await vi.waitFor(
      async () => {
        const rows = await inspect<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and query like '%catalogue.embedding_jobs%'`,
        );
        expect(rows[0]?.n).toBe(1);
      },
      { timeout: 10_000, interval: 100 },
    );
    held.give();
    expect((await a).map((c) => [c.entityId, c.attempts])).toEqual([[id, 1]]);
    expect(await b).toEqual([]);
  });

  it("takes the listing waiting longest, whatever its id, and none that is out of tries", async () => {
    const [low, middle, high] = [uuidv7(), uuidv7(), uuidv7()].sort() as [string, string, string];
    await waiting(low, 1);
    await waiting(middle, 90, EMBED_TRIES);
    await waiting(high, 60);
    expect((await claim(1)).map((c) => c.entityId)).toEqual([high]);
    expect((await claim(1)).map((c) => c.entityId)).toEqual([low]);
    expect(await claim(1)).toEqual([]);
  });
});

/** What a run logged, and the logger that keeps it. */
function logged() {
  const lines: Record<string, unknown>[] = [];
  return {
    lines,
    said: (message: string) => lines.filter((l) => l["message"] === message),
    logger: (correlationId: string) =>
      createLogger({
        service: "catalogue-quotes-service",
        correlationId,
        sink: (line) => lines.push(JSON.parse(line) as Record<string, unknown>),
      }),
  };
}

describe.skipIf(setup.skip !== undefined)("an embedding is never paid for twice (D-252)", () => {
  const MINUTE = 60_000;
  let clock = +NOW;
  let calls: string[] = [];

  /** One run of the job; `embed` is the paid call, noted before anything else happens in it. */
  const run = (
    embed: (text: string) => Promise<number[]> = () => Promise.resolve([1]),
    options: { store?: Store; logger?: ReturnType<typeof logged>["logger"] } = {},
  ) =>
    runEmbeddings(
      {
        store: options.store ?? store(),
        now: () => clock,
        logger: options.logger ?? logged().logger,
        embedder: {
          model: "it",
          embed: (text) => {
            calls.push(text);
            return embed(text);
          },
        },
      },
      uuidv7(),
    );
  const nameOf = (text: string) => text.split(". ")[0];

  /** Listings waiting for their embedding, the first the longest. */
  async function listed(names: readonly string[]): Promise<string[]> {
    const ids: string[] = [];
    for (const [i, name] of names.entries()) {
      const id = uuidv7();
      await inspect(
        `insert into catalogue.products (id, vendor_id, location_id, name, category, price_cents,
           tax_category, in_stock) values ($1, $2, $3, $4, 'groceries', 899, 'basic_grocery', true)`,
        [id, uuidv7(), uuidv7(), name],
      );
      ids.push(await waiting(id, 100 - i));
    }
    return ids;
  }
  const jobs = () => inspect("select entity_id, attempts from catalogue.embedding_jobs");

  beforeEach(async () => {
    clock = +NOW;
    calls = [];
    await inspect("delete from catalogue.embedding_jobs");
  });

  it("a run that waited while another took a listing goes on with the others that are due", async () => {
    const names = Array.from({ length: 22 }, (_, i) => `Fish ${String(i)}`);
    await listed(names);
    const held = signal();
    const taken = signal();
    let first = true;
    const real = store();
    // The first run stops inside the transaction of its first claim until the test lets it go on.
    const slow: Store = {
      tx: (actor, work, access) =>
        real.tx(
          actor,
          (tx) =>
            work({
              ...tx,
              claimEmbeddingJobs: async (...args) => {
                const claims = await tx.claimEmbeddingJobs(...args);
                if (first) {
                  first = false;
                  taken.give();
                  await held.given;
                }
                return claims;
              },
            }),
          access,
        ),
    };
    const a = run(undefined, { store: slow });
    await taken.given;
    const b = run();
    await vi.waitFor(
      async () => {
        const rows = await inspect<{ n: number }>(
          `select count(*)::int as n from pg_stat_activity
            where wait_event_type = 'Lock' and usename = 'svc_catalogue_app'`,
        );
        expect(rows[0]?.n).toBe(1);
      },
      { timeout: 4_000, interval: 50 },
    );
    held.give();
    const done = await Promise.all([a, b]);
    // One run does at most 20: the one that waited did the rest, and nothing was paid for twice.
    expect(calls.map(nameOf).sort()).toEqual([...names].sort());
    expect(done[0] + done[1]).toBe(22);
    expect(done[1]).toBeGreaterThanOrEqual(2);
    expect(await jobs()).toEqual([]);
  });

  it("a slow run holds no listing it has not reached: another takes it, and it is paid for once", async () => {
    const names = ["Fish 0", "Fish 1", "Fish 2", "Fish 3", "Fish 4"];
    await listed(names);
    // Four minutes a call. The second run comes at minute 11, during the third call.
    await run(async () => {
      if (calls.length === 3) {
        clock += 3 * MINUTE;
        await run();
        clock += MINUTE;
      } else clock += 4 * MINUTE;
      return [1];
    });
    expect(calls.map(nameOf).sort()).toEqual(names);
    expect(await jobs()).toEqual([]);
  });

  it("a run that dies between the call and the save, every time, costs five calls and is said aloud", async () => {
    const [id] = await listed(["Stockfish head"]);
    const log = logged();
    // The minutes the tries are due at, then the end of the wait after the last one.
    for (const minute of [0, 1, 10, 50, 210, 850, 3_409, 3_410, 10_000]) {
      clock = +NOW + minute * MINUTE;
      const paid = signal();
      const dies = run(
        () => {
          paid.give();
          return new Promise(() => undefined);
        },
        { logger: log.logger },
      );
      await Promise.race([dies, paid.given]);
      if (minute === 3_409) expect(await jobs()).toEqual([{ entity_id: id, attempts: 5 }]);
    }
    expect(calls).toHaveLength(EMBED_TRIES);
    expect(log.said("embedding_given_up")).toMatchObject([
      { level: "error", entity: "product", entityId: id },
    ]);
    expect(JSON.stringify(log.lines)).not.toContain("Stockfish");
    expect(await jobs()).toEqual([]);
  });

  it("an answer that comes after a newer text's never replaces it", async () => {
    const [id = ""] = await listed(["Fish"]);
    await run(async (text) => {
      if (text.includes("dried")) return [2];
      // The store changes the listing during the call, and the next minute's run is quicker.
      clock += MINUTE;
      await inspect("update catalogue.products set name = 'Fish, dried' where id = $1", [id]);
      await waiting(id, 0);
      await run(() => Promise.resolve([2]));
      return [1];
    });
    expect(
      await inspect("select embedding::text as v from catalogue.embeddings where entity_id = $1", [
        id,
      ]),
    ).toEqual([{ v: "[2]" }]);
    expect(await jobs()).toEqual([]);
  });
});

describe.skipIf(setup.skip !== undefined)("quotes past their validity (D-252)", () => {
  /** Quoted, their validity over since `minutes` ago. */
  const quoted = (vendorId: string, n: number, minutes: number) =>
    inspect<{ id: string }>(
      `insert into catalogue.quote_requests (id, user_id, vendor_id, description, status,
         amount_cents, valid_until, quoted_at)
       select id, id, $1, 'Water under the kitchen sink', 'quoted',
         24000, now() - $3 * interval '1 minute', now() - interval '3 days'
       from unnest($2::uuid[]) as id returning id`,
      // Version 7, as the service writes them: the event's contract refuses any other.
      [vendorId, Array.from({ length: n }, () => uuidv7()), minutes],
    );

  it("one the database never takes stops no other, is tried once an hour, and is said aloud", async () => {
    const refused = uuidv7();
    const bad = await quoted(refused, 101, 120);
    const fine = uuidv7();
    const good = await quoted(fine, 2, 60);
    const ours = [refused, fine];
    /** The quotes `quote.expired` was written for, one entry an event. */
    const expired = async () =>
      (
        await inspect<{ id: string }>(
          `select envelope -> 'data' ->> 'quoteId' as id from catalogue.outbox
            where type = 'quote.expired' and envelope -> 'data' ->> 'vendorId' = any($1::text[])`,
          [ours],
        )
      )
        .map((e) => e.id)
        .sort();
    const idsOf = (rows: { id: string }[]) => rows.map((q) => q.id).sort();
    await inspect(`create function public.it_refuse() returns trigger language plpgsql as
      $$ begin raise exception 'refused: %', new.description; end $$`);
    await inspect(`create trigger it_refuse before update on catalogue.quote_requests
      for each row when (new.vendor_id = '${refused}' and new.status = 'expired')
      execute function public.it_refuse()`);
    try {
      const log = logged();
      // One clock, so the test does not depend on when the hour changes.
      let clock = Date.now();
      const expire = () =>
        expireQuotes({ store: store(), now: () => clock, logger: log.logger }, uuidv7());
      // 100 a run: the first hundred, then the last one of them with the two that can be saved.
      await expire();
      await expire();
      expect(await expired()).toEqual(idsOf(good));
      const tries = () => log.said("quote_not_expired");
      expect(tries()).toHaveLength(bad.length);
      expect(new Set(tries().map((l) => l["quoteId"]))).toEqual(new Set(bad.map((q) => q.id)));
      expect(tries().every((l) => l["level"] === "error")).toBe(true);
      expect(JSON.stringify(log.lines)).not.toContain("sink");
      // Tried once this hour: the next runs ask for none of them. The next hour, once again each.
      await expire();
      expect(tries()).toHaveLength(bad.length);
      clock += 3_600_000;
      for (let minute = 0; minute < 3; minute += 1) await expire();
      expect(tries()).toHaveLength(2 * bad.length);
    } finally {
      await inspect("drop function public.it_refuse() cascade");
    }
    // Whatever refused it is gone: two hours on, two runs at once end each one once.
    const later = Date.now() + 2 * 3_600_000;
    await Promise.all(
      [1, 2].map(() =>
        expireQuotes({ store: store(), now: () => later, logger: logged().logger }, uuidv7()),
      ),
    );
    await expireQuotes({ store: store(), now: () => later, logger: logged().logger }, uuidv7());
    expect(await expired()).toEqual(idsOf([...bad, ...good]));
  }, 60_000);
});
