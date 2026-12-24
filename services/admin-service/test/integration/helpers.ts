import type { Actor, EventDef, StaffActor, StaffRole } from "@heydovo/contracts";
import { buildEnvelope } from "@heydovo/sdk";
import { env, exports } from "cloudflare:workers";
import { Client } from "pg";
import { vi } from "vitest";
import type { z } from "zod";

import worker from "../../src/index";
import { uuidv7 } from "../../src/lib/ids";

/**
 * Helpers for test/integration: every call goes through this Worker's real entrypoint, queue
 * handler and cron handler, with its real configuration (Postgres as `svc_admin_app`, CONFIG_KV).
 * Only the clock is moved (Date alone, so the database driver's timers run as usual). INSPECT_DB
 * looks at what the Worker did and empties its tables between tests (all but the audit log, which
 * nothing can empty: every audit assertion names its own ids).
 */

export const HOUR = 3_600_000;
export const DAY = 24 * HOUR;

export const bindings = env as unknown as {
  INSPECT_DB: Hyperdrive;
  CONFIG_KV: KVNamespace;
  /** The local queues this Worker consumes, sent to by the tests alone. */
  INBOX: Queue;
  FROM_AUTH_SECURITY: Queue;
  FROM_WALLET: Queue;
};

/** Wednesday 2027-01-06, 10:30 in Toronto. */
export const NOW = "2027-01-06T15:30:00.000Z";

export async function start(): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.parse(NOW));
  await sql(`truncate admin.review_items, admin.takeover_sessions, admin.settings,
    admin.feature_flags, admin.idempotency, admin.endings, admin.outbox`);
}
export const advance = (ms: number) => vi.setSystemTime(Date.now() + ms);
export const stop = () => vi.useRealTimers();
export const at = (ms: number) => new Date(Date.parse(NOW) + ms).toISOString();

export const key = (label = "it") => `${label}-${uuidv7()}`;
const meta = () => ({ correlationId: uuidv7() });

type Method = "listReviewItems" | "assignReviewItem" | "resolveReviewItem";
type Stub = Record<string, (input: unknown, meta: unknown) => Promise<unknown>>;
export async function call<T = Record<string, unknown>>(
  method: Method,
  input: unknown,
): Promise<T> {
  const stub = (exports as unknown as Record<string, Stub | undefined>)["AdminPortalApi"];
  const fn = stub?.[method];
  if (fn === undefined) throw new Error(`no AdminPortalApi.${method}`);
  return (await fn(input, meta())) as T;
}

export async function refusal(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (error) {
    return (error as { code: string }).code;
  }
  throw new Error("expected a refusal");
}

export const staff = (
  role: StaffRole = "support",
  id: string = crypto.randomUUID(),
): StaffActor => ({
  kind: "staff",
  id,
  role,
  via: "admin_portal",
});

/** A contract envelope as the producer's outbox would publish it. */
export function envelope<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
  actor: Actor = { kind: "system" },
): { id: string; [field: string]: unknown } {
  return JSON.parse(
    JSON.stringify(
      buildEnvelope(def, { data, actor, correlationId: uuidv7(), idempotencyKey: key("evt") }, () =>
        Date.now(),
      ),
    ),
  ) as { id: string };
}

const QUEUE = "heydovo-staging-admin-service";
/** The queue each producer's events travel on: the inbox, or its private lane (D-058). */
export function queueOf(def: EventDef): string {
  if (def.producers.length === 1 && def.producers[0] === "auth-security-service") {
    return `${QUEUE}-from-auth-security`;
  }
  if (def.producers.length === 1 && def.producers[0] === "wallet-payments-service") {
    return `${QUEUE}-from-wallet`;
  }
  return QUEUE;
}

/** One message through the Worker's real queue handler: "ack" or "retry". */
export async function handle(body: unknown, queue: string): Promise<"ack" | "retry"> {
  const outcomes: ("ack" | "retry")[] = [];
  await worker.queue(
    {
      queue,
      messages: [
        {
          id: uuidv7(),
          timestamp: new Date(),
          body: structuredClone(body),
          attempts: 1,
          ack: () => outcomes.push("ack"),
          retry: () => outcomes.push("retry"),
        },
      ],
      ackAll: () => undefined,
      retryAll: () => undefined,
    } as never,
    env,
  );
  const [outcome, ...more] = outcomes;
  if (outcome === undefined || more.length > 0) {
    throw new Error(`queue outcome ${outcomes.join(",")}`);
  }
  return outcome;
}

export async function deliver<Type extends string, Data extends z.ZodType>(
  def: EventDef<Type, Data>,
  data: z.input<Data>,
  actor?: Actor,
): Promise<{ id: string; outcome: "ack" | "retry" }> {
  const body = envelope(def, data, actor);
  return { id: body.id, outcome: await handle(body, queueOf(def)) };
}

/** The Worker's crons, through its real scheduled handler. */
export const runSweep = () => cron("*/15 * * * *");
export const runDaily = () => cron("41 5 * * *");
async function cron(pattern: string): Promise<void> {
  await worker.scheduled(
    { cron: pattern, scheduledTime: Date.now(), noRetry: () => undefined },
    env,
  );
}

/** A statement as `it_inspect` (superuser), for set-up and assertions only. */
export async function sql<Row = Record<string, unknown>>(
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

export interface AuditLine {
  actor_kind: string;
  actor_id: string | null;
  action: string;
  target_type: string;
  target_id: string;
  before: unknown;
  after: unknown;
}
/**
 * The audit lines about one thing, in the order they were written (transaction, then statement):
 * the clock stands still here, so `at` ties, and an id made in the same millisecond is random.
 */
export const audit = (targetId: string) =>
  sql<AuditLine>(
    `select actor_kind, actor_id, action, target_type, target_id, before, after
     from admin.audit_log where target_id = $1 order by xmin::text::bigint, cmin::text::bigint`,
    [targetId],
  );

export const itemsOf = (subjectId: string) =>
  sql("select * from admin.review_items where subject_id = $1 order by id", [subjectId]);

/** What the Worker logged while `work` ran, parsed. */
export async function logged(work: () => Promise<unknown>): Promise<Record<string, unknown>[]> {
  const lines: Record<string, unknown>[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((line: unknown) => {
    lines.push(JSON.parse(String(line)) as Record<string, unknown>);
  });
  try {
    await work();
  } finally {
    spy.mockRestore();
  }
  return lines;
}
