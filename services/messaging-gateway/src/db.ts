import { postgresOutbox } from "@heydovo/sdk";
import type { SqlDb, SqlTx } from "@heydovo/sdk";
import { Client } from "pg";

import type { Logger } from "./lib/logger";
import type { RelayStore } from "./relay";
import type {
  Channel,
  DeliveredChannel,
  InboundType,
  OutboundStatus,
  SendCounts,
  Store,
  Tx,
} from "./store";
import type { ModelUseStore } from "./watch";

/**
 * The one data module of messaging-gateway (docs/SECURITY.md, Platform; docs/RLS_POLICIES.md), from
 * user-service's pattern: every query runs inside `withActor`, one short transaction with the actor
 * set transaction-locally, so a pooled Hyperdrive connection never carries it over. Parameterised
 * single statements only. The webhook and the relay act for no known person: actor kind `system`.
 * infra/db/tests/21_messaging_inbound.sql, 22_messaging_sending.sql, 23_messaging_relay.sql and
 * 24_messaging_retention.sql run every statement below verbatim as svc_messaging_app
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

/**
 * The client's `error` listener (as user-service). pg-cloudflare reports the socket closing after
 * `end()` as an `error` event (with no listener, an unhandled rejection in the Worker; found by
 * test/integration): quiet once ended. Before that, a connection-level error is logged at warn with
 * its SQLSTATE and type only, never its message (it can carry a host, a role or a statement). A
 * failure during a query still rejects that query.
 */
export function clientErrorListener(log: Logger, ended: () => boolean) {
  return (error: unknown): void => {
    if (ended()) return;
    const code = (error as { code?: unknown } | null)?.code;
    log.warn("db_client_error", {
      // A SQLSTATE has a digit; a socket code (EPIPE) is not one.
      sqlState: typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code) ? code : undefined,
      // A name is a class name; anything longer or odder is not logged.
      errorType: error instanceof Error && /^\w{1,40}$/.test(error.name) ? error.name : "unknown",
    });
  };
}

/** A Hyperdrive connection (one per call; Hyperdrive pools them), bounded in time. */
export function hyperdriveConnect(hyperdrive: Hyperdrive, log: Logger): Connect {
  return async () => {
    const client = new Client({
      connectionString: hyperdrive.connectionString,
      connectionTimeoutMillis: 5_000,
      query_timeout: 5_000,
    });
    let ended = false;
    client.on(
      "error",
      clientErrorListener(log, () => ended),
    );
    await client.connect();
    return {
      query: async (text, values) => client.query(text, [...values]),
      end: () => {
        ended = true;
        return client.end();
      },
    };
  };
}

// --- Statements ----------------------------------------------------------------------------------

export const INBOUND_INSERT_SQL = `insert into messaging.inbound_messages (id, provider_message_id,
  from_e164, channel, type, button_id, text_redacted, redaction_kinds, source_tag, received_at,
  media_keys, media_pending)
  values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11::text[], $12)
  on conflict (provider_message_id) do nothing returning id`;
export const OPT_OUT_INSERT_SQL = `insert into messaging.opt_outs (phone_hash, keyword, at)
  values ($1, $2, $3) on conflict (phone_hash) do nothing returning phone_hash`;
export const OPT_OUT_DELETE_SQL =
  "delete from messaging.opt_outs where phone_hash = $1 returning phone_hash";
export const OPT_OUT_SELECT_SQL = "select at from messaging.opt_outs where phone_hash = $1";
/** Never moves back in time; the WhatsApp window is the latest WhatsApp message + 24 h. */
export const CONTACT_UPSERT_SQL = `insert into messaging.contact_channels as c (phone_e164,
  last_inbound_channel, last_inbound_at, whatsapp_window_expires_at)
  values ($1, $2, $3, case when $2 = 'whatsapp' then $3::timestamptz + interval '24 hours' end)
  on conflict (phone_e164) do update set
    last_inbound_channel = case when excluded.last_inbound_at >= c.last_inbound_at
      then excluded.last_inbound_channel else c.last_inbound_channel end,
    last_inbound_at = greatest(c.last_inbound_at, excluded.last_inbound_at),
    whatsapp_window_expires_at = greatest(c.whatsapp_window_expires_at,
      excluded.whatsapp_window_expires_at)`;
