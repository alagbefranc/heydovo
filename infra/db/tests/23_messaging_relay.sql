-- messaging-gateway, step 8 slice 4 (0023): relay_usage, relay_spend and relay_flags, the model
-- relay's budgets and kill switch. Shape, RLS (system only), who can reach the tables, the
-- constraints the service relies on, and the relay statements of services/messaging-gateway/src/db.ts
-- run verbatim as svc_messaging_app (test/db.test.ts keeps each text equal to the one in src/db.ts).
-- Every row is added by this test and rolled back with it (days in 2001 and 2100, hashes of its own), so it
-- can run on a database in use; the kill switch is only checked as set after setting it.
\ir helpers.psql
select plan(32);

\set hash_1 cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc
\set hash_2 dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd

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
  ('kill', $sql$select key from messaging.relay_flags where key = 'kill_switch'$sql$),
  ('reserve', $sql$insert into messaging.relay_usage as u (phone_hash, day, turns,
  tokens, last_key) values ($1, $2, 1, 0, $3)
  on conflict (phone_hash, day) do update set
    turns = u.turns + case when u.last_key = excluded.last_key then 0 else 1 end,
    last_key = excluded.last_key
  where u.tokens <= $5::int and (u.last_key = excluded.last_key or u.turns < $4::int)
  returning turns, tokens$sql$),
  ('day_spend', $sql$select micro_usd, estimated_usd from messaging.relay_spend
  where day = $1$sql$),
  ('tokens', $sql$update messaging.relay_usage set tokens = tokens + $3::int
  where phone_hash = $1 and day = $2$sql$),
  ('spend_add', $sql$insert into messaging.relay_spend as s (day, micro_usd,
  estimated_usd) values ($1, $2, $3) on conflict (day) do update set
    micro_usd = s.micro_usd + excluded.micro_usd,
    estimated_usd = s.estimated_usd + excluded.estimated_usd
  returning micro_usd$sql$),
  ('settle', $sql$update messaging.relay_spend set micro_usd = micro_usd + $2,
  estimated_usd = greatest(estimated_usd + $3, 0) where day = $1 returning micro_usd$sql$),
  ('use', $sql$select to_char(day, 'YYYY-MM-DD') as day, sum(turns)::int as turns,
  sum(micro_usd)::bigint as micro_usd from (
    select day, turns, 0::bigint as micro_usd from messaging.relay_usage where day >= $1
    union all
    select day, 0, micro_usd + estimated_usd from messaging.relay_spend where day >= $1) as totals
  group by day order by day$sql$),
  ('month', $sql$select coalesce(sum(micro_usd + estimated_usd), 0)::bigint as micro_usd
  from messaging.relay_spend where day >= $1 and day < $2$sql$),
  ('flag', $sql$insert into messaging.relay_flags (key, at, reason)
  values ($1, $2, $3) on conflict (key) do nothing returning key$sql$);
create function pg_temp.s(p_name text) returns text language sql as
  $$ select sql from stmt where name = p_name $$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from pg_class c
   where c.oid in ('messaging.relay_usage'::regclass, 'messaging.relay_spend'::regclass,
                   'messaging.relay_flags'::regclass)
     and pg_get_userbyid(c.relowner) = 'svc_messaging_owner'
     and c.relrowsecurity and c.relforcerowsecurity),
  3, 'the three tables exist, owned by svc_messaging_owner, RLS enabled and forced');

select results_eq(
  $$ select tablename::text collate "default", cmd::text collate "default" from pg_policies
     where schemaname = 'messaging' and tablename like 'relay\_%'
       and roles = array['svc_messaging_app']::name[] and permissive = 'PERMISSIVE'
       and qual is not distinct from (case when cmd = 'INSERT' then null else
         '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)' end)
       and with_check is not distinct from (case when cmd in ('SELECT', 'DELETE') then null else
         '(( SELECT ctx.actor_kind() AS actor_kind) = ''system''::text)' end)
     order by 1, 2 $$,
  $$ values ('relay_flags', 'INSERT'), ('relay_flags', 'SELECT'),
            ('relay_spend', 'INSERT'), ('relay_spend', 'SELECT'), ('relay_spend', 'UPDATE'),
            ('relay_usage', 'DELETE'), ('relay_usage', 'INSERT'), ('relay_usage', 'SELECT'),
            ('relay_usage', 'UPDATE') $$,
  'svc_messaging_app: exactly these policies, one per command, system only (DELETE from 0024)');

