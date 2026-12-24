-- messaging-gateway, step 8 slice 2 (0022): contact_channels, outbound_messages and
-- inbound_messages.media_keys / media_pending. Shape, RLS (system only), who can reach the tables, the constraints
-- the service relies on, and the slice-2 statements of services/messaging-gateway/src/db.ts run
-- verbatim as svc_messaging_app (test/db.test.ts keeps each text equal to the one in src/db.ts).
-- Every row is added by this test and rolled back with it, and every assertion is filtered to
-- those rows, so it can run on a database in use.
\ir helpers.psql
select plan(55);

\set out_1 00000000-0000-7000-8000-00000000e001
\set out_2 00000000-0000-7000-8000-00000000e002
\set tok_1 00000000-0000-4000-8000-0000000000a1
\set tok_2 00000000-0000-4000-8000-0000000000a2
\set tok_3 00000000-0000-4000-8000-0000000000a3
\set phone '+12045550177'
\set hash_2 bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb

-- Runs `p_sql` as `p_role` (svc_messaging_app by default) with the context `p_ctx`, its $n replaced
-- by the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON array for
-- a statement with RETURNING or a select, otherwise the number of rows changed, or the error's
-- SQLSTATE as a JSON string. Role and context are cleared afterwards either way.
create function pg_temp.m(p_sql text, p_ctx jsonb, p_args text[] default '{}',
  p_role text default 'svc_messaging_app') returns jsonb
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
    execute format('set local role %I', p_role);
    perform set_config('app.actor_kind', coalesce(p_ctx ->> 'actor_kind', ''), true);
    perform set_config('app.user_id', coalesce(p_ctx ->> 'user_id', ''), true);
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
  return out;
end
$$;

\set sys '{"actor_kind": "system"}'
\set user_ctx '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-00000000e0ff"}'
\set nobody '{}'

