-- notification-service, step 17 (0044): notification_log, vendor_alerts, marketing_consents,
-- tombstones, push_subscriptions, preferences and email_suppressions.
-- Shape, RLS (system only), who can reach the tables, the constraints the service relies on, and
-- every statement of services/notification-service/src/db.ts run verbatim as svc_notify_app
-- (test/db.test.ts keeps each text equal to the one in src/db.ts). Every row is added by this test
-- (ids below, dates in 2001) and rolled back with it, so it can run on a database in use.
\ir helpers.psql
select plan(72);

\set user_a 00000000-0000-7000-8000-00000000d001
\set user_b 00000000-0000-7000-8000-00000000d002
\set log_1 00000000-0000-7000-8000-00000000d011
\set log_2 00000000-0000-7000-8000-00000000d012
\set log_3 00000000-0000-7000-8000-00000000d013
\set order_1 00000000-0000-7000-8000-00000000d021
\set order_2 00000000-0000-7000-8000-00000000d022
\set order_3 00000000-0000-7000-8000-00000000d023
\set loc_1 00000000-0000-7000-8000-00000000d031
\set event_1 00000000-0000-7000-8000-00000000d041
\set vendor_a 00000000-0000-7000-8000-00000000d051
\set vendor_b 00000000-0000-7000-8000-00000000d052
\set staff_1 00000000-0000-7000-8000-00000000d061
\set staff_2 00000000-0000-7000-8000-00000000d062
\set sub_1 00000000-0000-7000-8000-00000000d071
\set sub_2 00000000-0000-7000-8000-00000000d072
\set hash_1 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee

-- Runs `p_sql` as svc_notify_app with the context `p_ctx`, its $n replaced by the n-th of `p_args`
-- as a quoted literal (NULL for null). Returns the rows as a JSON array for a select or a statement
-- with RETURNING, otherwise the number of rows changed, or the error's SQLSTATE as a JSON string.
-- Role and context are cleared afterwards either way.
create function pg_temp.n(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  i int;
  n bigint;
  out jsonb;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  begin
    execute 'set local role svc_notify_app';
    perform set_config('app.actor_kind', coalesce(p_ctx ->> 'actor_kind', ''), true);
    perform set_config('app.user_id', coalesce(p_ctx ->> 'user_id', ''), true);
    perform set_config('app.vendor_id', coalesce(p_ctx ->> 'vendor_id', ''), true);
    if s ~* '^\s*select' or s ~* '\mreturning\M' then
      execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', s)
        into out;
    else
      execute s;
      get diagnostics n = row_count;
      out := to_jsonb(n);
    end if;
  exception when others then
    out := to_jsonb(sqlstate::text);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  perform set_config('app.user_id', '', true);
  perform set_config('app.vendor_id', '', true);
  return out;
end
$$;

\set sys '{"actor_kind": "system"}'
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_a') as as_a \gset
\set staff '{"actor_kind": "staff", "staff_role": "owner"}'
\set nobody '{}'
select format('{"actor_kind": "vendor", "vendor_id": "%s"}', :'vendor_a') as as_va \gset
select format('{"actor_kind": "vendor", "vendor_id": "%s"}', :'vendor_b') as as_vb \gset
\set p256 BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
\set auth1 QQQQQQQQQQQQQQQQQQQQQQ

-- The statements of src/db.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('ALERTS_DUE_SQL', $sql$select order_id, ref, location_id, event_id, accept_deadline, remind_at,
  reminded_at, settled_at, vendor_id, fulfilment, ready_prompted_at from notify.vendor_alerts
  where settled_at is null and reminded_at is null and remind_at <= $1 and accept_deadline > $1
  order by remind_at, order_id limit 50$sql$),
  ('ALERT_FOR_SQL', $sql$select order_id, ref, location_id, event_id, accept_deadline, remind_at,
  reminded_at, settled_at, vendor_id, fulfilment, ready_prompted_at from notify.vendor_alerts where order_id = $1$sql$),
  ('ALERT_INSERT_SQL', $sql$insert into notify.vendor_alerts (order_id, ref, location_id, event_id, accept_deadline, remind_at,
  reminded_at, settled_at, vendor_id, fulfilment, ready_prompted_at)
  values ($1, $2, $3, $4, $5, $6, null, null, $7, $8, null) on conflict (order_id) do nothing$sql$),
  ('ALERT_READY_PROMPTED_SQL', $sql$update notify.vendor_alerts set ready_prompted_at = $2
  where order_id = $1 and ready_prompted_at is null returning order_id$sql$),
  ('ALERT_REMINDED_SQL', $sql$update notify.vendor_alerts set reminded_at = $2
  where order_id = $1$sql$),
  ('ALERT_SETTLE_SQL', $sql$update notify.vendor_alerts set settled_at = $2
  where order_id = $1 and settled_at is null$sql$),
  ('CONSENT_SAVE_SQL', $sql$insert into notify.marketing_consents (user_id, granted, changed_at)
  values ($1, $2, $3)
  on conflict (user_id) do update set granted = excluded.granted, changed_at = excluded.changed_at
  where notify.marketing_consents.changed_at <= excluded.changed_at$sql$),
  ('CONSENT_SQL', $sql$select granted from notify.marketing_consents where user_id = $1$sql$),
  ('ERASE_CONSENT_SQL', $sql$delete from notify.marketing_consents where user_id = $1$sql$),
  ('ERASE_LOG_SQL', $sql$delete from notify.notification_log
  where recipient_type = 'user' and recipient_id = $1$sql$),
  ('KEY_LOCK_SQL', $sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$),
  ('LOG_BY_KEY_SQL', $sql$select id, recipient_type, recipient_id, channel, template_key, status, provider_id,
  idempotency_key, request_hash, created_at from notify.notification_log
  where idempotency_key = $1$sql$),
  ('LOG_DROP_CLAIM_SQL', $sql$delete from notify.notification_log
  where idempotency_key = $1 and status = 'sending'$sql$),
  ('LOG_INSERT_SQL', $sql$insert into notify.notification_log (id, recipient_type, recipient_id, channel, template_key, status, provider_id,
  idempotency_key, request_hash, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)$sql$),
  ('LOG_SENT_SQL', $sql$update notify.notification_log set status = 'sent', provider_id = $2
  where idempotency_key = $1$sql$),
  ('ORDER_KNOWN_SQL', $sql$select
  exists (select 1 from notify.vendor_alerts where order_id = $1)
  or exists (select 1 from notify.tombstones where kind = 'order' and ref_id = $1) as known$sql$),
  ('PREFS_SQL', $sql$select vendor_id, staff_id, channel, kind, enabled, changed_at from notify.preferences where staff_id = $1$sql$),
  ('PREF_SET_SQL', $sql$insert into notify.preferences (vendor_id, staff_id, channel, kind, enabled, changed_at)
  values ($1, $2, $3, $4, $5, $6)
  on conflict (staff_id, channel, kind) do update set enabled = excluded.enabled,
  changed_at = excluded.changed_at$sql$),
  ('PURGE_ALERTS_SQL', $sql$delete from notify.vendor_alerts where accept_deadline < $1$sql$),
  ('PURGE_LOG_SQL', $sql$delete from notify.notification_log where created_at < $1
  returning id$sql$),
  ('PURGE_TOMBSTONES_SQL', $sql$delete from notify.tombstones where closed_at < $1$sql$),
  ('PUSH_DELETE_SQL', $sql$delete from notify.push_subscriptions
  where staff_id = $1 and endpoint = $2 returning id$sql$),
  ('PUSH_FORGET_SQL', $sql$delete from notify.push_subscriptions where id = $1$sql$),
  ('PUSH_KEEP_NEWEST_SQL', $sql$delete from notify.push_subscriptions where staff_id = $1
  and id not in (select id from notify.push_subscriptions where staff_id = $1
  order by created_at desc, id desc limit 10)$sql$),
  ('PUSH_SAVE_SQL', $sql$insert into notify.push_subscriptions (id, vendor_id, staff_id, endpoint, p256dh, auth, created_at)
  values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (endpoint) do update set vendor_id = excluded.vendor_id,
  staff_id = excluded.staff_id, p256dh = excluded.p256dh, auth = excluded.auth,
  created_at = excluded.created_at$sql$),
  ('PUSH_TARGETS_SQL', $sql$select id, vendor_id, staff_id, endpoint, p256dh, auth, created_at from notify.push_subscriptions s
  where s.staff_id = any($1::uuid[]) and not exists (select 1 from notify.preferences p
  where p.staff_id = s.staff_id and p.channel = 'push' and p.kind = $2 and not p.enabled)
  order by s.staff_id, s.created_at limit 200$sql$),
  ('SUPPRESSED_SQL', $sql$select reason from notify.email_suppressions
  where key_version = $1 and address_hash = $2$sql$),
  ('SUPPRESS_SQL', $sql$insert into notify.email_suppressions
  (key_version, address_hash, reason, reported_at) values ($1, $2, $3, $4)
  on conflict (key_version, address_hash) do nothing$sql$),
  ('TOMBSTONE_ADD_SQL', $sql$insert into notify.tombstones (kind, ref_id, closed_at)
  values ($1, $2, $3) on conflict (kind, ref_id) do nothing$sql$),
  ('TOMBSTONE_SQL', $sql$select kind from notify.tombstones where kind = $1 and ref_id = $2$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape -------------------------------------------------------------------------------------------
select tables_are('notify', array['outbox', 'processed_events', 'notification_log',
  'vendor_alerts', 'marketing_consents', 'tombstones', 'push_subscriptions', 'preferences',
  'email_suppressions'], 'notify holds the baseline tables and step 17''s seven');
select is((select bool_and(c.relrowsecurity and c.relforcerowsecurity) from pg_class c
  join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'notify' and c.relname in ('notification_log', 'vendor_alerts', 'marketing_consents', 'tombstones',
    'push_subscriptions', 'preferences', 'email_suppressions')),
  true, 'RLS enabled and forced on every new table');
select is((select count(*)::int from pg_policies where schemaname = 'notify'
  and tablename in ('notification_log', 'vendor_alerts', 'marketing_consents', 'tombstones',
    'push_subscriptions', 'preferences', 'email_suppressions')), 28,
  'one policy per command on each new table');
select is((select count(*)::int from pg_policies where schemaname = 'notify'
  and tablename in ('notification_log', 'vendor_alerts', 'marketing_consents', 'tombstones',
    'push_subscriptions', 'preferences', 'email_suppressions')
  and roles <> array['svc_notify_app']::name[]), 0, 'every policy is for svc_notify_app only');
select is((select count(*)::int from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'notify' and c.relname in ('notification_log', 'vendor_alerts', 'marketing_consents', 'tombstones',
    'push_subscriptions', 'preferences', 'email_suppressions')
  and pg_get_userbyid(c.relowner) <> 'svc_notify_owner'), 0, 'svc_notify_owner owns the tables');
select hasnt_column('notify', 'notification_log', 'address', 'the log keeps no address');
select hasnt_column('notify', 'notification_log', 'body', 'the log keeps no message text');
select is((select count(*)::int from information_schema.role_table_grants
  where table_schema = 'notify' and table_name in ('notification_log', 'vendor_alerts', 'marketing_consents', 'tombstones',
    'push_subscriptions', 'preferences', 'email_suppressions')
  and grantee in (select app_role from svc where schema_name <> 'notify')), 0,
  'no other service''s role reaches the tables');

-- RLS: system only ----------------------------------------------------------------------------------
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'as_a', array[:'log_1', 'user', :'user_a', 'email',
  'email.security_code', 'sending', null, 'sendSecurityCode:k-1', :'hash_1', '2001-01-01T00:00:00Z']),
  '"42501"'::jsonb, 'a user actor cannot insert');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'staff', array[:'log_1', 'user', :'user_a', 'email',
  'email.security_code', 'sending', null, 'sendSecurityCode:k-1', :'hash_1', '2001-01-01T00:00:00Z']),
  '"42501"'::jsonb, 'a staff actor cannot insert');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'nobody', array[:'log_1', 'user', :'user_a', 'email',
  'email.security_code', 'sending', null, 'sendSecurityCode:k-1', :'hash_1', '2001-01-01T00:00:00Z']),
  '"42501"'::jsonb, 'no actor cannot insert');