export const CONTACT_SELECT_SQL = `select last_inbound_channel, last_inbound_at,
  whatsapp_window_expires_at from messaging.contact_channels where phone_e164 = $1`;
/** Once: the photo keys of a message still pending, and what message.received needs. */
export const MEDIA_FINISH_SQL = `update messaging.inbound_messages set media_keys = $2::text[],
  media_pending = false where provider_message_id = $1 and media_pending
  returning from_e164, channel, type, text_redacted, redaction_kinds`;
export const MEDIA_STALE_SQL = `select provider_message_id from messaging.inbound_messages
  where media_pending and received_at < $1 order by received_at limit $2`;
/** A new key, or a try released for a retry (Telnyx did not take it). */
export const SEND_CLAIM_SQL = `insert into messaging.outbound_messages as o (id, idempotency_key,
  to_e164, priority, text_redacted, status, claimed_at, claim_token, created_at)
  values ($1, $2, $3, $4, $5, 'sending', $6, $7, $6)
  on conflict (idempotency_key) do update set claimed_at = excluded.claimed_at,
    claim_token = excluded.claim_token
  where o.status = 'sending' and o.claim_token is null
  returning id`;
/** A try that held its claim too long may have reached Telnyx: ended, never resent. */
export const SEND_ABANDON_SQL = `update messaging.outbound_messages set status = 'unknown',
  error = 'send_unknown', claimed_at = null, claim_token = null
  where idempotency_key = $1 and status = 'sending' and claim_token is not null
    and claimed_at < $2
  returning id`;
/** Sent with no final receipt for too long (the sweep logs it; nothing is published). */
export const SEND_UNCONFIRM_SQL = `update messaging.outbound_messages set status = 'unconfirmed'
  where status = 'sent' and sent_at < $1 returning id`;
export const SEND_STATUS_SQL =
  "select status from messaging.outbound_messages where idempotency_key = $1";
/** Only the claim's holder: a slower try whose claim was taken over changes nothing. */
export const SEND_FINISH_SQL = `update messaging.outbound_messages set status = $3,
  channel_requested = $4, channel_delivered = $5, provider_message_id = $6, error = $7,
  sent_at = case when $3 = 'sent' then $8::timestamptz end, claimed_at = null, claim_token = null
  where id = $1 and claim_token = $2 and status = 'sending' returning id`;
export const SEND_PROVIDER_ID_SQL = `update messaging.outbound_messages
  set provider_message_id = $2 where id = $1 and provider_message_id is null`;
export const SEND_RELEASE_SQL = `update messaging.outbound_messages set claimed_at = null,
  claim_token = null where id = $1 and claim_token = $2 and status = 'sending'`;
/**
 * The number's answers in the last 24 hours, or its updates about an event when $3 (src/limits.ts):
 * by `created_at`'s index, then the number. Texts we refused or stopped never went out, so they do
 * not count.
 */
export const DAY_COUNT_SQL = `select count(*)::int as n from messaging.outbound_messages
  where created_at > $2 and to_e164 = $1 and priority <> 'high'
    and (idempotency_key like 'ao-ev-%') = $3 and status <> 'refused'
    and error is distinct from 'rate_limited'`;
/**
 * The runaway watch's counts since $1, one row (src/watch.ts): texts in all, the most to one
 * number, and answers the daily stop held back. A range of `created_at`'s index.
 */
export const SEND_COUNTS_SQL = `select coalesce(sum(n), 0)::int as total,
  coalesce(max(n), 0)::int as most, coalesce(sum(held), 0)::int as stopped
  from (select count(*) filter (where error is distinct from 'rate_limited') as n,
      count(*) filter (where error = 'rate_limited') as held
    from messaging.outbound_messages where created_at > $1 and status <> 'refused'
    group by to_e164) as per_number`;
/** Sends the queue gave up on, or whose try died: unknown if a try held it, else unavailable. */
export const SEND_REAP_SQL = `update messaging.outbound_messages set
  status = case when claim_token is null then 'failed' else 'unknown' end,
  error = case when claim_token is null then 'provider_unavailable' else 'send_unknown' end,
  claimed_at = null, claim_token = null
  where status = 'sending' and coalesce(claimed_at, created_at) < $1
  returning id, error`;