-- The statements of src/db.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('opt_out_at', $sql$select at from messaging.opt_outs where phone_hash = $1$sql$),
  ('opt_out', $sql$insert into messaging.opt_outs (phone_hash, keyword, at)
  values ($1, $2, $3) on conflict (phone_hash) do nothing returning phone_hash$sql$),
  ('contact_upsert', $sql$insert into messaging.contact_channels as c (phone_e164,
  last_inbound_channel, last_inbound_at, whatsapp_window_expires_at)
  values ($1, $2, $3, case when $2 = 'whatsapp' then $3::timestamptz + interval '24 hours' end)
  on conflict (phone_e164) do update set
    last_inbound_channel = case when excluded.last_inbound_at >= c.last_inbound_at
      then excluded.last_inbound_channel else c.last_inbound_channel end,
    last_inbound_at = greatest(c.last_inbound_at, excluded.last_inbound_at),
    whatsapp_window_expires_at = greatest(c.whatsapp_window_expires_at,
      excluded.whatsapp_window_expires_at)$sql$),
  ('contact', $sql$select last_inbound_channel, last_inbound_at,
  whatsapp_window_expires_at from messaging.contact_channels where phone_e164 = $1$sql$),
  ('media_finish', $sql$update messaging.inbound_messages set media_keys = $2::text[],
  media_pending = false where provider_message_id = $1 and media_pending
  returning from_e164, channel, type, text_redacted, redaction_kinds$sql$),
  ('media_stale', $sql$select provider_message_id from messaging.inbound_messages
  where media_pending and received_at < $1 order by received_at limit $2$sql$),
  ('claim', $sql$insert into messaging.outbound_messages as o (id, idempotency_key,
  to_e164, priority, text_redacted, status, claimed_at, claim_token, created_at)
  values ($1, $2, $3, $4, $5, 'sending', $6, $7, $6)
  on conflict (idempotency_key) do update set claimed_at = excluded.claimed_at,
    claim_token = excluded.claim_token
  where o.status = 'sending' and o.claim_token is null
  returning id$sql$),
  ('abandon', $sql$update messaging.outbound_messages set status = 'unknown',
  error = 'send_unknown', claimed_at = null, claim_token = null
  where idempotency_key = $1 and status = 'sending' and claim_token is not null
    and claimed_at < $2
  returning id$sql$),
  ('unconfirm', $sql$update messaging.outbound_messages set status = 'unconfirmed'
  where status = 'sent' and sent_at < $1 returning id$sql$),
  ('status', $sql$select status from messaging.outbound_messages where idempotency_key = $1$sql$),
  ('finish', $sql$update messaging.outbound_messages set status = $3,
  channel_requested = $4, channel_delivered = $5, provider_message_id = $6, error = $7,
  sent_at = case when $3 = 'sent' then $8::timestamptz end, claimed_at = null, claim_token = null
  where id = $1 and claim_token = $2 and status = 'sending' returning id$sql$),
  ('day', $sql$select count(*)::int as n from messaging.outbound_messages
  where created_at > $2 and to_e164 = $1 and priority <> 'high'
    and (idempotency_key like 'ao-ev-%') = $3 and status <> 'refused'
    and error is distinct from 'rate_limited'$sql$),
  ('counts', $sql$select coalesce(sum(n), 0)::int as total,
  coalesce(max(n), 0)::int as most, coalesce(sum(held), 0)::int as stopped
  from (select count(*) filter (where error is distinct from 'rate_limited') as n,
      count(*) filter (where error = 'rate_limited') as held
    from messaging.outbound_messages where created_at > $1 and status <> 'refused'
    group by to_e164) as per_number$sql$),
  ('provider_id', $sql$update messaging.outbound_messages
  set provider_message_id = $2 where id = $1 and provider_message_id is null$sql$),
  ('release', $sql$update messaging.outbound_messages set claimed_at = null,
  claim_token = null where id = $1 and claim_token = $2 and status = 'sending'$sql$),
  ('reap', $sql$update messaging.outbound_messages set
  status = case when claim_token is null then 'failed' else 'unknown' end,
  error = case when claim_token is null then 'provider_unavailable' else 'send_unknown' end,
  claimed_at = null, claim_token = null
  where status = 'sending' and coalesce(claimed_at, created_at) < $1
  returning id, error$sql$),
  ('receipt', $sql$update messaging.outbound_messages set status = $2,
  channel_delivered = coalesce($3, channel_delivered), error = coalesce($4, error),
  delivered_at = case when $2 = 'delivered' then $5::timestamptz else delivered_at end
  where provider_message_id = $1 and status in ('sending', 'sent', 'unconfirmed', 'unknown')
    and not (status = 'unconfirmed' and $2 = 'sent')
  returning id, to_e164, channel_delivered$sql$),
  ('insert', $sql$insert into messaging.inbound_messages (id, provider_message_id,
  from_e164, channel, type, button_id, text_redacted, redaction_kinds, source_tag, received_at,
  media_keys, media_pending)
  values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11::text[], $12)
  on conflict (provider_message_id) do nothing returning id$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_class c
   where c.oid in ('messaging.contact_channels'::regclass, 'messaging.outbound_messages'::regclass)
     and pg_get_userbyid(c.relowner) = 'svc_messaging_owner'
     and c.relrowsecurity and c.relforcerowsecurity),
  2, 'both tables exist, owned by svc_messaging_owner, RLS enabled and forced');

select results_eq(
  $$ select tablename::text collate "default", cmd::text collate "default" from pg_policies
     where schemaname = 'messaging' and tablename in ('contact_channels', 'outbound_messages')
       and roles = array['svc_messaging_app']::name[] and permissive = 'PERMISSIVE'
       and qual is not distinct from (case when cmd = 'INSERT' then null else
         '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)' end)
       and with_check is not distinct from (case when cmd in ('SELECT', 'DELETE') then null else
         '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)' end)
     order by 1, 2 $$,
  $$ values ('contact_channels', 'DELETE'), ('contact_channels', 'INSERT'),
            ('contact_channels', 'SELECT'), ('contact_channels', 'UPDATE'),
            ('outbound_messages', 'DELETE'), ('outbound_messages', 'INSERT'),
            ('outbound_messages', 'SELECT'), ('outbound_messages', 'UPDATE') $$,
  'svc_messaging_app: exactly these policies, one per command, system only (DELETE from 0024)');