-- The keyed send --------------------------------------------------------------------------------------
select is(jsonb_typeof(pg_temp.n(pg_temp.s('KEY_LOCK_SQL'), :'sys', array['sendSecurityCode:k-1'])),
  'array', 'KEY_LOCK_SQL: takes the transaction lock');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_1', 'user', :'user_a', 'email',
  'email.security_code', 'sending', null, 'sendSecurityCode:k-1', :'hash_1', '2001-01-01T00:00:00Z']),
  '1'::jsonb, 'LOG_INSERT_SQL: system claims a keyed send');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_2', 'user', :'user_a', 'email',
  'email.security_code', 'sending', null, 'sendSecurityCode:k-1', :'hash_1', '2001-01-01T00:00:00Z']),
  '"23505"'::jsonb, 'LOG_INSERT_SQL: one row per key (23505)');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_2', 'user', :'user_a', 'email',
  'email.security_code', 'sending', null, 'sendSecurityCode:k-2', null, '2001-01-01T00:00:00Z']),
  '"23514"'::jsonb, 'a key needs its request hash');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_2', 'user', :'user_a', 'sms',
  'email.security_code', 'queued', null, null, null, '2001-01-01T00:00:00Z']),
  '"23514"'::jsonb, 'channel is text, email or push');
select is(pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_2', 'user', :'user_a', 'email',
  'Has Spaces', 'queued', null, null, null, '2001-01-01T00:00:00Z']),
  '"23514"'::jsonb, 'template_key is a dotted key');
