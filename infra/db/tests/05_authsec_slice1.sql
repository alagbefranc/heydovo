-- auth-security slice 1 (0006, D-082 item 4): secure_links, blocks, staff_roles and
-- vendor_staff_index. Shape, RLS (authsec.* is system only, docs/RLS_POLICIES.md), who can reach
-- the tables, and the constraints the service relies on. Every row is added by this test (ids
-- below) and rolled back with it, so it can run on a database in use. As changed by 0007 (D-084):
-- svc_auth_app only reads staff_roles; the staff-records workflow writes it as svc_auth_owner
-- (tested in 07_authsec_slice1b.sql), so the probe staff record is written that way here.
\ir helpers.psql
select plan(36);

\set probe_link 00000000-0000-7000-8000-00000000a001
\set probe_user 00000000-0000-7000-8000-00000000a002
\set probe_block 00000000-0000-7000-8000-00000000a003
\set probe_staff 00000000-0000-4000-8000-00000000a004
\set probe_vendor 00000000-0000-7000-8000-00000000a005
\set probe_vendor_staff 00000000-0000-7000-8000-00000000a006

create temp table slice1 (name text primary key);
insert into slice1 values ('secure_links'), ('blocks'), ('staff_roles'), ('vendor_staff_index');

-- Shape -----------------------------------------------------------------------------------------
select is(
  (select count(*)::int from slice1
   join pg_class c on c.oid = to_regclass(format('authsec.%I', slice1.name))
   where pg_get_userbyid(c.relowner) = 'svc_auth_owner' and c.relrowsecurity and c.relforcerowsecurity),
  4, 'the four tables exist in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default" from pg_attribute
     where attrelid = 'authsec.secure_links'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id'), ('token_hash'), ('user_id'), ('purpose'), ('ref_type'), ('ref_id'),
            ('amount_cents'), ('summary_hash'), ('otp_required'), ('otp_verified_at'),
            ('created_at'), ('expires_at'), ('used_at'),
            -- Added by 0009 (slice 3): the issuer, its idempotency key, and when it was voided.
            ('issued_by'), ('idempotency_key'), ('voided_at'),
            -- Added by 0036 (D-156 item 10): the wrong PINs typed on a `vault` link.
            ('wrong_pins') $$,
  'secure_links holds the token''s hash only: no column for the raw token');

-- A one-column unique index on token_hash. indkey is an int2vector, whose subscripts start at 0,
-- so it is read by position, never compared with an array (array equality also compares bounds).
-- No such index is false, never NULL.
select ok(
  (select coalesce(bool_or(i.indisunique), false)
   from pg_index i
   join pg_attribute a on a.attrelid = i.indrelid and a.attnum = i.indkey[0]
   where i.indrelid = 'authsec.secure_links'::regclass
     and i.indnatts = 1
     and a.attname = 'token_hash'),
  'token_hash is unique (the lookup resolveLink makes)');

select ok(
  (select count(*) = 1 from pg_indexes
   where schemaname = 'authsec' and tablename = 'blocks' and indexname = 'blocks_subject'
     and indexdef like '%(subject_type, subject_id, set_at DESC)%'),
  'blocks are indexed by subject, newest first (listBlocks)');

select ok(
  (select count(*) = 1 from pg_indexes
   where schemaname = 'authsec' and tablename = 'staff_roles' and indexname = 'staff_roles_email'
     and indexdef like 'CREATE UNIQUE INDEX%(lower(email))%'),
  'staff emails are unique without case');

-- Policies and privileges -------------------------------------------------------------------------
-- svc_auth_app's side, pinned exactly as it is after 0007: one policy per table, 4 in all, each
-- for svc_auth_app alone and gated on actor kind system: for every command on secure_links,
-- blocks and vendor_staff_index, and select only on staff_roles (0007 narrowed it: the service
-- never writes staff records).
select results_eq(
  $$ select p.tablename::text collate "default", p.cmd::text collate "default",
            coalesce(p.qual like '%actor_kind()%''system''%', false),
            coalesce(p.with_check like '%actor_kind()%''system''%', p.cmd = 'SELECT')
     from pg_policies p join slice1 on p.tablename = slice1.name
     where p.schemaname = 'authsec' and 'svc_auth_app' = any(p.roles)
       and p.roles = array['svc_auth_app']::name[] and p.permissive = 'PERMISSIVE'
     order by 1 $$,
  $$ values ('blocks', 'ALL', true, true), ('secure_links', 'ALL', true, true),
            ('staff_roles', 'SELECT', true, true), ('vendor_staff_index', 'ALL', true, true) $$,
  'svc_auth_app: exactly one policy per table (4), as system; read only on staff_roles');