select is(
  (select count(*)::int from pg_policies
   where schemaname = 'messaging' and tablename in ('contact_channels', 'outbound_messages')),
  8, 'no other role has a policy on them');

select ok(
  has_table_privilege('svc_messaging_app', 'messaging.contact_channels', 'delete')
  and has_table_privilege('svc_messaging_app', 'messaging.outbound_messages', 'delete'),
  'delete on both tables from 0024 (erasure and retention, 24_messaging_retention.sql)');

select ok(
  not has_table_privilege('svc_user_app', 'messaging.outbound_messages', 'select')
  and not has_table_privilege('svc_agent_app', 'messaging.contact_channels', 'select')
  and not has_table_privilege('anon', 'messaging.outbound_messages', 'select')
  and not has_table_privilege('authenticated', 'messaging.contact_channels', 'select'),
  'no other service role, anon or authenticated can read them');

-- contact_channels -------------------------------------------------------------------------------
select is(pg_temp.m(pg_temp.s('contact_upsert'), :'sys',
  array[:'phone', 'whatsapp', '2026-12-03T12:00:00Z']), '1'::jsonb, 'a first message records its channel');

select is(
  pg_temp.m(pg_temp.s('contact'), :'sys', array[:'phone']),
  '[{"last_inbound_at": "2026-12-03T12:00:00+00:00", "last_inbound_channel": "whatsapp", "whatsapp_window_expires_at": "2026-12-04T12:00:00+00:00"}]'::jsonb,
  'the WhatsApp window is the message + 24 h');

select is(pg_temp.m(pg_temp.s('contact_upsert'), :'sys',
  array[:'phone', 'sms', '2026-12-03T13:00:00Z']), '1'::jsonb, 'a later SMS is recorded');

select is(pg_temp.m(pg_temp.s('contact_upsert'), :'sys',
  array[:'phone', 'rcs', '2026-12-03T11:00:00Z']), '1'::jsonb, 'an older message arriving late');

select is(
  pg_temp.m(pg_temp.s('contact'), :'sys', array[:'phone']),
  '[{"last_inbound_at": "2026-12-03T13:00:00+00:00", "last_inbound_channel": "sms", "whatsapp_window_expires_at": "2026-12-04T12:00:00+00:00"}]'::jsonb,
  'never moves back in time; the window stays from the WhatsApp message');

select is(pg_temp.m(pg_temp.s('contact_upsert'), :'user_ctx',
  array[:'phone', 'sms', '2026-12-03T14:00:00Z']), '"42501"'::jsonb, 'a user actor cannot write it');

select is(pg_temp.m(pg_temp.s('contact'), :'nobody', array[:'phone']), '[]'::jsonb,
  'no context reads nothing');

-- outbound_messages ------------------------------------------------------------------------------
select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array[:'out_1', 'send-key-0001', :'phone', 'normal',
    'Your code is [REDACTED] https://heydovo.com/[REDACTED]', '2026-12-03T12:00:00Z', :'tok_1']),
  format('[{"id": "%s"}]', :'out_1')::jsonb, 'a new key is claimed');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array[:'out_2', 'send-key-0001', :'phone', 'normal',
    'again', '2026-12-03T12:00:30Z', :'tok_2']),
  '[]'::jsonb, 'the same key within a minute is not claimed again (in flight)');

select is(pg_temp.m(pg_temp.s('status'), :'sys', array['send-key-0001']),
  '[{"status": "sending"}]'::jsonb, 'its status reads sending');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array[:'out_2', 'send-key-0001', :'phone', 'normal',
    'again', '2026-12-03T12:05:00Z', :'tok_2']),
  '[]'::jsonb, 'a try holding its claim is never taken over, however old');

