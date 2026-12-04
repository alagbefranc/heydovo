-- messaging-gateway, step 8 slice 1 (0021): inbound_messages and opt_outs. Shape, RLS (system only),
-- who can reach the tables, the constraints the service relies on, and every statement of
-- services/messaging-gateway/src/db.ts run verbatim as svc_messaging_app with the context withSystem
-- sets (test/db.test.ts keeps each text equal to the one in src/db.ts). Parameters are put in as
-- untyped literals, as node-postgres sends them. Every row is added by this test and rolled back
-- with it, and every assertion is filtered to those rows, so it can run on a database in use.
\ir helpers.psql
select plan(26);

\set msg_1 00000000-0000-7000-8000-00000000d001
\set msg_2 00000000-0000-7000-8000-00000000d002
\set hash_1 aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa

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
\set user_ctx '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-00000000d0ff"}'
\set nobody '{}'

-- The statements of src/db.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('insert', $sql$insert into messaging.inbound_messages (id, provider_message_id,
  from_e164, channel, type, button_id, text_redacted, redaction_kinds, source_tag, received_at,
  media_keys, media_pending)
  values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11::text[], $12)
  on conflict (provider_message_id) do nothing returning id$sql$),
  ('opt_out', $sql$insert into messaging.opt_outs (phone_hash, keyword, at)
  values ($1, $2, $3) on conflict (phone_hash) do nothing returning phone_hash$sql$),
  ('opt_in', $sql$delete from messaging.opt_outs where phone_hash = $1 returning phone_hash$sql$),
  ('actor', $sql$select set_config('app.actor_kind', $1, true), set_config('app.user_id', $2, true)$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_class c
   where c.oid in ('messaging.inbound_messages'::regclass, 'messaging.opt_outs'::regclass)
     and pg_get_userbyid(c.relowner) = 'svc_messaging_owner'
     and c.relrowsecurity and c.relforcerowsecurity),
  2, 'both tables exist, owned by svc_messaging_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default" from pg_attribute
     where attrelid = 'messaging.opt_outs'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('phone_hash'), ('keyword'), ('at') $$,
  'opt_outs holds the keyed hash, the keyword and when: never the number');

-- Policies and privileges -------------------------------------------------------------------------
select results_eq(
  $$ select tablename::text collate "default", cmd::text collate "default" from pg_policies
     where schemaname = 'messaging' and tablename in ('inbound_messages', 'opt_outs')
       and roles = array['svc_messaging_app']::name[] and permissive = 'PERMISSIVE'
       and coalesce(qual, with_check) = '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)'
     order by 1, 2 $$,
  $$ values ('inbound_messages', 'DELETE'), ('inbound_messages', 'INSERT'),
            ('inbound_messages', 'SELECT'), ('inbound_messages', 'UPDATE'),
            ('opt_outs', 'DELETE'), ('opt_outs', 'INSERT'), ('opt_outs', 'SELECT') $$,
  'svc_messaging_app: exactly these policies, one per command, system only (UPDATE from 0022, DELETE from 0024)');

select is(
  (select count(*)::int from pg_policies
   where schemaname = 'messaging' and tablename in ('inbound_messages', 'opt_outs')),
  7, 'no other role has a policy on them');

select ok(
  not has_table_privilege('svc_messaging_app', 'messaging.inbound_messages', 'update')
  and has_table_privilege('svc_messaging_app', 'messaging.inbound_messages', 'delete')
  and not has_table_privilege('svc_messaging_app', 'messaging.opt_outs', 'update'),
  'no update on either table (the photo columns only, 0022); delete on inbound_messages from 0024');

select ok(
  not has_table_privilege('svc_user_app', 'messaging.inbound_messages', 'select')
  and not has_table_privilege('svc_user_app', 'messaging.opt_outs', 'select')
  and not has_table_privilege('anon', 'messaging.opt_outs', 'select')
  and not has_table_privilege('authenticated', 'messaging.inbound_messages', 'select'),
  'no other service role, anon or authenticated can read them');

-- The service's statements, verbatim ----------------------------------------------------------------
select is(jsonb_typeof(pg_temp.m(pg_temp.s('actor'), :'nobody', array['system', ''])), 'array',
  'SET_ACTOR_SQL runs as svc_messaging_app');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array[:'msg_1', 'tx-00000000-test-0001', '+12045550123', 'sms',
    'text', null, 'card [REDACTED_CARD]', '{card}', 'poster_1', '2026-12-03T12:00:00Z', '{}', 'false']),
  format('[{"id": "%s"}]', :'msg_1')::jsonb,
  'a new message is stored');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array[:'msg_2', 'tx-00000000-test-0001', '+12045550123', 'sms',
    'text', null, 'again', '{}', null, '2026-12-03T12:00:01Z', '{}', 'false']),
  '[]'::jsonb, 'a redelivery (same provider id) writes nothing and returns no row');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array[:'msg_2', 'tx-00000000-test-0002', '+12045550123',
    'whatsapp', 'button', 'va:[REDACTED]', 'Accept', '{}', null, '2026-12-03T12:00:02Z', '{}', 'false']),
  format('[{"id": "%s"}]', :'msg_2')::jsonb,
  'a vendor button is stored only with its token hidden');

