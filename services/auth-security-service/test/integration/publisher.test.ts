import { authSecurityEvents } from "@heydovo/contracts";
import { env } from "cloudflare:workers";
import { Client } from "pg";
import { describe, expect, inject, it } from "vitest";

import { uuidv7 } from "../../src/lib/ids";
import type { Integration } from "./global-setup";

/**
 * The outbox publisher (D-058) on real Workers and real queues: a write on this service's real
 * Worker (bundled by Wrangler) publishes its event once the answer is given, and the minute's cron
 * publishes what is left; each event reaches every consumer's private lane
 * `heydovo-local-<consumer>-from-auth-security` (Miniflare queues, as wrangler.jsonc binds them),
 * read back by a sink Worker, and its outbox row is gone. Real Postgres, `svc_auth_app` under RLS.
 */

const setup: Integration = inject("integration");

type Rpc = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
interface Lane {
  queue: string;
  id: string;
  type: string;
  envelope: { data: Record<string, unknown> } & Record<string, unknown>;
}
interface ItEnv {
  AGENT_API: Rpc;
  CAPTURE: Fetcher;
  /** workerd's Fetcher runs a Worker's cron with `scheduled()` (not in these type definitions). */
  AUTH_WORKER: { scheduled(options: { cron: string }): Promise<unknown> };
  INSPECT_DB: Hyperdrive;
}
const bindings = env as unknown as ItEnv;
const meta = () => ({ correlationId: uuidv7() });

async function sql<T = Record<string, unknown>>(
  text: string,
  values: unknown[] = [],
): Promise<T[]> {
  const client = new Client({ connectionString: bindings.INSPECT_DB.connectionString });
  client.on("error", () => undefined);
  await client.connect();
  try {
    return (await client.query(text, values)).rows as T[];
  } finally {
    await client.end();
  }
}

const lanes = async (): Promise<Lane[]> =>
  (await (await bindings.CAPTURE.fetch("http://capture/")).json<{ lanes: Lane[] }>()).lanes;

/**
 * The lanes an event reached, polled until `want` of them have it (queues deliver in batches),
 * then read again after a settle so a late duplicate shows up as an extra entry.
 */
async function reached(id: string, want: number): Promise<string[]> {
  const of = async () => (await lanes()).filter((m) => m.id === id).map((m) => m.queue);
  for (let i = 0; i < 100 && (await of()).length < want; i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  await new Promise((resolve) => setTimeout(resolve, 1500));
  return (await of()).sort();
}

const laneOf = (consumer: string) => `heydovo-local-${consumer}-from-auth-security`;
const blockSet = authSecurityEvents["security.block_set"];

describe.skipIf(setup.skip !== undefined)(
  `the outbox publisher over real queues${setup.skip === undefined ? "" : ` (skipped: ${setup.skip})`}`,
  () => {
    it("a write's event reaches each consumer's private lane, once, and leaves the outbox", async () => {
      const phoneE164 = "+14165550177";
      const signal = () =>
        bindings.AGENT_API["recordCommandSignal"]?.(
          { phoneE164, kind: "plain_decline", idempotencyKey: `signal:${uuidv7()}` },
          meta(),
        );
      for (let i = 0; i < 3; i++) await signal();
      // The third decline starts the step-up hour: security.block_set, written with it.
      let id: string | undefined;
      for (let i = 0; i < 100 && id === undefined; i++) {
        id = (await lanes()).find(
          (m) => m.type === "security.block_set" && m.envelope.data["subjectId"] === phoneE164,
        )?.id;
        if (id === undefined) await new Promise((resolve) => setTimeout(resolve, 100));
      }
      expect(id).toBeDefined();
      const got = await reached(id ?? "", blockSet.consumers.length);
      expect(got).toEqual(blockSet.consumers.map(laneOf).sort());
      // The wallet's freeze lane among them (D-152 amendment, D-164).
      expect(got).toContain(laneOf("wallet-payments-service"));
      expect(await sql("select 1 from authsec.outbox where id = $1", [id])).toEqual([]);
    });

    it("the minute's cron publishes what is left in the outbox", async () => {
      // A row left behind (as if the write's own publish had failed): a copy of a real envelope.
      const sample = (await lanes()).find((m) => m.type === "security.block_set");
      expect(sample).toBeDefined();
      const id = uuidv7();
      const envelope = { ...sample?.envelope, id, idempotencyKey: `it-cron:${id}` };
      await sql("insert into authsec.outbox (id, type, envelope) values ($1, $2, $3)", [
        id,
        "security.block_set",
        JSON.stringify(envelope),
      ]);
      await bindings.AUTH_WORKER.scheduled({ cron: "* * * * *" });
      const got = await reached(id, blockSet.consumers.length);
      expect(got).toEqual(blockSet.consumers.map(laneOf).sort());
      expect(await sql("select 1 from authsec.outbox where id = $1", [id])).toEqual([]);
    });
  },
);