select is(
  pg_temp.m(pg_temp.s('finish'), :'sys', array[:'out_1', :'tok_2', 'failed', null, null, null,
    'telnyx_40310', '2026-12-03T12:01:02Z']),
  '[]'::jsonb, 'another token records nothing');

select is(pg_temp.m(pg_temp.s('release'), :'sys', array[:'out_1', :'tok_2']), '0'::jsonb,
  'nor releases the holder''s claim');

select is(pg_temp.m(pg_temp.s('release'), :'sys', array[:'out_1', :'tok_1']), '1'::jsonb,
  'the holder releases its try');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array[:'out_2', 'send-key-0001', :'phone', 'normal',
    'again', '2026-12-03T12:01:03Z', :'tok_3']),
  format('[{"id": "%s"}]', :'out_1')::jsonb,
  'a released try is taken at once, keeping the first event''s id');

select is(
  pg_temp.m(pg_temp.s('finish'), :'sys', array[:'out_1', :'tok_3', 'sent', 'whatsapp', 'sms',
    'tx-00000000-out-0001', null, '2026-12-03T12:01:04Z']),
  format('[{"id": "%s"}]', :'out_1')::jsonb,
  'the holder records the send, the channel asked for and the one that carried it');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array[:'out_2', 'send-key-0001', :'phone', 'normal',
    'again', '2026-12-03T13:00:00Z', :'tok_2']),
  '[]'::jsonb, 'a finished send is never claimed again');

select is(
  pg_temp.m(pg_temp.s('abandon'), :'sys', array['send-key-0001', '2026-12-03T13:00:00Z']),
  '[]'::jsonb, 'a finished send is never abandoned');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array['00000000-0000-7000-8000-00000000e00a',
    'send-key-000a', :'phone', 'normal', 'x', '2026-12-03T12:00:00Z', :'tok_1'])
  || pg_temp.m(pg_temp.s('abandon'), :'sys', array['send-key-000a', '2026-12-03T12:00:00Z'])
  || pg_temp.m(pg_temp.s('abandon'), :'sys', array['send-key-000a', '2026-12-03T12:00:01Z'])
  || pg_temp.m(pg_temp.s('status'), :'sys', array['send-key-000a']),
  '[{"id": "00000000-0000-7000-8000-00000000e00a"}, {"id": "00000000-0000-7000-8000-00000000e00a"}, {"status": "unknown"}]'::jsonb,
  'a held try past its bound is abandoned once, unknown; not before');

select is(
  pg_temp.m(pg_temp.s('provider_id'), :'sys', array['00000000-0000-7000-8000-00000000e00a', 'tx-00000000-late-000a'])
  || pg_temp.m(pg_temp.s('provider_id'), :'sys', array['00000000-0000-7000-8000-00000000e00a', 'tx-00000000-late-000b'])
  || pg_temp.m(pg_temp.s('receipt'), :'sys', array['tx-00000000-late-000a', 'delivered', 'sms', null,
    '2026-12-03T12:02:00Z']),
  format('[1, 0, {"id": "00000000-0000-7000-8000-00000000e00a", "to_e164": "%s", "channel_delivered": "sms"}]', :'phone')::jsonb,
  'an abandoned send keeps the first Telnyx id it learns, and its receipt still moves it');

select is(
  (select pg_get_indexdef(i.indexrelid) from pg_index i
   where i.indexrelid = 'messaging.outbound_messages_sweep'::regclass),
  'CREATE INDEX outbound_messages_sweep ON messaging.outbound_messages USING btree (status, sent_at) WHERE (status = ANY (ARRAY[''sending''::text, ''sent''::text]))',
  'the sweeps have their partial index');