/**
 * Forward only: a receipt moves only a message not yet final (`unknown`: a try that lost its
 * claim but stored Telnyx's id), never `unconfirmed` back to `sent`, so a final one counts once.
 */
export const RECEIPT_SQL = `update messaging.outbound_messages set status = $2,
  channel_delivered = coalesce($3, channel_delivered), error = coalesce($4, error),
  delivered_at = case when $2 = 'delivered' then $5::timestamptz else delivered_at end
  where provider_message_id = $1 and status in ('sending', 'sent', 'unconfirmed', 'unknown')
    and not (status = 'unconfirmed' and $2 = 'sent')
  returning id, to_e164, channel_delivered`;

// --- The model relay (src/relay.ts; migration 0023) ---------------------------------------------
export const RELAY_KILL_SWITCH_SQL =
  "select key from messaging.relay_flags where key = 'kill_switch'";
/**
 * One more turn for the number that day, atomically (the row is locked by the upsert): refused
 * once its tokens pass $5 (its limit less this call's prompt estimate), or its turns reach their
 * limit unless this is a repeat of its last key. Returns the tokens it has used.
 */
export const RELAY_RESERVE_SQL = `insert into messaging.relay_usage as u (phone_hash, day, turns,
  tokens, last_key) values ($1, $2, 1, 0, $3)
  on conflict (phone_hash, day) do update set
    turns = u.turns + case when u.last_key = excluded.last_key then 0 else 1 end,
    last_key = excluded.last_key
  where u.tokens <= $5::int and (u.last_key = excluded.last_key or u.turns < $4::int)
  returning turns, tokens`;
export const RELAY_DAY_SPEND_SQL = `select micro_usd, estimated_usd from messaging.relay_spend
  where day = $1`;
export const RELAY_TOKENS_SQL = `update messaging.relay_usage set tokens = tokens + $3::int
  where phone_hash = $1 and day = $2`;
/** Adds to the day's spend: reported in micro_usd, estimated in estimated_usd. */
export const RELAY_SPEND_ADD_SQL = `insert into messaging.relay_spend as s (day, micro_usd,
  estimated_usd) values ($1, $2, $3) on conflict (day) do update set
    micro_usd = s.micro_usd + excluded.micro_usd,
    estimated_usd = s.estimated_usd + excluded.estimated_usd
  returning micro_usd`;
/** A held estimate corrected to what the call cost; returns the day's reported total. */
export const RELAY_SETTLE_SQL = `update messaging.relay_spend set micro_usd = micro_usd + $2,
  estimated_usd = greatest(estimated_usd + $3, 0) where day = $1 returning micro_usd`;
export const RELAY_MONTH_SQL = `select coalesce(sum(micro_usd + estimated_usd), 0)::bigint as micro_usd
  from messaging.relay_spend where day >= $1 and day < $2`;
/** The model's totals per UTC day from $1 on, both kinds of spend (the runaway watch). */
export const RELAY_USE_SQL = `select to_char(day, 'YYYY-MM-DD') as day, sum(turns)::int as turns,
  sum(micro_usd)::bigint as micro_usd from (
    select day, turns, 0::bigint as micro_usd from messaging.relay_usage where day >= $1
    union all
    select day, 0, micro_usd + estimated_usd from messaging.relay_spend where day >= $1) as totals
  group by day order by day`;
/** Each flag once: the kill switch, and each month's 50% and 80% warnings. */
export const RELAY_FLAG_SQL = `insert into messaging.relay_flags (key, at, reason)
  values ($1, $2, $3) on conflict (key) do nothing returning key`;

// --- Erasure and retention (src/privacy.ts, src/retention.ts; migration 0024) -----------------
/** The number's inbound messages up to the closing: Telnyx ids (photo keys), photos pending. */
export const INBOUND_FROM_SQL = `select provider_message_id, media_pending
  from messaging.inbound_messages where from_e164 = $1 and received_at <= $2`;
/**
 * Erasure (D-119): the number's part up to the closing ($2; relay_usage up to its UTC day,
 * outbound copies up to closedAt + 24 h), whole rows, never its opt-out, never anything later
 * (the number may be someone's again).
 */
export const ERASE_INBOUND_SQL = `delete from messaging.inbound_messages
  where from_e164 = $1 and received_at <= $2 returning provider_message_id`;
