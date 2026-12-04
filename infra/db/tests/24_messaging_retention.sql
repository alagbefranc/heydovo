-- messaging-gateway, step 8 slice 6 (0024): the deletes of erasure (D-119) and the daily retention
-- job (docs/ALGORITHMS.md §22). The four delete policies (system only), who can delete, and the
-- erasure and retention statements of services/messaging-gateway/src/db.ts run verbatim as
-- svc_messaging_app (test/db.test.ts keeps each text equal to the one in src/db.ts).
-- Every row is added by this test and rolled back with it: dates in 2000 and 2001 and numbers and
-- hashes of its own, and every retention cutoff is in 2001, so it can run on a database in use.
\ir helpers.psql
select plan(29);

\set num_a '+12045550181'
\set num_b '+12045550182'
\set num_c '+12045550183'
\set hash_a eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
\set hash_b ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff
\set hash_c c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4c4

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
  ('inbound_from', $sql$select provider_message_id, media_pending
  from messaging.inbound_messages where from_e164 = $1 and received_at <= $2$sql$),
  ('erase_inbound', $sql$delete from messaging.inbound_messages
  where from_e164 = $1 and received_at <= $2 returning provider_message_id$sql$),
  ('erase_outbound', $sql$delete from messaging.outbound_messages
  where to_e164 = $1 and created_at <= $2 returning id$sql$),
  ('erase_contact', $sql$delete from messaging.contact_channels
  where phone_e164 = $1 and last_inbound_at <= $2 returning phone_e164$sql$),
  ('erase_relay', $sql$delete from messaging.relay_usage
  where phone_hash = $1 and day <= $2 returning day$sql$),
  ('erase_outbox', $sql$delete from messaging.outbox
  where (type = 'message.received' and envelope -> 'data' ->> 'fromE164' = $1
      and envelope -> 'data' ->> 'providerMessageId' = any($3::text[]))
    or (type = 'security.secret_exposed' and envelope -> 'data' ->> 'phoneE164' = $1
      and created_at <= $2)
  returning id$sql$),
  ('retain_inbound_select', $sql$select provider_message_id from messaging.inbound_messages
  where received_at < $1 and not media_pending order by received_at limit $2$sql$),
  ('retain_inbound_delete', $sql$delete from messaging.inbound_messages
  where provider_message_id = any($1::text[]) and received_at < $2 and not media_pending
  returning provider_message_id$sql$),
  ('retain_outbound', $sql$delete from messaging.outbound_messages where id in (
    select id from messaging.outbound_messages where created_at < $1
      and status in ('delivered', 'failed', 'unconfirmed', 'refused', 'unknown')
    order by created_at limit $2)
  and status in ('delivered', 'failed', 'unconfirmed', 'refused', 'unknown')
  returning id$sql$),
  ('retain_contacts', $sql$delete from messaging.contact_channels where phone_e164 in (
    select phone_e164 from messaging.contact_channels where last_inbound_at < $1
    order by last_inbound_at limit $2)
  and last_inbound_at < $1 returning phone_e164$sql$),
  ('retain_relay', $sql$delete from messaging.relay_usage where (phone_hash, day) in (
    select phone_hash, day from messaging.relay_usage where day < $1 order by day limit $2)
  returning day$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Seed rows (as svc_messaging_app, system) -------------------------------------------------------
create function pg_temp.seed(p_sql text) returns void language plpgsql as $$
declare r jsonb;
begin
  r := pg_temp.m(p_sql, '{"actor_kind": "system"}');
  if jsonb_typeof(r) = 'string' then raise exception 'seed failed: %', r; end if;
end
$$;

select pg_temp.seed(format($f$insert into messaging.inbound_messages (id, provider_message_id,
  from_e164, channel, type, text_redacted, received_at, media_pending) values
  ('00000000-0000-7000-8000-000000024a01', 'p24-a1', %1$L, 'sms', 'text', 'hi', '2001-01-01T00:00:00Z', false),
  ('00000000-0000-7000-8000-000000024a02', 'p24-a2', %1$L, 'sms', 'media', '', '2001-01-02T00:00:00Z', true),
  ('00000000-0000-7000-8000-000000024a03', 'p24-a3', %1$L, 'sms', 'text', 'hi', '2001-06-01T00:00:00Z', false),
  ('00000000-0000-7000-8000-000000024b01', 'p24-b1', %2$L, 'sms', 'text', 'hi', '2001-01-01T01:00:00Z', false),
  ('00000000-0000-7000-8000-000000024c01', 'p24-c1', %3$L, 'sms', 'text', 'hi', '2001-06-01T00:00:00Z', false),
  ('00000000-0000-7000-8000-000000024c02', 'p24-c2', %3$L, 'rcs', 'text', 'hi', '2001-06-02T00:00:00Z', false)$f$,
  :'num_a', :'num_b', :'num_c'));

select pg_temp.seed(format($f$insert into messaging.outbound_messages (id, idempotency_key, to_e164,
  priority, text_redacted, status, created_at) values
  ('00000000-0000-7000-8000-000000024d01', 'p24-send-a1', %1$L, 'normal', 'x', 'delivered', '2000-12-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d02', 'p24-send-a2', %1$L, 'normal', 'x', 'sending', '2000-12-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d03', 'p24-send-a3', %1$L, 'normal', 'x', 'sent', '2000-12-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d04', 'p24-send-b1', %2$L, 'normal', 'x', 'failed', '2000-12-02T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d05', 'p24-send-b2', %2$L, 'normal', 'x', 'delivered', '2001-06-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d06', 'p24-send-c1', %3$L, 'normal', 'x', 'sending', '2001-06-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d07', 'p24-send-c2', %3$L, 'normal', 'x', 'sent', '2001-06-03T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024d08', 'p24-send-c3', %3$L, 'normal', 'x', 'sent', '2001-06-02T12:00:00Z'),
  ('00000000-0000-7000-8000-000000024d09', 'p24-send-c4', %3$L, 'normal', 'x', 'sent', '2001-06-02T12:00:00.001Z')$f$,
  :'num_a', :'num_b', :'num_c'));

select pg_temp.seed(format($f$insert into messaging.contact_channels (phone_e164,
  last_inbound_channel, last_inbound_at) values
  (%1$L, 'sms', '2000-12-01T00:00:00Z'), (%2$L, 'sms', '2001-06-01T00:00:00Z'),
  (%3$L, 'rcs', '2001-06-02T00:00:00Z')$f$, :'num_a', :'num_b', :'num_c'));

select pg_temp.seed(format($f$insert into messaging.relay_usage (phone_hash, day, turns, tokens,
  last_key) values (%1$L, '2000-12-01', 1, 0, 'p24-key-0001'), (%1$L, '2000-12-02', 1, 0, 'p24-key-0001'),
  (%2$L, '2000-12-01', 1, 0, 'p24-key-0001'), (%3$L, '2001-06-01', 1, 0, 'p24-key-0001'),
  (%3$L, '2001-06-02', 1, 0, 'p24-key-0001')$f$, :'hash_a', :'hash_b', :'hash_c'));

select pg_temp.seed(format($f$insert into messaging.outbox (id, type, envelope, created_at) values
  ('00000000-0000-7000-8000-000000024e01', 'message.received', jsonb_build_object('data', jsonb_build_object('fromE164', %1$L, 'textRedacted', 'soup', 'providerMessageId', 'p24-c1')), '2001-06-01T18:00:00Z'),
  ('00000000-0000-7000-8000-000000024e02', 'security.secret_exposed', jsonb_build_object('data', jsonb_build_object('phoneE164', %1$L, 'kind', 'pin')), '2001-06-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024e03', 'messaging.opted_out', jsonb_build_object('data', jsonb_build_object('phoneE164', %1$L, 'keyword', 'STOP')), '2001-06-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024e04', 'message.received', jsonb_build_object('data', jsonb_build_object('fromE164', %2$L, 'textRedacted', 'tea', 'providerMessageId', 'p24-c1')), '2001-06-01T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024e05', 'message.received', jsonb_build_object('data', jsonb_build_object('fromE164', %1$L, 'textRedacted', 'later', 'providerMessageId', 'p24-c2')), '2001-06-02T00:00:00Z'),
  ('00000000-0000-7000-8000-000000024e06', 'security.secret_exposed', jsonb_build_object('data', jsonb_build_object('phoneE164', %1$L, 'kind', 'otp')), '2001-06-01T13:00:00Z')$f$,
  :'num_c', :'num_b'));

select pg_temp.seed(format($f$insert into messaging.opt_outs (phone_hash, keyword, at) values
  (%1$L, 'STOP', '2000-01-01T00:00:00Z')$f$, :'hash_c'));

-- Policies and privileges ------------------------------------------------------------------------
select results_eq(
  $$ select tablename::text collate "default" from pg_policies
     where schemaname = 'messaging' and cmd = 'DELETE'
       and tablename in ('inbound_messages', 'outbound_messages', 'contact_channels', 'relay_usage')
       and roles = array['svc_messaging_app']::name[] and permissive = 'PERMISSIVE'
       and qual = '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)'
       and with_check is null
     order by 1 $$,
  $$ values ('contact_channels'), ('inbound_messages'), ('outbound_messages'), ('relay_usage') $$,
  'one delete policy on each of the four tables, svc_messaging_app, system only');

select ok(
  has_table_privilege('svc_messaging_app', 'messaging.inbound_messages', 'delete')
  and has_table_privilege('svc_messaging_app', 'messaging.outbound_messages', 'delete')
  and has_table_privilege('svc_messaging_app', 'messaging.contact_channels', 'delete')
  and has_table_privilege('svc_messaging_app', 'messaging.relay_usage', 'delete'),
  'svc_messaging_app may delete from the four tables');

select ok(
  not has_table_privilege('svc_messaging_app', 'messaging.relay_spend', 'delete')
  and not has_table_privilege('svc_messaging_app', 'messaging.relay_flags', 'delete')
  and not has_table_privilege('svc_messaging_app', 'messaging.inbound_messages', 'truncate')
  and not has_table_privilege('svc_messaging_app', 'messaging.outbound_messages', 'truncate'),
  'still no delete on relay_spend or relay_flags, and no truncate anywhere');

select ok(
  not has_table_privilege('svc_agent_app', 'messaging.inbound_messages', 'delete')
  and not has_table_privilege('svc_user_app', 'messaging.contact_channels', 'delete')
  and not has_table_privilege('anon', 'messaging.outbound_messages', 'delete')
  and not has_table_privilege('authenticated', 'messaging.relay_usage', 'delete'),
  'no other service role, anon or authenticated can delete them');

-- Who: a user actor or no context deletes nothing ------------------------------------------------
select is(pg_temp.m(pg_temp.s('erase_inbound'), :'user_ctx', array[:'num_b', '2002-01-01T00:00:00Z']), '[]'::jsonb,
  'a user actor deletes no inbound message');
select is(pg_temp.m(pg_temp.s('erase_contact'), :'nobody', array[:'num_b', '2002-01-01T00:00:00Z']), '[]'::jsonb,
  'no context deletes no contact');
select is(pg_temp.m(pg_temp.s('erase_relay'), :'user_ctx', array[:'hash_b', '2002-01-01']), '[]'::jsonb,
  'a user actor deletes no relay_usage row');

-- Erasure (D-119): number C's part up to its closing (2001-06-01T12:00Z), never its opt-out ------
\set closed '2001-06-01T12:00:00Z'
select is(pg_temp.m(pg_temp.s('inbound_from'), :'sys', array[:'num_c', :'closed']),
  '[{"provider_message_id": "p24-c1", "media_pending": false}]'::jsonb,
  'the number''s inbound messages up to the closing are read with their photo state');

select is(
  (select jsonb_agg(x order by coalesce(x ->> 'provider_message_id', x ->> 'id')) from jsonb_array_elements(
     pg_temp.m(pg_temp.s('inbound_from'), :'sys', array[:'num_a', '2001-12-31T00:00:00Z'])) x),
  '[{"provider_message_id": "p24-a1", "media_pending": false}, {"provider_message_id": "p24-a2", "media_pending": true}, {"provider_message_id": "p24-a3", "media_pending": false}]'::jsonb,
  'a pending photo copy shows');

select is(pg_temp.m(pg_temp.s('erase_inbound'), :'sys', array[:'num_c', :'closed']),
  '[{"provider_message_id": "p24-c1"}]'::jsonb,
  'erasure deletes the number''s inbound messages up to the closing, whole rows');

-- Outbound: our own copies up to closedAt + 24 h (D-120).
select is(
  (select jsonb_agg(x order by x ->> 'id') from jsonb_array_elements(
     pg_temp.m(pg_temp.s('erase_outbound'), :'sys', array[:'num_c', '2001-06-02T12:00:00Z'])) x),
  '[{"id": "00000000-0000-7000-8000-000000024d06"}, {"id": "00000000-0000-7000-8000-000000024d08"}]'::jsonb,
  'erasure deletes the number''s outbound copies up to closedAt + 24 h (the edge included), one still sending included');

select is(pg_temp.m(pg_temp.s('erase_contact'), :'sys', array[:'num_c', :'closed']), '[]'::jsonb,
  'a contact row whose last message came after the closing is kept');

select is(pg_temp.m(pg_temp.s('erase_contact'), :'sys', array[:'num_c', '2001-06-03T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('phone_e164', :'num_c')),
  'a contact row whose last message came before the closing is deleted');

select is(pg_temp.m(pg_temp.s('erase_relay'), :'sys', array[:'hash_c', '2001-06-01']),
  '[{"day": "2001-06-01"}]'::jsonb,
  'erasure deletes the number''s relay_usage rows up to the closing day, by its keyed hash');

select is(
  (select jsonb_agg(x order by x ->> 'id') from jsonb_array_elements(
     pg_temp.m(pg_temp.s('erase_outbox'), :'sys', array[:'num_c', :'closed', '{p24-c1}'])) x),
  '[{"id": "00000000-0000-7000-8000-000000024e01"}, {"id": "00000000-0000-7000-8000-000000024e02"}]'::jsonb,
  'the message.received of each erased message goes, even written after the closing (a late photo copy), and secret_exposed up to the closing; its opt-out, another number''s and later ones stay');

select is(pg_temp.m('select count(*)::int as n from messaging.opt_outs where phone_hash = $1',
  :'sys', array[:'hash_c']), '[{"n": 1}]'::jsonb, 'the opt-out stays (STOP keeps working)');

select is(
  pg_temp.m(pg_temp.s('erase_inbound'), :'sys', array[:'num_c', :'closed'])
  || pg_temp.m(pg_temp.s('erase_outbound'), :'sys', array[:'num_c', '2001-06-02T12:00:00Z'])
  || pg_temp.m(pg_temp.s('erase_relay'), :'sys', array[:'hash_c', '2001-06-01'])
  || pg_temp.m(pg_temp.s('erase_outbox'), :'sys', array[:'num_c', :'closed', '{p24-c1}']),
  '[]'::jsonb, 'a replay deletes nothing more');

select is(
  pg_temp.m('select count(*)::int as n from messaging.inbound_messages where from_e164 = $1',
    :'sys', array[:'num_c'])
  || pg_temp.m('select count(*)::int as n from messaging.outbound_messages where to_e164 = $1',
    :'sys', array[:'num_c'])
  || pg_temp.m('select count(*)::int as n from messaging.relay_usage where phone_hash = $1',
    :'sys', array[:'hash_c'])
  || pg_temp.m('select count(*)::int as n from messaging.outbox where id in ($1, $2)',
    :'sys', array['00000000-0000-7000-8000-000000024e05', '00000000-0000-7000-8000-000000024e06']),
  '[{"n": 1}, {"n": 2}, {"n": 1}, {"n": 2}]'::jsonb,
  'what came after stays: inbound and relay after the closing, outbound 1 ms past closedAt + 24 h, later events (the number may be someone''s again)');

select is(pg_temp.m('select count(*)::int as n from messaging.inbound_messages where from_e164 = $1',
  :'sys', array[:'num_b']), '[{"n": 1}]'::jsonb, 'another number''s messages are untouched');

-- Retention (§22): before the cutoff only, oldest first, bounded --------------------------------
select is(pg_temp.m(pg_temp.s('retain_inbound_select'), :'sys', array['2001-03-01T00:00:00Z', '10']),
  '[{"provider_message_id": "p24-a1"}, {"provider_message_id": "p24-b1"}]'::jsonb,
  'old inbound messages, oldest first, never one whose photos are pending');

select is(pg_temp.m(pg_temp.s('retain_inbound_select'), :'sys', array['2001-03-01T00:00:00Z', '1']),
  '[{"provider_message_id": "p24-a1"}]'::jsonb, 'the batch limit holds');

select is(pg_temp.m(pg_temp.s('retain_inbound_select'), :'sys', array['2001-01-01T00:00:00Z', '10']),
  '[]'::jsonb, 'a message received exactly at the cutoff is kept');

select is(
  pg_temp.m(pg_temp.s('retain_inbound_delete'), :'sys',
    array['{p24-a1,p24-a2,p24-a3}', '2001-03-01T00:00:00Z']),
  '[{"provider_message_id": "p24-a1"}]'::jsonb,
  'only listed messages still past the cutoff with settled photos are deleted');

select is(
  (select jsonb_agg(x order by coalesce(x ->> 'provider_message_id', x ->> 'id')) from jsonb_array_elements(
     pg_temp.m(pg_temp.s('retain_outbound'), :'sys', array['2001-01-01T00:00:00Z', '10'])) x),
  '[{"id": "00000000-0000-7000-8000-000000024d01"}, {"id": "00000000-0000-7000-8000-000000024d04"}]'::jsonb,
  'old sends in a final status only: never sending or sent, never a newer one');

select is(pg_temp.m(pg_temp.s('retain_outbound'), :'sys', array['2001-01-01T00:00:00Z', '10']),
  '[]'::jsonb, 'nothing more to delete');

select is(pg_temp.m(pg_temp.s('retain_contacts'), :'sys', array['2001-01-01T00:00:00Z', '10']),
  jsonb_build_array(jsonb_build_object('phone_e164', :'num_a')),
  'contacts silent past the cutoff only');

select is(pg_temp.m(pg_temp.s('retain_relay'), :'sys', array['2000-12-02', '1']),
  '[{"day": "2000-12-01"}]'::jsonb, 'relay_usage before the cutoff day, one batch at a time');

select is(pg_temp.m(pg_temp.s('retain_relay'), :'sys', array['2000-12-02', '10']),
  '[{"day": "2000-12-01"}]'::jsonb, 'the next batch takes the rest; the cutoff day itself is kept');

select is(pg_temp.m(pg_temp.s('retain_contacts'), :'user_ctx', array['2002-01-01T00:00:00Z', '10']),
  '[]'::jsonb, 'a user actor deletes nothing by retention either');

select * from finish();