select is(
  jsonb_typeof(pg_temp.m(pg_temp.s('unconfirm'), :'sys', array['2026-12-03T12:01:04Z']))
  || (pg_temp.m(pg_temp.s('status'), :'sys', array['send-key-0001']))::text
  || jsonb_typeof(pg_temp.m(pg_temp.s('unconfirm'), :'sys', array['2026-12-03T12:01:05Z']))
  || (pg_temp.m(pg_temp.s('status'), :'sys', array['send-key-0001']))::text,
  'array[{"status": "sent"}]array[{"status": "unconfirmed"}]',
  'a send with no final receipt past the bound becomes unconfirmed');

select is(
  pg_temp.m(pg_temp.s('receipt'), :'sys', array['tx-00000000-out-0001', 'unconfirmed', 'sms', null,
    '2026-12-03T12:01:09Z']),
  format('[{"id": "%s", "to_e164": "%s", "channel_delivered": "sms"}]', :'out_1', :'phone')::jsonb,
  'delivery_unconfirmed is recorded');

select is(
  pg_temp.m(pg_temp.s('receipt'), :'sys', array['tx-00000000-out-0001', 'sent', 'sms', null,
    '2026-12-03T12:01:09Z']),
  '[]'::jsonb, 'a late message.sent never moves unconfirmed back to sent');

select is(
  pg_temp.m(pg_temp.s('receipt'), :'sys', array['tx-00000000-out-0001', 'delivered', 'sms', null,
    '2026-12-03T12:01:10Z']),
  format('[{"id": "%s", "to_e164": "%s", "channel_delivered": "sms"}]', :'out_1', :'phone')::jsonb,
  'a later delivery receipt still moves it forward and names it');

select is(
  pg_temp.m(pg_temp.s('receipt'), :'sys', array['tx-00000000-out-0001', 'failed', null,
    'telnyx_40008', '2026-12-03T12:01:20Z']),
  '[]'::jsonb, 'a later receipt never moves a final status');

select is(
  pg_temp.m(pg_temp.s('receipt'), :'sys', array['tx-00000000-unknown', 'delivered', 'sms', null,
    '2026-12-03T12:01:20Z']),
  '[]'::jsonb, 'a receipt for a message that is not ours changes nothing');

-- The sweep: a try that died (claimed) is unknown, a released one unavailable; fresh ones stay.
select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array['00000000-0000-7000-8000-00000000e006',
    'send-key-0006', :'phone', 'normal', 'x', '2026-12-03T12:00:00Z', :'tok_1']),
  '[{"id": "00000000-0000-7000-8000-00000000e006"}]'::jsonb, 'a send whose try will die');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array['00000000-0000-7000-8000-00000000e007',
    'send-key-0007', :'phone', 'normal', 'x', '2026-12-03T12:00:00Z', :'tok_2'])
  || pg_temp.m(pg_temp.s('release'), :'sys', array['00000000-0000-7000-8000-00000000e007', :'tok_2']),
  '[{"id": "00000000-0000-7000-8000-00000000e007"}, 1]'::jsonb, 'a send released for a retry');

select is(
  jsonb_typeof(pg_temp.m(pg_temp.s('reap'), :'sys', array['2026-12-03T12:00:00Z']))
  || (pg_temp.m('select status from messaging.outbound_messages where id in ($1, $2) order by id',
    :'sys', array['00000000-0000-7000-8000-00000000e006', '00000000-0000-7000-8000-00000000e007']))::text,
  'array[{"status": "sending"}, {"status": "sending"}]', 'a send claimed at the cutoff itself is not ended (the service passes now - 15 min)');

select is(
  jsonb_typeof(pg_temp.m(pg_temp.s('reap'), :'sys', array['2026-12-03T12:00:01Z']))
  || (pg_temp.m('select status, error from messaging.outbound_messages where id in ($1, $2)
    order by id', :'sys', array['00000000-0000-7000-8000-00000000e006',
    '00000000-0000-7000-8000-00000000e007']))::text,
  'array[{"error": "send_unknown", "status": "unknown"}, {"error": "provider_unavailable", "status": "failed"}]',
  'past the cutoff: a dead try ends unknown (send_unknown), a released one failed (provider_unavailable)');