select is(pg_temp.n(pg_temp.s('LOG_BY_KEY_SQL'), :'as_a', array['sendSecurityCode:k-1']),
  '[]'::jsonb, 'LOG_BY_KEY_SQL: a user reads nothing');
select is(pg_temp.n(pg_temp.s('LOG_BY_KEY_SQL'), :'sys', array['sendSecurityCode:k-1']) -> 0 ->> 'status',
  'sending', 'LOG_BY_KEY_SQL: system reads the claim');
select is(pg_temp.n(pg_temp.s('LOG_SENT_SQL'), :'as_a', array['sendSecurityCode:k-1', 'm-1']),
  '0'::jsonb, 'LOG_SENT_SQL: a user changes nothing');
select is(pg_temp.n(pg_temp.s('LOG_SENT_SQL'), :'sys', array['sendSecurityCode:k-1', 'm-1']),
  '1'::jsonb, 'LOG_SENT_SQL: system marks it sent');
select is(pg_temp.n(pg_temp.s('LOG_DROP_CLAIM_SQL'), :'sys', array['sendSecurityCode:k-1']),
  '0'::jsonb, 'LOG_DROP_CLAIM_SQL: a sent row is never dropped');
select is(
  array[pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_2', 'user', :'user_a', 'email',
          'email.email_confirm', 'sending', null, 'sendEmailConfirm:k-3', :'hash_1', '2001-01-01T00:00:00Z']),
        pg_temp.n(pg_temp.s('LOG_DROP_CLAIM_SQL'), :'sys', array['sendEmailConfirm:k-3'])],
  array['1', '1']::jsonb[], 'LOG_DROP_CLAIM_SQL: a failed send''s claim goes');

-- Vendor alerts --------------------------------------------------------------------------------------
select is(pg_temp.n(pg_temp.s('ALERT_INSERT_SQL'), :'sys', array[:'order_1', 'D4821', :'loc_1', :'event_1',
  '2001-01-01T12:10:00Z', '2001-01-01T12:05:00Z', :'vendor_a', 'pickup']), '1'::jsonb, 'ALERT_INSERT_SQL: system adds it');