select is(
  (select count(*)::int from pg_policies p join slice1 on p.tablename = slice1.name
   where p.schemaname = 'authsec' and 'svc_auth_app' = any(p.roles)),
  4, 'svc_auth_app has exactly 4 policies on the slice-1 tables (after 0007), none shared with another role');

-- 0007 adds svc_auth_owner policies on staff_roles and vendor_staff_index for the staff-records
-- workflow (D-084); they are tested in 07_authsec_slice1b.sql. No other role has a policy here.
select is(
  (select count(*)::int from pg_policies p join slice1 on p.tablename = slice1.name
   where p.schemaname = 'authsec'
     and p.roles <> array['svc_auth_app']::name[]
     and p.roles <> array['svc_auth_owner']::name[]),
  0, 'no policy on these tables for any role but svc_auth_app and svc_auth_owner');

select is(
  (select count(*)::int from slice1
   where name <> 'staff_roles'
     and (select bool_and(has_table_privilege('svc_auth_app', format('authsec.%I', name), p))
          from unnest(array['select', 'insert', 'update', 'delete']) p)
     and not (select bool_or(has_table_privilege('svc_auth_app', format('authsec.%I', name), p))
              from unnest(array['truncate', 'references', 'trigger']) p)),
  3, 'svc_auth_app: select, insert, update and delete on links, blocks and the vendor index; never truncate, references or trigger');

select is(
  array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                   'references', 'trigger']) p
        where has_table_privilege('svc_auth_app', 'authsec.staff_roles', p)),
  array['select'], 'svc_auth_app on staff_roles: select only (0007)');

select is(
  (select count(*)::int from slice1
   cross join (select app_role as role from svc where app_role <> 'svc_auth_app'
               union all select owner_role from svc where owner_role <> 'svc_auth_owner'
               union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                                ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, format('authsec.%I', slice1.name), p)),
  0, 'no other service role, Supabase API role or the monitor has any right on these tables');

select is(
  pg_temp.as_actor('svc_user_app', '{"actor_kind": "system"}', 'select 1 from authsec.secure_links'),
  '42501', 'another service''s runtime role cannot read secure_links, even as system');

-- As system: the service's own path -----------------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, ref_type, ref_id,
          amount_cents, summary_hash, expires_at)
        values (%L, repeat('a', 64), %L, 'pin_approve', 'order', %L, 4250, repeat('b', 64),
          now() + interval '10 minutes') $q$,
    :'probe_link', :'probe_user', :'probe_link')),
  'ok:1', 'system inserts a secure link');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.blocks (id, subject_type, subject_id, kind, until)
        values (%L, 'user', %L, 'sim_change', now() + interval '72 hours') $q$,
    :'probe_block', :'probe_user')),
  'ok:1', 'system inserts a block');

select is(
  pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.staff_roles (auth_user_id, role, email)
        values (%L, 'support', 'probe.staff@heydovo.test') $q$, :'probe_staff')),
  'ok:1', 'the staff-records workflow''s role inserts a staff record as system');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
    $q$ insert into authsec.staff_roles (auth_user_id, role, email)
        values (gen_random_uuid(), 'support', 'probe.app@heydovo.test') $q$),
  '42501', 'the service''s runtime role cannot write a staff record, even as system');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role, location_ids)
        values (%L, %L, %L, 'manager', array[%L]::uuid[]) $q$,
    :'probe_staff', :'probe_vendor', :'probe_vendor_staff', :'probe_vendor')),
  'ok:1', 'system inserts a vendor membership');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'select 1 from authsec.secure_links where id = %L', :'probe_link')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'select 1 from authsec.blocks where id = %L', :'probe_block')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'select 1 from authsec.staff_roles where auth_user_id = %L', :'probe_staff')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      'select 1 from authsec.vendor_staff_index where auth_user_id = %L and vendor_id = %L',
      :'probe_staff', :'probe_vendor'))],
  array['ok:1', 'ok:1', 'ok:1', 'ok:1'], 'system reads each probe row');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
    $q$ select 1 from authsec.secure_links where token_hash = repeat('a', 64) $q$),
  'ok:1', 'system finds the link by its token hash');

