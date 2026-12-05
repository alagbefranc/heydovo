-- agent-orchestrator, step 16 phase 2 (0031): the `agent` schema. Shape, RLS (forced, system only,
-- one policy per command), privileges, constraints, and every statement of
-- services/agent-orchestrator/src/db.ts run verbatim as svc_agent_app (test/db.test.ts keeps each
-- text equal to the one in src/db.ts): conversations, logs, routes, erasure and retention.
-- Every row is added by this test and rolled back with it (ids and do keys of its own, dates in 2000
-- and 2001, cutoffs in 2001), so it can run on a database in use.
\ir helpers.psql
select plan(40);

\set user_a '00000000-0000-7000-8000-00000031aa01'
\set user_b '00000000-0000-7000-8000-00000031bb01'
\set conv_a '00000000-0000-7000-8000-00000031ca01'
\set conv_b '00000000-0000-7000-8000-00000031cb01'
\set conv_c '00000000-0000-7000-8000-00000031cc01'
\set key_a 'a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a31a'
\set key_b 'b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b31b'
\set key_c 'c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c31c'
\set order_a '00000000-0000-7000-8000-00000031da01'
\set order_c '00000000-0000-7000-8000-00000031dc01'
\set sha 'd31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d31d'

-- Runs `p_sql` as `p_role` (svc_agent_app by default) with the context `p_ctx`, its $n replaced by
-- the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON array for a
-- statement with RETURNING or a select, otherwise the number of rows changed, or the error's
-- SQLSTATE as a JSON string. Role and context are cleared afterwards either way.
create function pg_temp.m(p_sql text, p_ctx jsonb, p_args text[] default '{}',
  p_role text default 'svc_agent_app') returns jsonb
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
\set user_ctx '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-00000031aa01"}'
\set nobody '{}'