export const ERASE_OUTBOUND_SQL = `delete from messaging.outbound_messages
  where to_e164 = $1 and created_at <= $2 returning id`;
export const ERASE_CONTACT_SQL = `delete from messaging.contact_channels
  where phone_e164 = $1 and last_inbound_at <= $2 returning phone_e164`;
export const ERASE_RELAY_USAGE_SQL = `delete from messaging.relay_usage
  where phone_hash = $1 and day <= $2 returning day`;
/**
 * Its unpublished events carrying the number: `message.received` of the inbound messages just
 * erased ($3, Telnyx ids; however late a photo's copy wrote it) and `security.secret_exposed`
 * written up to the closing ($2). Opt-out and opt-in events stay.
 */
export const ERASE_OUTBOX_SQL = `delete from messaging.outbox
  where (type = 'message.received' and envelope -> 'data' ->> 'fromE164' = $1
      and envelope -> 'data' ->> 'providerMessageId' = any($3::text[]))
    or (type = 'security.secret_exposed' and envelope -> 'data' ->> 'phoneE164' = $1
      and created_at <= $2)
  returning id`;
/** Retention (§22): the oldest messages past 12 months whose photos are settled. */
export const RETAIN_INBOUND_SELECT_SQL = `select provider_message_id from messaging.inbound_messages
  where received_at < $1 and not media_pending order by received_at limit $2`;
export const RETAIN_INBOUND_DELETE_SQL = `delete from messaging.inbound_messages
  where provider_message_id = any($1::text[]) and received_at < $2 and not media_pending
  returning provider_message_id`;
/** Final statuses only: never a send still `sending` or `sent` (awaiting its receipt). */
export const RETAIN_OUTBOUND_SQL = `delete from messaging.outbound_messages where id in (
    select id from messaging.outbound_messages where created_at < $1
      and status in ('delivered', 'failed', 'unconfirmed', 'refused', 'unknown')
    order by created_at limit $2)
  and status in ('delivered', 'failed', 'unconfirmed', 'refused', 'unknown')
  returning id`;
/** Re-checked on delete, so a number that wrote meanwhile keeps its row. */
export const RETAIN_CONTACTS_SQL = `delete from messaging.contact_channels where phone_e164 in (
    select phone_e164 from messaging.contact_channels where last_inbound_at < $1
    order by last_inbound_at limit $2)
  and last_inbound_at < $1 returning phone_e164`;
export const RETAIN_RELAY_USAGE_SQL = `delete from messaging.relay_usage where (phone_hash, day) in (
    select phone_hash, day from messaging.relay_usage where day < $1 order by day limit $2)
  returning day`;

/** The relay's store: each call one short transaction as system. */
export function postgresRelayStore(connect: Connect): RelayStore {
  const rows = (db: Queryable, text: string, values: readonly unknown[]) =>
    db.query(text, values).then((r) => r.rows as Record<string, unknown>[]);
  return {
    killSwitchOn: () =>
      withSystem(connect, async (db) => (await rows(db, RELAY_KILL_SWITCH_SQL, [])).length > 0),
    reserveTurn: (hash, day, key, maxTurns, tokenRoom) =>
      withSystem(connect, async (db) => {
        const row = (await rows(db, RELAY_RESERVE_SQL, [hash, day, key, maxTurns, tokenRoom]))[0];
        return row === undefined ? undefined : Number(row["tokens"]);
      }),
    daySpend: (day) =>
      withSystem(connect, async (db) => {
        const row = (await rows(db, RELAY_DAY_SPEND_SQL, [day]))[0];
        return {
          reported: Number(row?.["micro_usd"] ?? 0),
          estimated: Number(row?.["estimated_usd"] ?? 0),
        };
      }),
    hold: (hash, day, tokens, microUsd) =>
      withSystem(connect, async (db) => {
        await db.query(RELAY_TOKENS_SQL, [hash, day, tokens]);
        await db.query(RELAY_SPEND_ADD_SQL, [day, 0, microUsd]);
      }),
    settle: (hash, day, tokens, reported, estimated, monthStart, nextMonth) =>
      withSystem(connect, async (db) => {
        await db.query(RELAY_TOKENS_SQL, [hash, day, tokens]);
        const dayRow = (await rows(db, RELAY_SETTLE_SQL, [day, reported, estimated]))[0];
        const monthRow = (await rows(db, RELAY_MONTH_SQL, [monthStart, nextMonth]))[0];
        return {
          day: Number(dayRow?.["micro_usd"] ?? 0),
          month: Number(monthRow?.["micro_usd"] ?? 0),
        };
      }),
    setFlag: (key, at, reason) =>
      withSystem(
        connect,
        async (db) => (await rows(db, RELAY_FLAG_SQL, [key, at, reason])).length > 0,
      ),
  };
}