select is(
  (select count(*)::int from pg_policies
   where schemaname = 'messaging' and tablename like 'relay\_%'),
  9, 'no other role has a policy on them');

select ok(
  has_table_privilege('svc_messaging_app', 'messaging.relay_usage', 'delete')
  and not has_table_privilege('svc_messaging_app', 'messaging.relay_spend', 'delete')
  and not has_table_privilege('svc_messaging_app', 'messaging.relay_flags', 'delete')
  and not has_table_privilege('svc_messaging_app', 'messaging.relay_flags', 'update'),
  'delete on relay_usage only (0024: erasure and retention), no update on the flags (each set once)');

select ok(
  not has_table_privilege('svc_agent_app', 'messaging.relay_usage', 'select')
  and not has_table_privilege('svc_user_app', 'messaging.relay_spend', 'select')
  and not has_table_privilege('svc_agent_app', 'messaging.relay_flags', 'insert')
  and not has_table_privilege('anon', 'messaging.relay_flags', 'select')
  and not has_table_privilege('authenticated', 'messaging.relay_usage', 'select'),
  'no other service role, anon or authenticated can reach them');

-- relay_usage: the per-number turn, reserved atomically; $5 is the tokens the number may have used
-- (its limit less this call's prompt estimate) ----------------------------------------------------
select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0001', '2', '100']),
  '[{"turns": 1, "tokens": 0}]'::jsonb, 'a first turn of the day is reserved');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0001', '2', '100']),
  '[{"turns": 1, "tokens": 0}]'::jsonb, 'a repeat of the last key is not a new turn');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0002', '2', '100']),
  '[{"turns": 2, "tokens": 0}]'::jsonb, 'a new key is the next turn');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0003', '2', '100']),
  '[]'::jsonb, 'at the turn limit a new key is refused');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0002', '2', '100']),
  '[{"turns": 2, "tokens": 0}]'::jsonb, 'at the turn limit a repeat of the last key still goes through');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-03', 'relay-key-0003', '2', '100']),
  '[{"turns": 1, "tokens": 0}]'::jsonb, 'a new UTC day starts again');

select is(pg_temp.m(pg_temp.s('tokens'), :'sys', array[:'hash_1', '2001-01-02', '100']), '1'::jsonb,
  'a try''s tokens are added to the number''s day');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0002', '5', '100']),
  '[{"turns": 2, "tokens": 100}]'::jsonb, 'tokens used up to the room still go through, reporting them');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0002', '5', '99']),
  '[]'::jsonb, 'past the room even a repeat is refused');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_2', '2001-01-02', 'relay-key-0001', '2', '100']),
  '[{"turns": 1, "tokens": 0}]'::jsonb, 'another number has its own count');

select is(pg_temp.m(pg_temp.s('reserve'), :'sys', array['+12045550123', '2001-01-04', 'relay-key-0001', '2', '100']),
  '"23514"'::jsonb, 'a number is never stored, only a 64-hex hash');

select is(pg_temp.m(pg_temp.s('reserve'), :'user_ctx', array[:'hash_2', '2001-01-05', 'relay-key-0001', '2', '100']),
  '"42501"'::jsonb, 'a user actor cannot write it');

-- relay_spend ------------------------------------------------------------------------------------
select is(pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-01-02', '1500', '0']),
  '[{"micro_usd": 1500}]'::jsonb, 'a day''s first reported spend');

select is(pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-01-02', '2500', '700']),
  '[{"micro_usd": 4000}]'::jsonb, 'later spend adds up, the reported total returned');

select is(
  pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-01-31', '-1', '0'])
  || pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-01-31', '0', '-1']),
  '["23514", "23514"]'::jsonb, 'neither kind of spend is ever negative');

select is(
  pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-01-31', '1000', '0'])
  || pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-02-01', '9000', '0'])
  || pg_temp.m(pg_temp.s('month'), :'sys', array['2001-01-01', '2001-02-01'])
  || pg_temp.m(pg_temp.s('day_spend'), :'sys', array['2001-01-02']),
  '[{"micro_usd": 1000}, {"micro_usd": 9000}, {"micro_usd": 5700}, {"micro_usd": 4000, "estimated_usd": 700}]'::jsonb,
  'the month sums both kinds over its own days only; the day reads its own, apart');

