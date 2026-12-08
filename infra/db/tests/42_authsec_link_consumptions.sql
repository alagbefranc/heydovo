-- auth-security-service: `authsec.link_consumptions` (0042; D-170 item 4, the PR 3b review's M3;
-- D-172). One row per `consumeSecureLinks` call, keyed by the caller's idempotency key per user,
-- holding the first answer (`consumed`), so a retry replays it instead of using up a link minted
-- since (a revised price). Shape, checks, RLS (system only, docs/RLS_POLICIES.md) and rights: read
-- and add only, never changed or deleted. Every row is added here and rolled back with it.
\ir helpers.psql
select plan(22);

\set u1 00000000-0000-4000-8000-0000000042a1
\set u2 00000000-0000-4000-8000-0000000042a2
\set bk 00000000-0000-7000-8000-0000000042b1
\set sys '{"actor_kind": "system"}'

-- One consumption as the service would write it, always undone: its outcome only.
create function pg_temp.consume(p_ctx jsonb, p_user text, p_key text, p_purpose text,
  p_ref_type text, p_ref_id text, p_consumed int) returns text language sql as $$
  select pg_temp.try_as('svc_auth_app', p_ctx, format(
    $q$ insert into authsec.link_consumptions (user_id, idempotency_key, purpose, ref_type, ref_id,
        consumed) values (%L::uuid, %L, %L, %L, %L::uuid, %L::int) $q$,
    p_user, p_key, p_purpose, p_ref_type, p_ref_id, p_consumed))
$$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select jsonb_build_object('owner', pg_get_userbyid(c.relowner), 'rls', c.relrowsecurity,
     'forced', c.relforcerowsecurity)
   from pg_class c where c.oid = to_regclass('authsec.link_consumptions')),
  '{"owner": "svc_auth_owner", "rls": true, "forced": true}'::jsonb,
  'link_consumptions exists in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = to_regclass('authsec.link_consumptions') and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('user_id', 'uuid', true), ('idempotency_key', 'text', true), ('purpose', 'text', true),
            ('ref_type', 'text', true), ('ref_id', 'uuid', true), ('consumed', 'integer', true),
            ('created_at', 'timestamp with time zone', true) $$,
  'link_consumptions: the user, the caller''s key, the purpose and booking, the first answer, when');

select is(
  (select array_agg(a.attname::text order by k.ord)
   from pg_constraint c
   cross join lateral unnest(c.conkey) with ordinality k(attnum, ord)
   join pg_attribute a on a.attrelid = c.conrelid and a.attnum = k.attnum
   where c.conrelid = to_regclass('authsec.link_consumptions') and c.contype = 'p'),
  array['user_id', 'idempotency_key'],
  'one answer per user and key (the key is scoped to its user, as every authsec key is to its owner)');

-- Policies and rights ----------------------------------------------------------------------------
select is(
  (select array_agg(p.cmd::text order by p.cmd)
   from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'link_consumptions'
     and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and case p.cmd
           when 'SELECT' then p.qual like '%actor_kind()%''system''%' and p.with_check is null
           when 'INSERT' then p.qual is null and p.with_check like '%actor_kind()%''system''%'
         end),
  array['INSERT', 'SELECT'],
  'two policies: svc_auth_app reads and adds as system');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'link_consumptions'),
  2, 'no other policy on link_consumptions');

select is(
  array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                   'references', 'trigger']) p
        where has_table_privilege('svc_auth_app', 'authsec.link_consumptions', p) order by 1),
  array['insert', 'select'],
  'svc_auth_app only reads and adds: a recorded answer is never changed or deleted');

select is(
  array(select s.app_role::text from svc s
        where s.app_role <> 'svc_auth_app'
          and (has_table_privilege(s.app_role, 'authsec.link_consumptions', 'select')
            or has_table_privilege(s.app_role, 'authsec.link_consumptions', 'insert')
            or has_table_privilege(s.app_role, 'authsec.link_consumptions', 'update')
            or has_table_privilege(s.app_role, 'authsec.link_consumptions', 'delete'))
        order by 1),
  array[]::text[],
  'no other service''s runtime role has any right on link_consumptions');

select is(
  (select array(select a::text from unnest(c.relacl) a order by 1)
   from pg_class c where c.oid = to_regclass('authsec.link_consumptions')),
  array['svc_auth_app=ar/svc_auth_owner', 'svc_auth_owner=arwdDxtm/svc_auth_owner'],
  'the ACL is exactly the owner and svc_auth_app''s read and add: no other grantee, no other right');

-- Rows -------------------------------------------------------------------------------------------
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:1', 'final_price', 'booking', :'bk', 1),
  'ok:1', 'a consumption as system: the user, key, final_price, the booking, how many');
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:0', 'final_price', 'booking', :'bk', 0),
  'ok:1', 'an answer of 0 (none was open) is recorded too');
select is(pg_temp.consume('{}', :'u1', 'consume:bk:1', 'final_price', 'booking', :'bk', 1),
  '42501', 'without the system context nothing is added');
select is(pg_temp.consume(:'sys', :'u1', 'short', 'final_price', 'booking', :'bk', 1),
  '23514', 'a key of the wrong shape is refused');
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:1', 'pin_approve', 'booking', :'bk', 1),
  '23514', 'only final_price (the contract''s one purpose)');
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:1', 'final_price', 'order', :'bk', 1),
  '23514', 'a final_price consumption never names an order');
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:1', 'final_price', 'booking', null, 1),
  '23502', 'it names its booking');
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:1', 'final_price', 'booking', :'bk', -1),
  '23514', 'a count is never negative');

-- Kept rows: the same key twice for one user, and the same key for another user.
select is(pg_temp.as_actor('svc_auth_app', :'sys', format(
  $q$ insert into authsec.link_consumptions (user_id, idempotency_key, purpose, ref_type, ref_id,
      consumed) values (%L, 'consume:bk:1', 'final_price', 'booking', %L, 2) $q$, :'u1', :'bk')),
  'ok:1', 'the first answer is kept');
select is(pg_temp.consume(:'sys', :'u1', 'consume:bk:1', 'final_price', 'booking', :'bk', 0),
  '23505', 'a second answer under the same user and key is refused (the retry replays the first)');
select is(pg_temp.consume(:'sys', :'u2', 'consume:bk:1', 'final_price', 'booking', :'bk', 0),
  'ok:1', 'another user''s same key is its own');
select is(pg_temp.as_actor('svc_auth_app', :'sys', format(
  $q$ select consumed from authsec.link_consumptions
      where user_id = %L and idempotency_key = 'consume:bk:1' and consumed = 2 $q$, :'u1')),
  'ok:1', 'svc_auth_app reads the first answer as system');
select is(pg_temp.try_as('svc_auth_app', :'sys', format(
  $q$ update authsec.link_consumptions set consumed = 0 where user_id = %L $q$, :'u1')),
  '42501', 'a recorded answer is never changed');
select is(pg_temp.try_as('svc_auth_app', :'sys', format(
  $q$ delete from authsec.link_consumptions where user_id = %L $q$, :'u1')),
  '42501', 'nor deleted by the service');

select * from finish();
rollback;