-- Anyone else: nothing ------------------------------------------------------------------------
select is(
  (select count(*)::int from slice1
   where pg_temp.as_actor('svc_auth_app', '{}', format('select 1 from authsec.%I', name)) = 'ok:0'),
  4, 'no context: zero rows from each table, though rows exist');

select is(
  (select count(*)::int from slice1
   cross join (values ('user'), ('vendor'), ('staff'), ('agent')) k(kind)
   where pg_temp.as_actor('svc_auth_app', jsonb_build_object('actor_kind', k.kind,
           'user_id', :'probe_user', 'vendor_id', :'probe_vendor', 'staff_role', 'owner'),
         format('select 1 from authsec.%I', name)) = 'ok:0'),
  16, 'a user, vendor, staff or agent actor reads nothing (system only)');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
        values (gen_random_uuid(), repeat('c', 64), %L, 'track', now() + interval '1 day') $q$,
    :'probe_user')),
  '42501', 'a user actor cannot create a link');

select is(
  pg_temp.as_actor('svc_auth_app', '{}', format(
    $q$ insert into authsec.staff_roles (auth_user_id, role, email)
        values (gen_random_uuid(), 'owner', 'x@heydovo.test') $q$)),
  '42501', 'no context: no staff record can be written');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "staff", "staff_role": "owner"}',
    $q$ update authsec.blocks set lifted_at = now() $q$),
  'ok:0', 'a staff actor cannot lift a block in the table directly');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "vendor"}',
    $q$ delete from authsec.vendor_staff_index $q$),
  'ok:0', 'a vendor actor cannot remove memberships');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}',
    $q$ select 1 from authsec.secure_links where token_hash = repeat('a', 64) $q$),
  'ok:1', 'the probe rows are untouched by the refused writes');

-- Constraints -------------------------------------------------------------------------------------
select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
        values (gen_random_uuid(), 'raw-token-not-a-hash', %L, 'track', now() + interval '1 day') $q$,
    :'probe_user')),
  '23514', 'token_hash must be a SHA-256 in hex: a raw token cannot be stored there');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
        values (gen_random_uuid(), repeat('a', 64), %L, 'track', now() + interval '1 day') $q$,
    :'probe_user')),
  '23505', 'a token hash is used once');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
        values (gen_random_uuid(), repeat('d', 64), %L, 'pin_approve', now() + interval '1 day') $q$,
    :'probe_user')),
  '23514', 'a pin_approve link is bound to a ref, an amount and a summary hash');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
        values (gen_random_uuid(), repeat('e', 64), %L, 'admin', now() + interval '1 day') $q$,
    :'probe_user')),
  '23514', 'a link has one of the contract''s purposes');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
    $q$ insert into authsec.blocks (id, subject_type, subject_id, kind)
        values (gen_random_uuid(), 'user', '+14165550142', 'frozen') $q$),
  '23514', 'a user block names a user id, not a phone');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.blocks (id, subject_type, subject_id, kind)
        values (gen_random_uuid(), 'user', %L, 'step_up') $q$, :'probe_user')),
  '23514', 'a step-up hour is on a staff phone, never a user');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
    $q$ insert into authsec.blocks (id, subject_type, subject_id, kind)
        values (gen_random_uuid(), 'staff_phone', '+14165550142', 'unknown_kind') $q$),
  '23514', 'a block has one of the contract''s kinds');

select is(
  pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
    $q$ insert into authsec.staff_roles (auth_user_id, role, email)
        values (gen_random_uuid(), 'admin', 'x@heydovo.test') $q$),
  '23514', 'a staff role is owner, support, finance or ops');

select is(
  pg_temp.try_as('svc_auth_owner', '{"actor_kind": "system"}',
    $q$ insert into authsec.staff_roles (auth_user_id, role, email)
        values (gen_random_uuid(), 'ops', 'PROBE.Staff@HeyDovo.test') $q$),
  '23505', 'a second staff record with the same email in another case is refused');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role)
        values (%L, %L, gen_random_uuid(), 'owner') $q$, :'probe_staff', :'probe_vendor')),
  '23505', 'one membership per sign-in and vendor');

select * from finish();
rollback;
