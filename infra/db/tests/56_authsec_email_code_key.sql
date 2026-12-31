-- auth-security-service: one emailed code per tap (migration 0056; D-241 item 31 (d), D-251). The
-- three columns `authsec.email_challenges` gains, their checks, rights and trigger, and that the
-- service without them (its insert, word for word, as pgTAP 14 runs it) works as before. The
-- statements that first use them are the service's own change. Every row is added here and rolled
-- back with it.
\ir helpers.psql

select plan(18);

\set u1 00000000-0000-4000-8000-00000000f561
\set l1 00000000-0000-7000-8000-00000000f571
\set l2 00000000-0000-7000-8000-00000000f572
\set c1 00000000-0000-7000-8000-00000000f581
\set c2 00000000-0000-7000-8000-00000000f582
\set c3 00000000-0000-7000-8000-00000000f583
\set c4 00000000-0000-7000-8000-00000000f584
\set c5 00000000-0000-7000-8000-00000000f585
\set sys '{"actor_kind": "system"}'

-- A code started with a key, as svc_auth_app: `ok:1` or the SQLSTATE.
create function pg_temp.start56(p_id text, p_link text, p_key text) returns text language sql as $$
  select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.email_challenges
          (id, user_id, link_id, code_hash, expires_at, idempotency_key)
        values (%L, '00000000-0000-4000-8000-00000000f561', %L, repeat('a', 64),
          now() + interval '10 minutes', %L) $q$, p_id, p_link, p_key))
$$;

-- One update of one code: `ok:<rows>` or the SQLSTATE.
create function pg_temp.set56(p_id text, p_set text) returns text language sql as $$
  select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
    format('update authsec.email_challenges set %s where id = %L', p_set, p_id))
$$;

-- Shape and rights -------------------------------------------------------------------------------
select results_eq(
  $$ select a.attname::text collate "default",
            format_type(a.atttypid, a.atttypmod) collate "default", a.attnotnull,
            coalesce(pg_get_expr(d.adbin, d.adrelid), '') collate "default"
     from pg_attribute a left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
     where a.attrelid = 'authsec.email_challenges'::regclass
       and a.attname in ('idempotency_key', 'handovers', 'handed_over_at')
     order by a.attnum $$,
  $$ values ('idempotency_key', 'text', false, ''), ('handovers', 'smallint', true, '0'),
            ('handed_over_at', 'timestamp with time zone', false, '') $$,
  'a code''s key, how many times it was taken to be sent, and when it was handed over: none required');

select is(
  array(select a.attname::text || ':' || p from pg_attribute a,
          unnest(array['select', 'insert', 'update']) p
        where a.attrelid = 'authsec.email_challenges'::regclass
          and a.attname in ('idempotency_key', 'handovers', 'handed_over_at')
          and has_column_privilege('svc_auth_app', a.attrelid, a.attname, p)
        order by 1),
  array['handed_over_at:insert', 'handed_over_at:select', 'handed_over_at:update',
        'handovers:insert', 'handovers:select', 'handovers:update', 'idempotency_key:insert',
        'idempotency_key:select'],
  'svc_auth_app sets a key only when it adds the code, and updates only the two about handing it over');

select is(
  array(select s.app_role::text from svc s
        where s.app_role <> 'svc_auth_app'
          and has_any_column_privilege(s.app_role, 'authsec.email_challenges', 'select')
        order by 1),
  array[]::text[],
  'no other service''s runtime role reads any column of email_challenges');

-- The service without the columns ------------------------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', :'sys', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
        (%L, repeat('b', 62) || '51', %L, 'pin_reset', now() + interval '30 minutes'),
        (%L, repeat('b', 62) || '52', %L, 'pin_reset', now() + interval '30 minutes') $q$,
    :'l1', :'u1', :'l2', :'u1')),
  'ok:2', 'two links of one person');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', :'sys', format(
      $q$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values (%L::uuid, %L::uuid, %L::uuid, repeat('1', 64)::text, now() + interval '10 minutes')$q$,
      :'c1', :'u1', :'l1')),
    pg_temp.as_actor('svc_auth_app', :'sys', format(
      $q$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at)
    values (gen_random_uuid(), %L::uuid, %L::uuid, repeat('2', 64)::text, now() + interval '10 minutes')$q$,
      :'u1', :'l1'))],
  array['ok:1', 'ok:1'], 'the live service''s insert is taken as before, as often as before');