select is(pg_temp.m(pg_temp.s('day_spend'), :'nobody', array['2001-01-02']), '[]'::jsonb,
  'no context reads nothing');

-- What a call may cost is held as an estimate before it is made, then settled (src/relay.ts).
select is(
  pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2001-03-01', '0', '45000'])
  || pg_temp.m(pg_temp.s('settle'), :'sys', array['2001-03-01', '900', '-45000'])
  || pg_temp.m(pg_temp.s('day_spend'), :'sys', array['2001-03-01']),
  '[{"micro_usd": 0}, {"micro_usd": 900}, {"micro_usd": 900, "estimated_usd": 0}]'::jsonb,
  'a held estimate becomes the reported cost');

select is(
  pg_temp.m(pg_temp.s('settle'), :'sys', array['2001-03-01', '0', '-5'])
  || pg_temp.m(pg_temp.s('day_spend'), :'sys', array['2001-03-01']),
  '[{"micro_usd": 900}, {"micro_usd": 900, "estimated_usd": 0}]'::jsonb,
  'settling more than is held stops at zero');

select is(pg_temp.m(pg_temp.s('tokens'), :'sys', array[:'hash_1', '2001-01-02', '-40'])
  || pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2001-01-02', 'relay-key-0002', '5', '100']),
  '[1, {"turns": 2, "tokens": 60}]'::jsonb, 'a number''s held tokens are given back');

-- The runaway watch's totals per day (src/watch.ts), in 2100 so only this test's rows count.
with seeded as materialized (
  select pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2100-01-02', 'relay-key-0001', '5', '100'])
    || pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_1', '2100-01-02', 'relay-key-0002', '5', '100'])
    || pg_temp.m(pg_temp.s('reserve'), :'sys', array[:'hash_2', '2100-01-02', 'relay-key-0001', '5', '100'])
    || pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2100-01-02', '1500', '700'])
    || pg_temp.m(pg_temp.s('spend_add'), :'sys', array['2100-01-03', '0', '300']) as r)
select is((select pg_temp.m(pg_temp.s('use'), :'sys', array['2100-01-02']) from seeded where r is not null),
  '[{"day": "2100-01-02", "turns": 3, "micro_usd": 2200},
    {"day": "2100-01-03", "turns": 0, "micro_usd": 300}]'::jsonb,
  'the model''s turns and spend of both kinds, per day, from a day on');

select is(pg_temp.m(pg_temp.s('settle'), :'user_ctx', array['2001-03-01', '900', '0'])
  || pg_temp.m(pg_temp.s('use'), :'nobody', array['2100-01-02']),
  '[]'::jsonb, 'a user actor settles nothing, no context reads no totals');

-- relay_flags ------------------------------------------------------------------------------------
select is(
  pg_temp.m(pg_temp.s('flag'), :'sys', array['alert_50:2001-01', '2001-01-02T12:00:00Z', 'budget_alert'])
  || pg_temp.m(pg_temp.s('flag'), :'sys', array['alert_50:2001-01', '2001-01-02T13:00:00Z', 'budget_alert']),
  '[{"key": "alert_50:2001-01"}]'::jsonb, 'a month''s warning is set once');

with f as materialized (
  select pg_temp.m(pg_temp.s('flag'), :'sys',
    array['kill_switch', '2001-01-02T12:00:00Z', 'global_ceiling']) as r)
select is((select pg_temp.m(pg_temp.s('kill'), :'sys') from f),
  '[{"key": "kill_switch"}]'::jsonb, 'the kill switch, once set, reads as on');

select is(pg_temp.m(pg_temp.s('flag'), :'sys', array['alert_70:2001-01', '2001-01-02T12:00:00Z', 'budget_alert']),
  '"23514"'::jsonb, 'only the kill switch and the 50% and 80% warnings are flags');

select is(pg_temp.m(pg_temp.s('flag'), :'user_ctx', array['alert_80:2001-01', '2001-01-02T12:00:00Z', 'budget_alert']),
  '"42501"'::jsonb, 'a user actor cannot set a flag');

select is(pg_temp.m(pg_temp.s('kill'), :'nobody'), '[]'::jsonb,
  'no context reads no kill switch');

select * from finish();