-- The statements of src/db.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('CONVERSATION_UPSERT_SQL', $sql$insert into agent.conversations as c (id, do_key, user_id,
  last_at) values ($1, $2, $3, $4)
  on conflict (do_key) do update set last_at = greatest(c.last_at, excluded.last_at),
    user_id = coalesce(excluded.user_id, c.user_id)
  returning id$sql$),
  ('PROMPT_INSERT_SQL', $sql$insert into agent.prompt_versions (version, sha256)
  values ($1, $2) on conflict (version) do nothing$sql$),
  ('LOG_INSERT_SQL', $sql$insert into agent.agent_logs (id, conversation_id, at, path,
  prompt_version, model, model_calls, tool_calls, filter_blocks, prompt_tokens, completion_tokens,
  latency_ms) values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::text[], $10, $11, $12)$sql$),
  ('ROUTE_INSERT_SQL', $sql$insert into agent.routes (ref_id, ref_type, ref, conversation_id,
  created_at) values ($1, $2, $3, $4, $5) on conflict (ref_id) do nothing$sql$),
  ('ROUTE_SELECT_SQL', $sql$select r.ref, r.ref_type, c.do_key, c.user_id from agent.routes r
  join agent.conversations c on c.id = r.conversation_id where r.ref_id = $1$sql$),
  ('DETACH_CONVERSATION_SQL', $sql$delete from agent.conversations
  where do_key = $1 and user_id <> $2 returning id$sql$),
  ('USER_CONVERSATIONS_SQL', $sql$select id, do_key from agent.conversations where user_id = $1 order by id$sql$),
  ('ERASE_LOGS_SQL', $sql$delete from agent.agent_logs where conversation_id in
  (select id from agent.conversations where user_id = $1) returning id$sql$),
  ('ERASE_ROUTES_SQL', $sql$delete from agent.routes where conversation_id in
  (select id from agent.conversations where user_id = $1) returning ref_id$sql$),
  ('ERASE_CONVERSATIONS_SQL', $sql$delete from agent.conversations where user_id = $1 returning id$sql$),
  ('RETAIN_LOGS_SQL', $sql$delete from agent.agent_logs where at < $1 returning id$sql$),
  ('RETAIN_ROUTES_SQL', $sql$delete from agent.routes where created_at < $1 returning ref_id$sql$),
  ('RETAIN_CONVERSATIONS_SQL', $sql$delete from agent.conversations c where c.last_at < $1
  and not exists (select 1 from agent.agent_logs l where l.conversation_id = c.id)
  and not exists (select 1 from agent.routes r where r.conversation_id = c.id)
  returning id$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape, RLS and privileges ----------------------------------------------------------------------
select tables_are('agent',
  array['outbox', 'processed_events', 'conversations', 'prompt_versions', 'agent_logs', 'routes',
    'eval_runs'], 'the agent schema has exactly its tables');

select results_eq(
  $$ select relname::text collate "default" from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'agent' and c.relkind = 'r' and c.relrowsecurity and c.relforcerowsecurity
     order by 1 $$,
  $$ values ('agent_logs'), ('conversations'), ('eval_runs'), ('outbox'), ('processed_events'),
    ('prompt_versions'), ('routes') $$,
  'RLS is enabled and forced on every agent table');

select results_eq(
  $$ select tablename::text collate "default", cmd::text collate "default" from pg_policies
     where schemaname = 'agent' and tablename in ('conversations', 'prompt_versions', 'agent_logs',
       'routes', 'eval_runs')
       and roles = array['svc_agent_app']::name[] and permissive = 'PERMISSIVE'
       and coalesce(qual, with_check) = '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)'
     order by 1, 2 $$,
  $$ values ('agent_logs', 'DELETE'), ('agent_logs', 'INSERT'), ('agent_logs', 'SELECT'),
    ('conversations', 'DELETE'), ('conversations', 'INSERT'), ('conversations', 'SELECT'),
    ('conversations', 'UPDATE'), ('eval_runs', 'INSERT'), ('eval_runs', 'SELECT'),
    ('eval_runs', 'UPDATE'), ('prompt_versions', 'INSERT'), ('prompt_versions', 'SELECT'),
    ('routes', 'DELETE'), ('routes', 'INSERT'), ('routes', 'SELECT') $$,
  'one policy per command, svc_agent_app, system only');

select is(
  (select count(*)::int from pg_policies where schemaname = 'agent'
     and tablename in ('conversations', 'prompt_versions', 'agent_logs', 'routes', 'eval_runs')),
  15, 'no other policy on the agent tables');

select ok(
  not has_table_privilege('svc_agent_app', 'agent.prompt_versions', 'update')
  and not has_table_privilege('svc_agent_app', 'agent.prompt_versions', 'delete')
  and not has_table_privilege('svc_agent_app', 'agent.agent_logs', 'update')
  and not has_table_privilege('svc_agent_app', 'agent.routes', 'update')
  and not has_table_privilege('svc_agent_app', 'agent.eval_runs', 'delete')
  and not has_table_privilege('svc_agent_app', 'agent.agent_logs', 'truncate'),
  'prompt versions are written once; logs and routes never changed; no truncate');

select ok(
  not has_table_privilege('svc_messaging_app', 'agent.agent_logs', 'select')
  and not has_table_privilege('svc_user_app', 'agent.conversations', 'select')
  and not has_table_privilege('anon', 'agent.routes', 'select')
  and not has_table_privilege('authenticated', 'agent.agent_logs', 'select'),
  'no other service role, anon or authenticated can read them');

-- Writes as the Durable Object does them -------------------------------------------------------
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'sys',
  array[:'conv_a', :'key_a', null, '2001-01-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('id', :'conv_a')), 'a new conversation, user unknown');
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'sys',
  array['00000000-0000-7000-8000-00000031ffff', :'key_a', :'user_a', '2000-06-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('id', :'conv_a')),
  'the same Durable Object keeps its id; the user is learned');
select is((select last_at from agent.conversations where id = :'conv_a'),
  '2001-01-01T00:00:00Z'::timestamptz, 'last_at never moves back');
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'sys',
  array[:'conv_a', :'key_a', null, '2001-02-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('id', :'conv_a')), 'a later turn without a user');
select is((select user_id from agent.conversations where id = :'conv_a'), :'user_a'::uuid,
  'a later turn without a user keeps the known one');
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'user_ctx',
  array[:'conv_b', :'key_b', null, '2001-01-01T00:00:00Z']), '"42501"'::jsonb,
  'a user actor writes no conversation');
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'sys',
  array[:'conv_b', 'not-a-key', null, '2001-01-01T00:00:00Z']), '"23514"'::jsonb,
  'a do key is 64 hex characters (never a phone number)');
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'sys',
  array[:'conv_b', :'key_b', :'user_b', '2001-03-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('id', :'conv_b')), 'user B''s conversation');
select is(pg_temp.m(pg_temp.s('CONVERSATION_UPSERT_SQL'), :'sys',
  array[:'conv_c', :'key_c', null, '2000-01-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('id', :'conv_c')), 'an old conversation, no user');

select is(pg_temp.m(pg_temp.s('PROMPT_INSERT_SQL'), :'sys', array['2026-12-04.9', :'sha']),
  '1'::jsonb, 'a prompt version is recorded');
select is(pg_temp.m(pg_temp.s('PROMPT_INSERT_SQL'), :'sys', array['2026-12-04.9', :'sha']),
  '0'::jsonb, 'again: nothing (written once)');

select is(pg_temp.m(pg_temp.s('LOG_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000031e001',
  :'conv_a', '2000-06-01T00:00:00Z', 'model', '2026-12-04.9', 'moonshotai/Kimi-K3', '2',
  '[{"name": "track", "outcome": "ok"}]', '{}', '900', '40', '1200']), '1'::jsonb,
  'an old log for conversation A');
select is(pg_temp.m(pg_temp.s('LOG_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000031e002',
  :'conv_a', '2001-06-01T00:00:00Z', 'emergency', '2026-12-04.9', null, '0', '[]', '{}', null, null,
  '5']), '1'::jsonb, 'a recent log for conversation A');
select is(pg_temp.m(pg_temp.s('LOG_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000031e003',
  :'conv_b', '2001-06-01T00:00:00Z', 'model', '2026-12-04.9', null, '1', '[]', '{phone,url}', null,
  null, '5']), '1'::jsonb, 'a log for conversation B with the reply filter''s block kinds');
select is(pg_temp.m(pg_temp.s('LOG_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000031e004',
  :'conv_b', '2001-06-01T00:00:00Z', 'Some Text with spaces', '2026-12-04.9', null, '1', '[]', '{}',
  null, null, '5']), '"23514"'::jsonb, 'a path is a code, never free text');
select is(pg_temp.m(pg_temp.s('LOG_INSERT_SQL'), :'user_ctx', array['00000000-0000-7000-8000-00000031e005',
  :'conv_a', '2001-06-01T00:00:00Z', 'model', '2026-12-04.9', null, '1', '[]', '{}', null, null,
  '5']), '"42501"'::jsonb, 'a user actor writes no log');

select is(pg_temp.m(pg_temp.s('ROUTE_INSERT_SQL'), :'sys',
  array[:'order_a', 'order', 'D4821', :'conv_a', '2001-06-01T00:00:00Z']), '1'::jsonb,
  'a route for order A');
select is(pg_temp.m(pg_temp.s('ROUTE_INSERT_SQL'), :'sys',
  array[:'order_a', 'order', 'D4821', :'conv_b', '2001-06-02T00:00:00Z']), '0'::jsonb,
  'another conversation cannot take an order''s route');
select is(pg_temp.m(pg_temp.s('ROUTE_INSERT_SQL'), :'sys',
  array[:'order_c', 'order', 'P1234', :'conv_c', '2000-01-01T00:00:00Z']), '1'::jsonb,
  'an old route for conversation C');
select is(pg_temp.m(pg_temp.s('ROUTE_SELECT_SQL'), :'sys', array[:'order_a']),
  jsonb_build_array(jsonb_build_object('ref', 'D4821', 'ref_type', 'order', 'do_key', :'key_a',
    'user_id', :'user_a')),
  'an order''s route leads to its conversation and its person');
select is(pg_temp.m(pg_temp.s('ROUTE_SELECT_SQL'), :'nobody', array[:'order_a']), '[]'::jsonb,
  'no context reads no route');
select is(pg_temp.m(pg_temp.s('USER_CONVERSATIONS_SQL'), :'sys', array[:'user_a']),
  jsonb_build_array(jsonb_build_object('id', :'conv_a', 'do_key', :'key_a')),
  'a user''s conversations');

-- Erasure (§22): user A's logs, routes and conversation; B's untouched ----------------------------
select is(pg_temp.m(pg_temp.s('ERASE_LOGS_SQL'), :'user_ctx', array[:'user_a']), '[]'::jsonb,
  'a user actor erases nothing');
select is(jsonb_array_length(pg_temp.m(pg_temp.s('ERASE_LOGS_SQL'), :'sys', array[:'user_a'])), 2,
  'user A''s two logs are erased');
select is(pg_temp.m(pg_temp.s('ERASE_ROUTES_SQL'), :'sys', array[:'user_a']),
  jsonb_build_array(jsonb_build_object('ref_id', :'order_a')), 'user A''s route is erased');
select is(pg_temp.m(pg_temp.s('ERASE_CONVERSATIONS_SQL'), :'sys', array[:'user_a']),
  jsonb_build_array(jsonb_build_object('id', :'conv_a')), 'user A''s conversation is erased');
select is((select count(*)::int from agent.agent_logs where conversation_id = :'conv_b'), 1,
  'user B''s log is untouched');

-- Retention (§22): before 2001-01-01 -------------------------------------------------------------
select is(pg_temp.m(pg_temp.s('RETAIN_LOGS_SQL'), :'sys', array['2001-01-01T00:00:00Z']), '[]'::jsonb,
  'no log older than the cutoff is left (B''s recent one stays)');
select is(pg_temp.m(pg_temp.s('RETAIN_ROUTES_SQL'), :'sys', array['2001-01-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('ref_id', :'order_c')), 'the old route goes');
select is(pg_temp.m(pg_temp.s('RETAIN_CONVERSATIONS_SQL'), :'sys', array['2001-04-01T00:00:00Z']),
  jsonb_build_array(jsonb_build_object('id', :'conv_c')),
  'an old conversation with nothing pointing at it goes; B, with a log, stays');

-- The number changes hands (D-135 item 3) --------------------------------------------------------
select is(pg_temp.m(pg_temp.s('ROUTE_INSERT_SQL'), :'sys',
  array[:'order_a', 'order', 'D4821', :'conv_b', '2001-06-01T00:00:00Z']), '1'::jsonb,
  'a route for user B''s order');
select is(pg_temp.m(pg_temp.s('DETACH_CONVERSATION_SQL'), :'sys', array[:'key_b', :'user_b']),
  '[]'::jsonb, 'the same person keeps their conversation');
select is(pg_temp.m(pg_temp.s('DETACH_CONVERSATION_SQL'), :'sys', array[:'key_b', :'user_a']),
  jsonb_build_array(jsonb_build_object('id', :'conv_b')), 'a new person: the earlier one''s row goes');
select ok(not exists (select 1 from agent.agent_logs where conversation_id = :'conv_b')
  and not exists (select 1 from agent.routes where ref_id = :'order_a'),
  'with its logs and routes');

select * from finish();