select is(pg_temp.n(pg_temp.s('ALERT_INSERT_SQL'), :'sys', array[:'order_1', 'D4821', :'loc_1', :'event_1',
  '2001-01-01T12:10:00Z', '2001-01-01T12:05:00Z', :'vendor_a', 'pickup']), '0'::jsonb, 'ALERT_INSERT_SQL: once per order');
select is(pg_temp.n(pg_temp.s('ALERT_INSERT_SQL'), :'sys', array[:'order_2', 'D4822', :'loc_1', :'event_1',
  '2001-01-01T12:10:00Z', '2001-01-01T12:15:00Z', :'vendor_a', 'pickup']), '"23514"'::jsonb, 'the reminder comes before the deadline');
select is(pg_temp.n(pg_temp.s('ALERTS_DUE_SQL'), :'sys', array['2001-01-01T12:04:00Z']), '[]'::jsonb,
  'ALERTS_DUE_SQL: nothing before its time');
select is(pg_temp.n(pg_temp.s('ALERTS_DUE_SQL'), :'sys', array['2001-01-01T12:06:00Z']) -> 0 ->> 'ref',
  'D4821', 'ALERTS_DUE_SQL: due at half the accept time');
select is(pg_temp.n(pg_temp.s('ALERTS_DUE_SQL'), :'as_a', array['2001-01-01T12:06:00Z']), '[]'::jsonb,
  'ALERTS_DUE_SQL: a user reads nothing');
select is(
  array[pg_temp.n(pg_temp.s('ALERT_REMINDED_SQL'), :'sys', array[:'order_1', '2001-01-01T12:06:00Z']),
        pg_temp.n(pg_temp.s('ALERTS_DUE_SQL'), :'sys', array['2001-01-01T12:07:00Z'])],
  array['1', '[]']::jsonb[], 'ALERT_REMINDED_SQL: reminded once');
select is(
  array[pg_temp.n(pg_temp.s('ALERT_SETTLE_SQL'), :'sys', array[:'order_1', '2001-01-01T12:08:00Z']),
        pg_temp.n(pg_temp.s('ALERT_SETTLE_SQL'), :'sys', array[:'order_1', '2001-01-01T12:09:00Z'])],
  array['1', '0']::jsonb[], 'ALERT_SETTLE_SQL: settled once');

-- Tombstones ------------------------------------------------------------------------------------------
select is(pg_temp.n(pg_temp.s('ORDER_KNOWN_SQL'), :'sys', array[:'order_1']) -> 0 ->> 'known', 'true',
  'ORDER_KNOWN_SQL: an order with an alert is known');
select is(pg_temp.n(pg_temp.s('ORDER_KNOWN_SQL'), :'sys', array[:'order_3']) -> 0 ->> 'known', 'false',
  'ORDER_KNOWN_SQL: an order never seen is not');
select is(pg_temp.n(pg_temp.s('TOMBSTONE_ADD_SQL'), :'as_a', array['order', :'order_3', '2001-01-01T12:00:00Z']),
  '"42501"'::jsonb, 'TOMBSTONE_ADD_SQL: a user actor cannot add one');
select is(
  array[pg_temp.n(pg_temp.s('TOMBSTONE_ADD_SQL'), :'sys', array['order', :'order_3', '2001-01-01T12:00:00Z']),
        pg_temp.n(pg_temp.s('TOMBSTONE_ADD_SQL'), :'sys', array['order', :'order_3', '2001-01-01T12:01:00Z'])],
  array['1', '0']::jsonb[], 'TOMBSTONE_ADD_SQL: once per kind and id');
select is(pg_temp.n(pg_temp.s('ORDER_KNOWN_SQL'), :'sys', array[:'order_3']) -> 0 ->> 'known', 'true',
  'ORDER_KNOWN_SQL: a settled order with no alert is known');