select is(
  pg_temp.m('select id from messaging.outbound_messages where id = $1', :'user_ctx', array[:'out_1']),
  '[]'::jsonb, 'a user actor reads no outbound message');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array['00000000-0000-7000-8000-00000000e003',
    'send-key-0003', :'phone', 'normal', 'pay https://heydovo.com/l/abcdefghijABCDEFGHIJ0123456789_-abcdefghijk',
    '2026-12-03T12:00:00Z', :'tok_1']),
  '"23514"'::jsonb, 'a live link token is refused in a stored copy');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array['00000000-0000-7000-8000-00000000e004',
    'send-key-0004', '2045550177', 'normal', 'x', '2026-12-03T12:00:00Z', :'tok_1']),
  '"23514"'::jsonb, 'a recipient that is not E.164 is refused');

select is(
  pg_temp.m(pg_temp.s('claim'), :'sys', array['00000000-0000-7000-8000-00000000e008',
    'send-key-0008', :'phone', 'normal', 'x', '2026-12-03T12:00:00Z', :'tok_1'])
  || pg_temp.m(pg_temp.s('finish'), :'sys', array['00000000-0000-7000-8000-00000000e008', :'tok_1',
    'failed', null, null, null, 'Telnyx said: +12045550177 blocked', '2026-12-03T12:00:00Z']),
  '[{"id": "00000000-0000-7000-8000-00000000e008"}, "23514"]'::jsonb,
  'an error is a code, never a provider message');

-- opt_outs: when ------------------------------------------------------------------------------
select is(pg_temp.m(pg_temp.s('opt_out'), :'sys', array[:'hash_2', '40300', '2026-12-03T12:00:00Z']),
  format('[{"phone_hash": "%s"}]', :'hash_2')::jsonb, 'a Telnyx STOP refusal records the opt-out');

select is(pg_temp.m(pg_temp.s('opt_out_at'), :'sys', array[:'hash_2']),
  '[{"at": "2026-12-03T12:00:00+00:00"}]'::jsonb, 'when a number opted out is read');

-- inbound_messages: media keys, copied after the ack -----------------------------------------------
select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000e005',
    'tx-00000000-test-e005', :'phone', 'sms', 'media', null, '', '{}', null,
    '2026-12-03T12:00:00Z', '{https://media.telnyx.com/x.jpg}', 'false']),
  '"23514"'::jsonb, 'a provider URL is never stored as a media key');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000e009',
    'tx-00000000-test-e009', :'phone', 'sms', 'media', null, 'list', '{}', null,
    '2026-12-03T12:00:00Z', '{}', 'true']),
  '[{"id": "00000000-0000-7000-8000-00000000e009"}]'::jsonb, 'a message is stored with its photos pending');

select is(
  pg_temp.m($$select * from (select provider_message_id from messaging.inbound_messages
  where media_pending and received_at < $1 order by received_at limit $2) s where s.provider_message_id = 'tx-00000000-test-e009'$$,
    :'sys', array['2026-12-03T12:02:01Z', '1000000']),
  '[{"provider_message_id": "tx-00000000-test-e009"}]'::jsonb, 'the sweep finds it once stale');

select is(
  pg_temp.m(pg_temp.s('media_finish'), :'sys',
    array['tx-00000000-test-e009', '{inbound/tx-00000000-test-e009/0}']),
  format('[{"from_e164": "%s", "channel": "sms", "type": "media", "text_redacted": "list", "redaction_kinds": []}]', :'phone')::jsonb,
  'the keys are recorded and message.received''s fields returned');

select is(
  pg_temp.m(pg_temp.s('media_finish'), :'sys', array['tx-00000000-test-e009', '{}']),
  '[]'::jsonb, 'only once: the sweep and the copy never both publish');