select is(
  pg_temp.m(pg_temp.s('opt_out'), :'sys', array[:'hash_1', 'STOP', '2026-12-03T12:00:00Z']),
  format('[{"phone_hash": "%s"}]', :'hash_1')::jsonb, 'an opt-out is recorded');

select is(
  pg_temp.m(pg_temp.s('opt_out'), :'sys', array[:'hash_1', 'ARRÊT', '2026-12-03T12:00:05Z']),
  '[]'::jsonb, 'a second opt-out from the same number changes nothing');

select is(
  pg_temp.m(pg_temp.s('opt_in'), :'sys', array[:'hash_1']),
  format('[{"phone_hash": "%s"}]', :'hash_1')::jsonb, 'opting back in removes the record');

select is(pg_temp.m(pg_temp.s('opt_in'), :'sys', array[:'hash_1']), '[]'::jsonb,
  'opting in a number that is not opted out removes nothing');

-- Other actors -----------------------------------------------------------------------------------
select is(
  pg_temp.m('select id from messaging.inbound_messages where id in ($1, $2)', :'user_ctx',
    array[:'msg_1', :'msg_2']),
  '[]'::jsonb, 'a user actor reads no message');

select is(
  pg_temp.m('select id from messaging.inbound_messages where id in ($1, $2)', :'nobody',
    array[:'msg_1', :'msg_2']),
  '[]'::jsonb, 'no context reads no message');

select is(
  pg_temp.m(pg_temp.s('insert'), :'user_ctx', array['00000000-0000-7000-8000-00000000d003',
    'tx-00000000-test-0003', '+12045550123', 'sms', 'text', null, 'x', '{}', null,
    '2026-12-03T12:00:00Z', '{}', 'false']),
  '"42501"'::jsonb, 'a user actor cannot store a message');

select is(
  pg_temp.m(pg_temp.s('opt_out'), :'nobody', array[:'hash_1', 'STOP', '2026-12-03T12:00:00Z']),
  '"42501"'::jsonb, 'no context cannot record an opt-out');

select is(
  pg_temp.m('select id from messaging.inbound_messages where id = $1', :'sys', array[:'msg_1'],
    'svc_user_app'),
  '"42501"'::jsonb, 'another service''s role is refused');

select is(
  pg_temp.m('update messaging.inbound_messages set text_redacted = $2 where id = $1', :'sys',
    array[:'msg_1', 'changed']),
  '"42501"'::jsonb, 'a stored message cannot be changed');

-- Constraints ------------------------------------------------------------------------------------
select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000d004',
    'tx-00000000-test-0004', '+12045550123', 'whatsapp', 'button', 'va:LIVETOKEN', 'Accept', '{}',
    null, '2026-12-03T12:00:00Z', '{}', 'false']),
  '"23514"'::jsonb, 'a live vendor button token is refused');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000d008',
    'tx-00000000-test-0008', '+12045550123', 'whatsapp', 'button', ' VA:livetoken', 'Accept', '{}',
    null, '2026-12-03T12:00:00Z', '{}', 'false']),
  '"23514"'::jsonb, 'a live vendor token is refused however it is cased or spaced');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000d005',
    'tx-00000000-test-0005', '2045550123', 'sms', 'text', null, 'x', '{}', null,
    '2026-12-03T12:00:00Z', '{}', 'false']),
  '"23514"'::jsonb, 'a sender that is not E.164 is refused');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000d006',
    'tx-00000000-test-0006', '+12045550123', 'sms', 'button', null, 'x', '{}', null,
    '2026-12-03T12:00:00Z', '{}', 'false']),
  '"23514"'::jsonb, 'a button reply without its id is refused');

select is(
  pg_temp.m(pg_temp.s('insert'), :'sys', array['00000000-0000-7000-8000-00000000d007',
    'tx-00000000-test-0007', '+12045550123', 'sms', 'text', null, 'x', '{4821}', 'Bad Tag',
    '2026-12-03T12:00:00Z', '{}', 'false']),
  '"23514"'::jsonb, 'digits as a redaction kind, or a malformed source tag, are refused');

select is(
  pg_temp.m(pg_temp.s('opt_out'), :'sys', array['+12045550123', 'STOP', '2026-12-03T12:00:00Z']),
  '"23514"'::jsonb, 'a number in place of its hash is refused');

select * from finish();