select is(
  array[pg_temp.n(pg_temp.s('TOMBSTONE_ADD_SQL'), :'sys', array['user', :'user_b', '2001-01-01T12:00:00Z']),
        jsonb_array_length(pg_temp.n(pg_temp.s('TOMBSTONE_SQL'), :'sys', array['user', :'user_b']))::text::jsonb,
        jsonb_array_length(pg_temp.n(pg_temp.s('TOMBSTONE_SQL'), :'sys', array['order', :'user_b']))::text::jsonb],
  array['1', '1', '0']::jsonb[], 'TOMBSTONE_SQL: found by kind and id');
select is(pg_temp.n(pg_temp.s('TOMBSTONE_ADD_SQL'), :'sys', array['nope', :'order_3', '2001-01-01T12:00:00Z']),
  '"23514"'::jsonb, 'a tombstone is for an order or a user');

-- The ready prompt ----------------------------------------------------------------------------------
select is(pg_temp.n(pg_temp.s('ALERT_FOR_SQL'), :'sys', array[:'order_1']) -> 0 ->> 'fulfilment', 'pickup',
  'ALERT_FOR_SQL: reads the alert with its vendor and fulfilment');
select is(pg_temp.n(pg_temp.s('ALERT_FOR_SQL'), :'as_va', array[:'order_1']), '[]'::jsonb,
  'ALERT_FOR_SQL: a vendor actor reads nothing (system only)');
select is(
  array[jsonb_array_length(pg_temp.n(pg_temp.s('ALERT_READY_PROMPTED_SQL'), :'sys', array[:'order_1', '2001-01-01T12:09:00Z'])),
        jsonb_array_length(pg_temp.n(pg_temp.s('ALERT_READY_PROMPTED_SQL'), :'sys', array[:'order_1', '2001-01-01T12:09:30Z']))],
  array[1, 0], 'ALERT_READY_PROMPTED_SQL: prompted once');
select is(pg_temp.n(pg_temp.s('ALERT_INSERT_SQL'), :'sys', array[:'order_2', 'D4822', :'loc_1', :'event_1',
  '2001-01-01T12:10:00Z', '2001-01-01T12:05:00Z', :'vendor_a', 'boat']), '"23514"'::jsonb,
  'fulfilment is delivery or pickup');

-- Push subscriptions and preferences: the vendor's own rows ------------------------------------------
select is(pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_va', array[:'sub_1', :'vendor_a', :'staff_1',
  'https://push.example.com/a', :'p256', :'auth1', '2001-01-01T00:00:00Z']), '1'::jsonb,
  'PUSH_SAVE_SQL: a vendor saves its own staff member''s subscription');
select is(pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_va', array[:'sub_2', :'vendor_b', :'staff_2',
  'https://push.example.com/b', :'p256', :'auth1', '2001-01-01T00:00:00Z']), '"42501"'::jsonb,
  'PUSH_SAVE_SQL: never for another vendor');
select is(pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_a', array[:'sub_2', :'vendor_a', :'staff_1',
  'https://push.example.com/b', :'p256', :'auth1', '2001-01-01T00:00:00Z']), '"42501"'::jsonb,
  'PUSH_SAVE_SQL: a customer actor cannot');
select is(pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_va', array[:'sub_2', :'vendor_a', :'staff_1',
  'http://push.example.com/b', :'p256', :'auth1', '2001-01-01T00:00:00Z']), '"23514"'::jsonb,
  'an endpoint is https');
select is(pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_va', array[:'sub_2', :'vendor_a', :'staff_1',
  'https://push.example.com/b', :'p256', 'short', '2001-01-01T00:00:00Z']), '"23514"'::jsonb,
  'the auth secret is 16 bytes, base64url');
select is(
  array[pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_va', array[:'sub_2', :'vendor_a', :'staff_2',
          'https://push.example.com/a', :'p256', :'auth1', '2001-01-01T00:01:00Z']),
        (pg_temp.n(pg_temp.s('PUSH_TARGETS_SQL'), :'sys', array[format('{%s}', :'staff_2'), 'new_order']) -> 0 -> 'staff_id')],
  array['1'::jsonb, to_jsonb(:'staff_2'::text)], 'PUSH_SAVE_SQL: the same endpoint moves to whoever saved it last');