/** What the runaway watch reads of the model relay's tables (src/watch.ts). */
export function postgresModelUse(connect: Connect): ModelUseStore {
  return {
    modelUse: (fromDay) =>
      withSystem(connect, async (db) =>
        (
          (await db.query(RELAY_USE_SQL, [fromDay])).rows as {
            day: string;
            turns: number;
            micro_usd: string | number;
          }[]
        ).map((row) => ({ day: row.day, turns: row.turns, microUsd: Number(row.micro_usd) })),
      ),
    monthSpend: (monthStart, nextMonth) =>
      withSystem(connect, async (db) => {
        const row = (await db.query(RELAY_MONTH_SQL, [monthStart, nextMonth])).rows[0] as {
          micro_usd: string | number;
        };
        return Number(row.micro_usd);
      }),
  };
}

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
        row.mediaKeys,
        row.mediaPending,
      ]),
    optOut: (phoneHash, keyword, at) => changed(OPT_OUT_INSERT_SQL, [phoneHash, keyword, at]),
    optIn: (phoneHash) => changed(OPT_OUT_DELETE_SQL, [phoneHash]),
    optedOutAt: async (phoneHash) => {
      const row = (await db.query(OPT_OUT_SELECT_SQL, [phoneHash])).rows[0] as
        { at: Date | string } | undefined;
      return row === undefined ? undefined : new Date(row.at);
    },
    touchContact: async (phoneE164, channel, at) => {
      await db.query(CONTACT_UPSERT_SQL, [phoneE164, channel, at]);
    },
    contact: async (phoneE164) => {
      const row = (await db.query(CONTACT_SELECT_SQL, [phoneE164])).rows[0] as
        | {
            last_inbound_channel: Channel;
            last_inbound_at: Date | string;
            whatsapp_window_expires_at: Date | string | null;
          }
        | undefined;
      if (row === undefined) return undefined;
      return {
        lastInboundChannel: row.last_inbound_channel,
        lastInboundAt: new Date(row.last_inbound_at),
        whatsappWindowExpiresAt:
          row.whatsapp_window_expires_at === null
            ? undefined
            : new Date(row.whatsapp_window_expires_at),
      };
    },
    finishMedia: async (providerMessageId, keys) => {
      const row = (await db.query(MEDIA_FINISH_SQL, [providerMessageId, keys])).rows[0] as
        | {
            from_e164: string;
            channel: Channel;
            type: InboundType;
            text_redacted: string;
            redaction_kinds: string[];
          }
        | undefined;
      return row === undefined
        ? undefined
        : {
            fromE164: row.from_e164,
            channel: row.channel,
            type: row.type,
            textRedacted: row.text_redacted,
            redactionKinds: row.redaction_kinds,
          };
    },
    staleMedia: async (before, limit) =>
      (
        (await db.query(MEDIA_STALE_SQL, [before, limit])).rows as {
          provider_message_id: string;
        }[]
      ).map((row) => row.provider_message_id),
    claimSend: async (row, at, token) => {
      const claimed = (
        await db.query(SEND_CLAIM_SQL, [
          row.id,
          row.idempotencyKey,
          row.toE164,
          row.priority,
          row.textRedacted,
          at,
          token,
        ])
      ).rows[0] as { id: string } | undefined;
      return claimed?.id;
    },
    abandonSend: async (key, before) => {
      const row = (await db.query(SEND_ABANDON_SQL, [key, before])).rows[0] as
        { id: string } | undefined;
      return row?.id;
    },
    unconfirmSends: async (before) => (await db.query(SEND_UNCONFIRM_SQL, [before])).rows.length,
    sendStatus: async (key) => {
      const row = (await db.query(SEND_STATUS_SQL, [key])).rows[0] as
        { status: OutboundStatus } | undefined;
      return row?.status;
    },
    finishSend: (id, token, r) =>
      changed(SEND_FINISH_SQL, [
        id,
        token,
        r.status,
        r.channelRequested ?? null,
        r.channelDelivered ?? null,
        r.providerMessageId ?? null,
        r.error ?? null,
        r.at,
      ]),
    setProviderId: async (id, providerMessageId) => {
      await db.query(SEND_PROVIDER_ID_SQL, [id, providerMessageId]);
    },
    countDay: async (phoneE164, since, updates) =>
      ((await db.query(DAY_COUNT_SQL, [phoneE164, since, updates])).rows[0] as { n: number }).n,
    sendCounts: async (since) => (await db.query(SEND_COUNTS_SQL, [since])).rows[0] as SendCounts,
    releaseSend: async (id, token) => {
      await db.query(SEND_RELEASE_SQL, [id, token]);
    },
    reapSends: async (before) =>
      (await db.query(SEND_REAP_SQL, [before])).rows as { id: string; error: string }[],
    receipt: async (providerMessageId, status, channel, error, at) => {
      const row = (
        await db.query(RECEIPT_SQL, [providerMessageId, status, channel ?? null, error ?? null, at])
      ).rows[0] as
        { id: string; to_e164: string; channel_delivered: DeliveredChannel | null } | undefined;
      return row === undefined
        ? undefined
        : { id: row.id, toE164: row.to_e164, channel: row.channel_delivered ?? undefined };
    },
    writeEvent: (envelope) => outbox.insert(sql, envelope),
    inboundFrom: async (phoneE164, closedAt) =>
      (
        (await db.query(INBOUND_FROM_SQL, [phoneE164, closedAt])).rows as {
          provider_message_id: string;
          media_pending: boolean;
        }[]
      ).map((row) => ({
        providerMessageId: row.provider_message_id,
        mediaPending: row.media_pending,
      })),
    eraseNumber: async (phoneE164, phoneHash, { closedAt, outboundUntil }) => {
      const inbound = (await db.query(ERASE_INBOUND_SQL, [phoneE164, closedAt])).rows as {
        provider_message_id: string;
      }[];
      const outbound = (await db.query(ERASE_OUTBOUND_SQL, [phoneE164, outboundUntil])).rows.length;
      const contacts = (await db.query(ERASE_CONTACT_SQL, [phoneE164, closedAt])).rows.length;
      const relayUsage = (
        await db.query(ERASE_RELAY_USAGE_SQL, [phoneHash, closedAt.toISOString().slice(0, 10)])
      ).rows.length;
      const ids = inbound.map((row) => row.provider_message_id);
      const outbox = (await db.query(ERASE_OUTBOX_SQL, [phoneE164, closedAt, ids])).rows.length;
      return {
        inbound: inbound.length,
        inboundIds: ids,
        outbound,
        contacts,
        relayUsage,
        outbox,
      };
    },
    oldInbound: async (before, limit) =>
      (
        (await db.query(RETAIN_INBOUND_SELECT_SQL, [before, limit])).rows as {
          provider_message_id: string;
        }[]
      ).map((row) => row.provider_message_id),
    deleteInbound: async (ids, before) =>
      (await db.query(RETAIN_INBOUND_DELETE_SQL, [ids, before])).rows.length,
    deleteOldOutbound: async (before, limit) =>
      (await db.query(RETAIN_OUTBOUND_SQL, [before, limit])).rows.length,
    deleteOldContacts: async (before, limit) =>
      (await db.query(RETAIN_CONTACTS_SQL, [before, limit])).rows.length,
    deleteOldRelayUsage: async (beforeDay, limit) =>
      (await db.query(RETAIN_RELAY_USAGE_SQL, [beforeDay, limit])).rows.length,
  };
}

export function postgresStore(connect: Connect): Store {
  return { tx: (work) => withSystem(connect, (db) => work(postgresTx(db))) };
}

/** The sdk's database interface (the outbox publisher), as system, one transaction per call. */
export function postgresDb(connect: Connect): SqlDb {
  return {
    transaction: (fn) =>
      withSystem(connect, (db) =>
        fn({
          query: async (text, params = []) =>
            (await db.query(text, params)).rows as Record<string, unknown>[],
        }),
      ),
  };
}
