import { env } from "cloudflare:workers";
import { Client } from "pg";
import { beforeEach, describe, expect, inject, it, vi } from "vitest";

import { hyperdriveConnect, postgresStore } from "../../src/db";
import { SYSTEM } from "../../src/deps";
import { EMBED_TRIES } from "../../src/jobs";
import { uuidv7 } from "../../src/lib/ids";
import { createLogger } from "../../src/lib/logger";
import type { Integration } from "./global-setup";

/**
 * The embedding job's claim on real Postgres, as svc_catalogue_app under RLS: what the in-memory
 * store cannot show (two transactions at once, and the order rows are taken in). Every claim is a
 * paid call once an embedder is connected.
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

describe.skipIf(setup.skip !== undefined)("the embedding job's claim", () => {
  const store = () =>
    postgresStore(
      hyperdriveConnect(
        bindings.HYPERDRIVE,
        createLogger({ service: "catalogue-quotes-service", correlationId: uuidv7() }),
      ),
    );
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