select is(pg_temp.n(pg_temp.s('PUSH_KEEP_NEWEST_SQL'), :'as_va', array[:'staff_2']), '0'::jsonb,
  'PUSH_KEEP_NEWEST_SQL: up to 10 stay');
select is(pg_temp.n(pg_temp.s('PUSH_TARGETS_SQL'), :'as_vb', array[format('{%s}', :'staff_2'), 'new_order']),
  '[]'::jsonb, 'PUSH_TARGETS_SQL: another vendor reads nothing');
select is(
  array[pg_temp.n(pg_temp.s('PREF_SET_SQL'), :'as_va', array[:'vendor_a', :'staff_2', 'push', 'new_order', 'false', '2001-01-01T00:02:00Z']),
        pg_temp.n(pg_temp.s('PUSH_TARGETS_SQL'), :'sys', array[format('{%s}', :'staff_2'), 'new_order']),
        jsonb_array_length(pg_temp.n(pg_temp.s('PUSH_TARGETS_SQL'), :'sys', array[format('{%s}', :'staff_2'), 'payout']))::text::jsonb],
  array['1', '[]', '1']::jsonb[], 'PUSH_TARGETS_SQL: a kind turned off gets no push, the others do');
select is(pg_temp.n(pg_temp.s('PREFS_SQL'), :'as_va', array[:'staff_2']) -> 0 ->> 'enabled', 'false',
  'PREFS_SQL: reads the choice back');
select is(pg_temp.n(pg_temp.s('PREFS_SQL'), :'as_vb', array[:'staff_2']), '[]'::jsonb,
  'PREFS_SQL: another vendor reads nothing');
select is(pg_temp.n(pg_temp.s('PREF_SET_SQL'), :'as_va', array[:'vendor_a', :'staff_2', 'push', 'security', 'false', '2001-01-01T00:02:00Z']),
  '"23514"'::jsonb, 'security pushes cannot be turned off');
select is(pg_temp.n(pg_temp.s('PUSH_DELETE_SQL'), :'as_va', array[:'staff_1', 'https://push.example.com/a']),
  '[]'::jsonb, 'PUSH_DELETE_SQL: never a colleague''s subscription');
select is(jsonb_array_length(pg_temp.n(pg_temp.s('PUSH_DELETE_SQL'), :'as_va', array[:'staff_2', 'https://push.example.com/a'])),
  1, 'PUSH_DELETE_SQL: the staff member''s own goes');
select is(
  array[pg_temp.n(pg_temp.s('PUSH_SAVE_SQL'), :'as_va', array[:'sub_1', :'vendor_a', :'staff_1',
          'https://push.example.com/c', :'p256', :'auth1', '2001-01-01T00:00:00Z']),
        pg_temp.n(pg_temp.s('PUSH_FORGET_SQL'), :'as_vb', array[:'sub_1']),
        pg_temp.n(pg_temp.s('PUSH_FORGET_SQL'), :'sys', array[:'sub_1'])],
  array['1', '0', '1']::jsonb[], 'PUSH_FORGET_SQL: the system forgets a gone subscription, another vendor cannot');

-- Email suppressions: system only, by keyed hash --------------------------------------------------------
select is(pg_temp.n(pg_temp.s('SUPPRESS_SQL'), :'as_va', array['1', :'hash_1', 'complaint', '2001-01-01T00:00:00Z']),
  '"42501"'::jsonb, 'SUPPRESS_SQL: a vendor actor cannot');
select is(
  array[pg_temp.n(pg_temp.s('SUPPRESS_SQL'), :'sys', array['1', :'hash_1', 'hard_bounce', '2001-01-01T00:00:00Z']),
        pg_temp.n(pg_temp.s('SUPPRESS_SQL'), :'sys', array['1', :'hash_1', 'complaint', '2001-01-01T00:01:00Z'])],
  array['1', '0']::jsonb[], 'SUPPRESS_SQL: once per hash and key version');
