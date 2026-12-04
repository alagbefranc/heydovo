import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";

/**
 * The one data module of agent-orchestrator (schema `agent`, infra/db/migrations/0032_agent.sql),
 * from messaging-gateway's pattern: every unit of work is one short transaction as `system`, the
 * actor set transaction-locally, so a pooled Hyperdrive connection never carries it over.
 * Parameterised single statements only. infra/db/tests/32_agent.sql runs every statement below
 * verbatim as svc_agent_app (test/db.test.ts keeps the texts equal).
 * Nothing here holds message text, a phone number, a link or a code.
 */

interface Connection {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL =
  "select set_config('app.actor_kind', $1, true), set_config('app.user_id', $2, true)";

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    // pg-cloudflare reports the socket closing after `end()` as an `error` event; with no
    // listener that is an unhandled rejection in the Worker (found by test/integration, as in
    // catalogue-quotes-service). A failure during a query still rejects that query.
    client.on("error", () => undefined);
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

/** The sdk's database interface, as system, one transaction per call. */
export function postgresDb(connect: Connect): SqlDb {
  return {
    async transaction(fn) {
      const connection = await connect();
      try {
        await connection.query("begin transaction read write", []);
        try {
          await connection.query(SET_ACTOR_SQL, ["system", ""]);
          const result = await fn({
            query: async (text, params = []) =>
              (await connection.query(text, params)).rows as Record<string, unknown>[],
          });
          await connection.query("commit", []);
          return result;
        } catch (error) {
          await connection.query("rollback", []).catch(() => undefined);
          throw error;
        }
      } finally {
        await connection.end().catch(() => undefined);
      }
    },
  };
}

// --- Statements ----------------------------------------------------------------------------------

/** The conversation's row; a known user is kept (a later turn without one never clears it). */
export const CONVERSATION_UPSERT_SQL = `insert into agent.conversations as c (id, do_key, user_id,
  last_at) values ($1, $2, $3, $4)
  on conflict (do_key) do update set last_at = greatest(c.last_at, excluded.last_at),
    user_id = coalesce(excluded.user_id, c.user_id)
  returning id`;
export const PROMPT_INSERT_SQL = `insert into agent.prompt_versions (version, sha256)
  values ($1, $2) on conflict (version) do nothing`;
export const LOG_INSERT_SQL = `insert into agent.agent_logs (id, conversation_id, at, path,
  prompt_version, model, model_calls, tool_calls, filter_blocks, prompt_tokens, completion_tokens,
  latency_ms) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::text[], $10, $11, $12)`;
/** The first conversation to send the link keeps the route. */
export const ROUTE_INSERT_SQL = `insert into agent.routes (ref_id, ref_type, ref, conversation_id,
  created_at) values ($1, $2, $3, $4, $5) on conflict (ref_id) do nothing`;
export const ROUTE_SELECT_SQL = `select r.ref, r.ref_type, c.do_key, c.user_id from agent.routes r
  join agent.conversations c on c.id = r.conversation_id where r.ref_id = $1`;
/**
 * The number changed hands (D-135 item 3): the earlier person's conversation row is deleted, and
 * with it (cascade) their logs and routes, so none of it carries over and none of their orders'
 * updates reaches the new person. No-op for the same person (or a row with no known person).
 */
export const DETACH_CONVERSATION_SQL = `delete from agent.conversations
  where do_key = $1 and user_id <> $2 returning id`;
export const USER_CONVERSATIONS_SQL =
  "select id, do_key from agent.conversations where user_id = $1 order by id";
export const ERASE_LOGS_SQL = `delete from agent.agent_logs where conversation_id in
  (select id from agent.conversations where user_id = $1) returning id`;
export const ERASE_ROUTES_SQL = `delete from agent.routes where conversation_id in
  (select id from agent.conversations where user_id = $1) returning ref_id`;
export const ERASE_CONVERSATIONS_SQL =
  "delete from agent.conversations where user_id = $1 returning id";
export const RETAIN_LOGS_SQL = "delete from agent.agent_logs where at < $1 returning id";
export const RETAIN_ROUTES_SQL = "delete from agent.routes where created_at < $1 returning ref_id";
/** Only a conversation with nothing left that points at it. */
export const RETAIN_CONVERSATIONS_SQL = `delete from agent.conversations c where c.last_at < $1
  and not exists (select 1 from agent.agent_logs l where l.conversation_id = c.id)
  and not exists (select 1 from agent.routes r where r.conversation_id = c.id)
  returning id`;

// --- Operations ----------------------------------------------------------------------------------

export interface TurnLog {
  id: string;
  at: Date;
  path: string;
  promptVersion: string;
  promptSha256: string;
  model?: string;
  modelCalls: number;
  toolCalls: { name: string; outcome: string }[];
  filterBlocks: string[];
  promptTokens?: number;
  completionTokens?: number;
  latencyMs: number;
}

/** The conversation's row (created or touched), and the user when known. Returns its id. */
export async function touchConversation(
  tx: SqlTx,
  input: { id: string; doKey: string; userId?: string; at: Date },
): Promise<string> {
  const rows = await tx.query(CONVERSATION_UPSERT_SQL, [
    input.id,
    input.doKey,
    input.userId ?? null,
    input.at,
  ]);
  return String(rows[0]?.["id"]);
}

export async function insertLog(tx: SqlTx, conversationId: string, log: TurnLog): Promise<void> {
  await tx.query(PROMPT_INSERT_SQL, [log.promptVersion, log.promptSha256]);
  await tx.query(LOG_INSERT_SQL, [
    log.id,
    conversationId,
    log.at,
    log.path,
    log.promptVersion,
    // Bounded as the columns are, so an odd value never rolls back the turn's record.
    log.model !== undefined && /^[\w./:-]{1,100}$/.test(log.model) ? log.model : null,
    Math.min(log.modelCalls, 10),
    JSON.stringify(log.toolCalls.slice(0, 20)),
    log.filterBlocks.slice(0, 10),
    log.promptTokens ?? null,
    log.completionTokens ?? null,
    Math.min(Math.max(0, Math.round(log.latencyMs)), 3_600_000),
  ]);
}

export async function insertRoute(
  tx: SqlTx,
  route: {
    refId: string;
    refType: "order" | "booking";
    ref: string;
    conversationId: string;
    at: Date;
  },
): Promise<void> {
  await tx.query(ROUTE_INSERT_SQL, [
    route.refId,
    route.refType,
    route.ref,
    route.conversationId,
    route.at,
  ]);
}

export interface Route {
  ref: string;
  refType: "order" | "booking";
  doKey: string;
  /** The conversation's person: an update is sent only if the order is theirs (D-135 item 3). */
  userId?: string;
}

export async function routeFor(tx: SqlTx, refId: string): Promise<Route | undefined> {
  const row = (await tx.query(ROUTE_SELECT_SQL, [refId]))[0];
  if (row === undefined) return undefined;
  return {
    ref: String(row["ref"]),
    refType: row["ref_type"] === "booking" ? "booking" : "order",
    doKey: String(row["do_key"]),
    ...(typeof row["user_id"] === "string" ? { userId: row["user_id"] } : {}),
  };
}

/** D-135 item 3: the earlier person's row leaves this Durable Object. True if one did. */
export async function detachEarlierOwner(tx: SqlTx, doKey: string, userId: string) {
  return (await tx.query(DETACH_CONVERSATION_SQL, [doKey, userId])).length > 0;
}

export async function conversationsOf(tx: SqlTx, userId: string): Promise<string[]> {
  const rows = await tx.query(USER_CONVERSATIONS_SQL, [userId]);
  return rows.map((row) => String(row["do_key"]));
}

/** Erasure (§22): the user's logs, routes and conversations. Counts only. */
export async function eraseUser(tx: SqlTx, userId: string) {
  const logs = (await tx.query(ERASE_LOGS_SQL, [userId])).length;
  const routes = (await tx.query(ERASE_ROUTES_SQL, [userId])).length;
  const conversations = (await tx.query(ERASE_CONVERSATIONS_SQL, [userId])).length;
  return { logs, routes, conversations };
}

/** Retention (§22): everything over 12 months old. Counts only. */
export async function retain(tx: SqlTx, cutoff: Date) {
  const logs = (await tx.query(RETAIN_LOGS_SQL, [cutoff])).length;
  const routes = (await tx.query(RETAIN_ROUTES_SQL, [cutoff])).length;
  const conversations = (await tx.query(RETAIN_CONVERSATIONS_SQL, [cutoff])).length;
  return { logs, routes, conversations };
}