select is(
  pg_temp.m('update messaging.inbound_messages set text_redacted = $2 where provider_message_id = $1',
    :'sys', array['tx-00000000-test-e009', 'changed']),
  '"42501"'::jsonb, 'no other column of a stored message can change');

select is(
  pg_temp.m(pg_temp.s('media_finish'), :'user_ctx', array['tx-00000000-test-e009', '{}']),
  '[]'::jsonb, 'a user actor updates nothing');

-- outbound_messages: the daily stop and the runaway watch (src/limits.ts, src/watch.ts) -------------
-- In the year 2100, so only this test's rows are counted on a database in use.
\set flood '+12045550166'
\set other '+12045550167'
select is(pg_temp.m($$insert into messaging.outbound_messages (id, idempotency_key, to_e164,
  priority, text_redacted, status, error, created_at)
select ('00000000-0000-7000-8000-0000000f0' || lpad(n::text, 3, '0'))::uuid, key, phone, priority,
  'x', status, error, at::timestamptz
from (values
  (1, 'ao-00000000000000000000000000000000000000f1:out0', $1, 'normal', 'sent', null, '2100-01-02T12:00:00Z'),
  (2, 'ao-00000000000000000000000000000000000000f2:out0', $1, 'low', 'failed', 'http_503', '2100-01-02T12:00:00Z'),
  (3, 'ao-ev-00000000-0000-7000-8000-0000000000f3:out0', $1, 'normal', 'sent', null, '2100-01-02T12:00:00Z'),
  (4, 'otp:f4f4f4f4', $1, 'high', 'delivered', null, '2100-01-02T12:00:00Z'),
  (5, 'ao-00000000000000000000000000000000000000f5:out0', $1, 'normal', 'refused', 'opted_out', '2100-01-02T12:00:00Z'),
  (6, 'ao-00000000000000000000000000000000000000f6:out0', $1, 'normal', 'failed', 'rate_limited', '2100-01-02T12:00:00Z'),
  (7, 'ao-00000000000000000000000000000000000000f7:out0', $1, 'normal', 'sent', null, '2100-01-01T12:00:00Z'),
  (8, 'ao-00000000000000000000000000000000000000f8:out0', $2, 'normal', 'sent', null, '2100-01-02T12:00:00Z')
) as v (n, key, phone, priority, status, error, at)$$,
  :'sys', array[:'flood', :'other']), '8'::jsonb, 'texts of every kind to two numbers');

select is(
  pg_temp.m(pg_temp.s('day'), :'sys', array[:'flood', '2100-01-01T12:00:00Z', 'false']),
  '[{"n": 2}]'::jsonb,
  'the daily stop counts a number''s answers: no code or alert, no event''s text, none refused or stopped, none 24 hours old');

select is(
  pg_temp.m(pg_temp.s('day'), :'sys', array[:'flood', '2100-01-01T12:00:00Z', 'true']),
  '[{"n": 1}]'::jsonb, 'and its texts about an event apart, for their own stop');

select is(
  pg_temp.m(pg_temp.s('counts'), :'sys', array['2100-01-01T12:00:00Z']),
  '[{"total": 5, "most": 4, "stopped": 1}]'::jsonb,
  'the watch counts every kind that went out, the most to one number, and the stopped ones apart');

select is(
  pg_temp.m(pg_temp.s('counts'), :'sys', array['2100-01-03T12:00:00Z']),
  '[{"total": 0, "most": 0, "stopped": 0}]'::jsonb, 'a quiet hour is zeros, not nulls');

select is(
  pg_temp.m(pg_temp.s('day'), :'user_ctx', array[:'flood', '2100-01-01T12:00:00Z', 'false'])
  || pg_temp.m(pg_temp.s('counts'), :'nobody', array['2100-01-01T12:00:00Z']),
  '[{"n": 0}, {"total": 0, "most": 0, "stopped": 0}]'::jsonb, 'a user actor or no context counts nothing');

select * from finish();