-- Its own statement: the one above cannot see the rows its functions added.
select results_eq(
  format($q$ select coalesce(idempotency_key, 'none'), handovers::int, handed_over_at is null
             from authsec.email_challenges where link_id = %L $q$, :'l1'),
  $$ values ('none', 0, true), ('none', 0, true) $$,
  'and its codes keep no key, a count of 0 and no handover');

select is(
  array[pg_temp.set56(:'c1', 'attempts = attempts + 1'), pg_temp.set56(:'c1', 'ended_at = now()'),
    pg_temp.set56(:'c1', 'voided_at = now()')],
  array['ok:1', 'ok:1', 'ok:1'],
  'its tries, end and voiding are taken as before');

-- The key ------------------------------------------------------------------------------------------
select is(
  array[pg_temp.start56(gen_random_uuid()::text, :'l2', 'short-7'),
    pg_temp.start56(gen_random_uuid()::text, :'l2', 'a key with spaces'),
    pg_temp.start56(gen_random_uuid()::text, :'l2', repeat('k', 129)),
    pg_temp.start56(:'c2', :'l2', 'tap-0001')],
  array['23514', '23514', '23514', 'ok:1'],
  'a key has the shape every authsec key has (8 to 128 of its characters)');

select is(
  pg_temp.start56(gen_random_uuid()::text, :'l2', 'tap-0001'),
  '23505', 'one open code per key and link: the database refuses a second, whatever the service does');

select is(
  pg_temp.start56(:'c3', :'l1', 'tap-0001'),
  'ok:1', 'the same key on another link is another code: a key is never shared across links');

select is(
  array[pg_temp.set56(:'c3', 'ended_at = now()'), pg_temp.start56(:'c4', :'l1', 'tap-0001')],
  array['ok:1', 'ok:1'],
  'once its code has ended, the key may start a new one');

select is(
  pg_temp.set56(:'c2', $$idempotency_key = 'tap-0002'$$),
  '42501', 'svc_auth_app never changes a code''s key');

-- The trigger holds for any role with the right: given it here (rolled back with the test).
set local role svc_auth_owner;
grant update (idempotency_key) on authsec.email_challenges to svc_auth_app;
reset role;

select is(
  array[pg_temp.set56(:'c2', $$idempotency_key = 'tap-0002'$$),
    pg_temp.set56(:'c2', 'idempotency_key = null')],
  array['P0001', 'P0001'],
  'a key is final even with the right to update it (the trigger)');

-- Handing it over ---------------------------------------------------------------------------------
select is(
  array[pg_temp.set56(:'c2', 'handed_over_at = now()'),
    pg_temp.as_actor('svc_auth_app', :'sys', format(
      $q$ insert into authsec.email_challenges
            (id, user_id, link_id, code_hash, expires_at, handovers)
          values (gen_random_uuid(), %L, %L, repeat('3', 64), now() + interval '10 minutes', 1) $q$,
      :'u1', :'l2')),
    pg_temp.set56(:'c2', 'handovers = 6')],
  array['23514', '23514', '23514'],
  'never handed over before it was taken to be, never without a key, and never taken more than 5 times');

select is(
  array[pg_temp.set56(:'c2', 'handovers = handovers + 1'),
    pg_temp.set56(:'c2', 'handovers = handovers - 1'),
    pg_temp.set56(:'c2', 'handed_over_at = now()'),
    pg_temp.set56(:'c2', 'handed_over_at = null'),
    pg_temp.set56(:'c2', $$handed_over_at = now() + interval '1 minute'$$)],
  array['ok:1', 'P0001', 'ok:1', 'P0001', 'P0001'],
  'the count never goes back, and a code once handed over stays so');

select is(
  array[pg_temp.set56(:'c4', 'handovers = 1'), pg_temp.set56(:'c4', 'ended_at = now()'),
    pg_temp.set56(:'c4', 'handed_over_at = now()')],
  array['ok:1', 'ok:1', 'ok:1'],
  'a code that ended while it was being sent is still marked handed over');

select is(
  array[pg_temp.start56(:'c5', :'l1', 'tap-0003'), pg_temp.set56(:'c5', 'handovers = 1'),
    pg_temp.set56(:'c5', 'ended_at = now(), voided_at = now()'),
    pg_temp.set56(:'c5', 'handed_over_at = now()')],
  array['ok:1', 'ok:1', 'ok:1', 'P0001'],
  'a code a freeze voided stays final, these columns included (0014)');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}',
    format('update authsec.email_challenges set handovers = 5 where id = %L', :'c2')),
  'ok:0', 'actor kind user still reaches no code');

select * from finish();
rollback;