select is(pg_temp.n(pg_temp.s('SUPPRESSED_SQL'), :'sys', array['1', :'hash_1']) -> 0 ->> 'reason', 'hard_bounce',
  'SUPPRESSED_SQL: found by version and hash');
select is(pg_temp.n(pg_temp.s('SUPPRESSED_SQL'), :'sys', array['2', :'hash_1']), '[]'::jsonb,
  'SUPPRESSED_SQL: another key version is another hash');
select is(pg_temp.n(pg_temp.s('SUPPRESS_SQL'), :'sys', array['1', 'person@example.com', 'complaint', '2001-01-01T00:00:00Z']),
  '"23514"'::jsonb, 'only a hash, never an address');
select hasnt_column('notify', 'push_subscriptions', 'phone_e164', 'push keeps no phone number');

-- Marketing consent -----------------------------------------------------------------------------------
select is(
  array[pg_temp.n(pg_temp.s('CONSENT_SAVE_SQL'), :'sys', array[:'user_a', 'true', '2001-01-02T00:00:00Z']),
        pg_temp.n(pg_temp.s('CONSENT_SAVE_SQL'), :'sys', array[:'user_a', 'false', '2001-01-01T00:00:00Z'])],
  array['1', '0']::jsonb[], 'CONSENT_SAVE_SQL: an older choice never overwrites a newer one');
select is(pg_temp.n(pg_temp.s('CONSENT_SQL'), :'sys', array[:'user_a']) -> 0 ->> 'granted', 'true',
  'CONSENT_SQL: reads the latest choice');
select is(pg_temp.n(pg_temp.s('CONSENT_SQL'), :'as_a', array[:'user_a']), '[]'::jsonb,
  'CONSENT_SQL: not even the person reads it here (system only)');

-- Erasure and retention ------------------------------------------------------------------------------
select is(
  array[pg_temp.n(pg_temp.s('LOG_INSERT_SQL'), :'sys', array[:'log_3', 'user', :'user_b', 'text',
          'order.confirmed_vendor', 'queued', 'p-1', null, null, '2001-01-01T00:00:00Z']),
        pg_temp.n(pg_temp.s('ERASE_LOG_SQL'), :'as_a', array[:'user_a']),
        pg_temp.n(pg_temp.s('ERASE_LOG_SQL'), :'sys', array[:'user_a']),
        pg_temp.n(pg_temp.s('ERASE_CONSENT_SQL'), :'sys', array[:'user_a'])],
  array['1', '0', '1', '1']::jsonb[], 'ERASE_*: system erases one person''s rows only');
select is((select count(*)::int from notify.notification_log where id = :'log_3'), 1,
  'ERASE_LOG_SQL: another person''s row stays');
select is(pg_temp.n(pg_temp.s('PURGE_LOG_SQL'), :'sys', array['2001-01-02T00:00:00Z']) @> to_jsonb(array[jsonb_build_object('id', :'log_3')]),
  true, 'PURGE_LOG_SQL: a row past retention goes');
select is(pg_temp.n(pg_temp.s('PURGE_ALERTS_SQL'), :'sys', array['2001-01-02T00:00:00Z']), '1'::jsonb,
  'PURGE_ALERTS_SQL: an alert past retention goes');
select is(pg_temp.n(pg_temp.s('PURGE_TOMBSTONES_SQL'), :'sys', array['2001-01-02T00:00:00Z']), '2'::jsonb,
  'PURGE_TOMBSTONES_SQL: tombstones past retention go');
-- The sdk's prune (postgresProcessed('notify').prune; test/db.test.ts keeps the text equal).
select is(
  array[pg_temp.n('insert into notify.processed_events (event_id, processed_at) values ($1, $2)', :'sys',
          array[:'event_1', '2001-01-01T00:00:00Z']),
        pg_temp.n($sql$delete from notify.processed_events where processed_at < now() - ($1 * interval '1 millisecond') returning event_id$sql$,
          :'sys', array['31536000000'])],
  array['1'::jsonb, jsonb_build_array(jsonb_build_object('event_id', :'event_1'))],
  'processed_events prune: system forgets event ids past retention');

select * from finish();
rollback;
