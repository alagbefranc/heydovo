import { postgresOutbox } from "@heydovo/sdk";
import type { SqlTx } from "@heydovo/sdk";
import { Client } from "pg";

import type { Store, Tx } from "./store";

/**
 * The one data module of messaging-gateway (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md), from
 * user-service's pattern: every query runs inside `withActor`, one short transaction with the actor
 * set transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only. The webhook acts for no known person: actor kind `system`.
 * infra/db/tests/21_messaging_inbound.sql runs every statement below verbatim as svc_messaging_app
 * (test/db.test.ts keeps the texts equal).
 */

export interface Queryable {
  query(text: string, values: readonly unknown[]): Promise<{ rows: readonly unknown[] }>;
}

export interface Connection extends Queryable {
  end(): Promise<void>;
}

export type Connect = () => Promise<Connection>;

export const SET_ACTOR_SQL =
  "select set_config('app.actor_kind', $1, true), set_config('app.user_id', $2, true)";

export async function withSystem<T>(
  connect: Connect,
  work: (db: Queryable) => Promise<T>,
): Promise<T> {
  const connection = await connect();
  try {
    await connection.query("begin transaction read write", []);
    try {
      await connection.query(SET_ACTOR_SQL, ["system", ""]);
      const result = await work(connection);
      await connection.query("commit", []);
      return result;
    } catch (error) {
      await connection.query("rollback", []).catch(() => undefined);
      throw error;
    }
  } finally {
    await connection.end().catch(() => undefined);
  }
}

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => client.end(),
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

export const INBOUND_INSERT_SQL = `insert into messaging.inbound_messages (id, provider_message_id,
  from_e164, channel, type, button_id, text_redacted, redaction_kinds, source_tag, received_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10)
  on conflict (provider_message_id) do nothing returning id`;
export const OPT_OUT_INSERT_SQL = `insert into messaging.opt_outs (phone_hash, keyword, at)
  values ($1, $2, $3) on conflict (phone_hash) do nothing returning phone_hash`;
export const OPT_OUT_DELETE_SQL =
  "delete from messaging.opt_outs where phone_hash = $1 returning phone_hash";

const outbox = postgresOutbox("messaging");

/** The transaction's statements over one connection. */
export function postgresTx(db: Queryable): Tx {
  const changed = async (text: string, values: readonly unknown[]) =>
    (await db.query(text, values)).rows.length > 0;
  const sql: SqlTx = {
    query: async (text, params = []) =>
      (await db.query(text, params)).rows as Record<string, unknown>[],
  };
  return {
    insertInbound: (row) =>
      changed(INBOUND_INSERT_SQL, [
        row.id,
        row.providerMessageId,
        row.fromE164,
        row.channel,
        row.type,
        row.buttonId ?? null,
        row.textRedacted,
        row.redactionKinds,
        row.sourceTag ?? null,
        row.receivedAt,
      ]),
    optOut: (phoneHash, keyword, at) => changed(OPT_OUT_INSERT_SQL, [phoneHash, keyword, at]),
    optIn: (phoneHash) => changed(OPT_OUT_DELETE_SQL, [phoneHash]),
    writeEvent: (envelope) => outbox.insert(sql, envelope),
  };
}

export function postgresStore(connect: Connect): Store {
  return { tx: (work) => withSystem(connect, (db) => work(postgresTx(db))) };
}
