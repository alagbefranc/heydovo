-- user-service, step 7 (0019, and the erasure number of 0053): the users schema's tables. Shape,
-- RLS (docs/RLS_POLICIES.md, "users"),
-- who can reach the tables, the constraints the service relies on, and every statement of
-- services/user-service/src/db.ts run verbatim as svc_user_app with the context withActor sets
-- (test/db.test.ts keeps each text equal to the one in src/db.ts). Parameters are put in as
-- untyped literals, as node-postgres sends them (text, type unknown). Every row is added by this
-- test (ids below) and rolled back with it, and every assertion is filtered to those rows, so it
-- can run on a database in use (--existing); the email purge's two deletes count the real rows instead.
\ir helpers.psql
select plan(133);

\set user_a 00000000-0000-7000-8000-00000000c001
\set user_b 00000000-0000-7000-8000-00000000c002
\set user_c 00000000-0000-7000-8000-00000000c003
\set addr_1 00000000-0000-7000-8000-00000000c011
\set addr_2 00000000-0000-7000-8000-00000000c012
\set consent_1 00000000-0000-7000-8000-00000000c021
\set email_1 00000000-0000-7000-8000-00000000c031
\set email_2 00000000-0000-7000-8000-00000000c032
\set email_3 00000000-0000-7000-8000-00000000c033
\set email_4 00000000-0000-7000-8000-00000000c034
\set request_1 00000000-0000-7000-8000-00000000c041
\set request_2 00000000-0000-7000-8000-00000000c042
\set request_3 00000000-0000-7000-8000-00000000c043
\set request_4 00000000-0000-7000-8000-00000000c044
\set hold_1 00000000-0000-7000-8000-00000000c051

create temp table users_tables (name text primary key);
insert into users_tables values ('users'), ('addresses'), ('consents'), ('whatsapp_identities'),
  ('privacy_requests'), ('erasure_answers'), ('legal_holds'), ('security_emails'), ('waitlist'),
  ('idempotency');

-- Runs `p_sql` as svc_user_app with the context `p_ctx` (actor_kind, user_id, staff_role), its $n
-- replaced by the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON
-- array for a select or a statement with RETURNING, otherwise the number of rows changed, or the
-- error's SQLSTATE as a JSON string. Role and context are cleared afterwards either way.
create function pg_temp.u(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
language plpgsql as $$
declare
  s text := p_sql;
  i int;
  n bigint;
  out jsonb;
  k text;
begin
  for i in reverse coalesce(array_length(p_args, 1), 0)..1 loop
    s := regexp_replace(s, '\$' || i || '(?![0-9])', coalesce(quote_literal(p_args[i]), 'NULL'), 'g');
  end loop;
  begin
    execute 'set local role svc_user_app';
    foreach k in array array['actor_kind', 'user_id', 'staff_role'] loop
      perform set_config('app.' || k, coalesce(p_ctx ->> k, ''), true);
    end loop;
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
  foreach k in array array['actor_kind', 'user_id', 'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

\set sys '{"actor_kind": "system"}'
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_a') as as_a \gset
select format('{"actor_kind": "user", "user_id": "%s"}', :'user_b') as as_b \gset
\set support '{"actor_kind": "staff", "staff_role": "support"}'
\set finance '{"actor_kind": "staff", "staff_role": "finance"}'
\set nobody '{}'

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from users_tables t
   join pg_class c on c.oid = to_regclass(format('users.%I', t.name))
   where pg_get_userbyid(c.relowner) = 'svc_user_owner' and c.relrowsecurity and c.relforcerowsecurity),
  10, 'the ten tables exist in users, owned by svc_user_owner, RLS enabled and forced');

select ok(
  (select count(*) = 1 from pg_indexes where schemaname = 'users' and tablename = 'addresses'
     and indexname = 'addresses_one_default' and indexdef like 'CREATE UNIQUE INDEX%WHERE is_default'),
  'one default address per user');

select results_eq(
  $$ select attname::text collate "default" from pg_attribute
     where attrelid = 'users.security_emails'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id'), ('user_id'), ('email'), ('role'), ('created_at'), ('removed_at') $$,
  'security_emails holds the address, its role and when it was dropped: nothing else');

-- Policies and privileges -------------------------------------------------------------------------
-- One policy per command, each for svc_user_app alone. Customer tables: own user, system, and
-- support/owner staff reading (docs/RLS_POLICIES.md); the rest system only.
select results_eq(
  $$ select p.tablename::text collate "default", p.cmd::text collate "default"
     from pg_policies p join users_tables t on p.tablename = t.name
     where p.schemaname = 'users' and p.roles = array['svc_user_app']::name[]
       and p.permissive = 'PERMISSIVE'
     order by 1, 2 $$,
  $$ values ('addresses', 'DELETE'), ('addresses', 'INSERT'), ('addresses', 'SELECT'),
            ('addresses', 'UPDATE'), ('consents', 'INSERT'), ('consents', 'SELECT'),
            ('erasure_answers', 'INSERT'), ('erasure_answers', 'SELECT'),
            ('idempotency', 'DELETE'), ('idempotency', 'INSERT'), ('idempotency', 'SELECT'),
            ('legal_holds', 'INSERT'), ('legal_holds', 'SELECT'), ('legal_holds', 'UPDATE'),
            ('privacy_requests', 'INSERT'), ('privacy_requests', 'SELECT'),
            ('privacy_requests', 'UPDATE'), ('security_emails', 'DELETE'),
            ('security_emails', 'INSERT'), ('security_emails', 'SELECT'),
            ('security_emails', 'UPDATE'), ('users', 'DELETE'), ('users', 'INSERT'),
            ('users', 'SELECT'), ('users', 'UPDATE'), ('waitlist', 'DELETE'),
            ('waitlist', 'INSERT'), ('waitlist', 'SELECT'), ('whatsapp_identities', 'DELETE'),
            ('whatsapp_identities', 'INSERT'), ('whatsapp_identities', 'SELECT') $$,
  'svc_user_app: exactly these policies, one per command');

select results_eq(
  $$ select t.name collate "default", count(p.policyname)::int
     from users_tables t left join pg_policies p
       on p.schemaname = 'users' and p.tablename = t.name
     group by t.name order by 1 $$,
  $$ values ('addresses', 4), ('consents', 2), ('erasure_answers', 2), ('idempotency', 3),
            ('legal_holds', 3), ('privacy_requests', 3), ('security_emails', 4), ('users', 4),
            ('waitlist', 3), ('whatsapp_identities', 3) $$,
  'total policies per table, for any role: 31, none another role''s');

select is(
  (select count(*)::int from pg_policies p join users_tables t on p.tablename = t.name
   where p.schemaname = 'users'
     and p.tablename in ('whatsapp_identities', 'erasure_answers', 'legal_holds', 'security_emails')
     and (coalesce(p.qual, '') || coalesce(p.with_check, '')) ~ '''(user|staff)''|staff_role'),
  0, 'the system-only tables name no user or staff actor');

select is(
  (select count(*)::int from pg_policies p join users_tables t on p.tablename = t.name
   where p.schemaname = 'users' and p.cmd in ('INSERT', 'UPDATE')
     and coalesce(p.with_check, '') !~ 'actor_kind'),
  0, 'every insert and update policy has a WITH CHECK on the actor');

select results_eq(
  $$ select t.name collate "default",
            array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate',
                                             'references', 'trigger']) p
                  where has_table_privilege('svc_user_app', format('users.%I', t.name), p))
     from users_tables t order by 1 $$,
  $$ values ('addresses', array['select', 'insert', 'update', 'delete']),
            ('consents', array['select', 'insert']),
            ('erasure_answers', array['select', 'insert']),
            ('idempotency', array['select', 'insert', 'delete']),
            ('legal_holds', array['select', 'insert', 'update']),
            ('privacy_requests', array['select', 'insert', 'update']),
            ('security_emails', array['select', 'insert', 'update', 'delete']),
            ('users', array['select', 'insert', 'update', 'delete']),
            ('waitlist', array['select', 'insert', 'delete']),
            ('whatsapp_identities', array['select', 'insert', 'delete']) $$,
  'svc_user_app''s rights: consents append-only, kept records never deleted, never truncate');

select is(
  (select count(*)::int from users_tables
   cross join (select app_role as role from svc where app_role <> 'svc_user_app'
               union all select owner_role from svc where owner_role <> 'svc_user_owner'
               union all values ('anon'), ('authenticated'), ('service_role'), ('authenticator'),
                                ('svc_monitor_app')) r
   cross join unnest(array['select', 'insert', 'update', 'delete']) p
   where has_table_privilege(r.role, format('users.%I', users_tables.name), p)),
  0, 'no other service role, Supabase API role or the monitor has any right on these tables');

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', 'select 1 from users.users'),
  '42501', 'auth-security''s runtime role cannot read users, even as system');

select is(
  pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select 1 from users.security_emails'),
  '42501', 'notification-service''s runtime role cannot read security_emails (it asks over RPC)');

-- The context --------------------------------------------------------------------------------------
select is(pg_temp.u($sql$select set_config('app.actor_kind', $1, true), set_config('app.user_id', $2, true)$sql$, :'nobody', array['user', :'user_a']),
  jsonb_build_array(jsonb_build_object('set_config', 'user', 'set_config', :'user_a')),
  'SET_ACTOR_SQL sets the actor transaction-locally');

-- users ------------------------------------------------------------------------------------------
select is(pg_temp.u($sql$insert into users.users (id, phone_e164, pending_bsuid, language,
  onboarding_step, onboarding_data, created_at, onboarding_updated_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)$sql$, :'sys',
  array[:'user_a', '+12045550191', null, 'en', 'NEW', '{}', now()::text]),
  '1'::jsonb, 'USER_INSERT_SQL: system creates a pending user by phone');
select is(pg_temp.u($sql$insert into users.users (id, phone_e164, pending_bsuid, language,
  onboarding_step, onboarding_data, created_at, onboarding_updated_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)$sql$, :'as_b',
  array[:'user_b', null, 'CA.probe-b', 'fr', 'NEW', '{}', now()::text]),
  '1'::jsonb, 'USER_INSERT_SQL: a user row by BSUID (own id)');
select is(pg_temp.u($sql$insert into users.users (id, phone_e164, pending_bsuid, language,
  onboarding_step, onboarding_data, created_at, onboarding_updated_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)$sql$, :'as_a',
  array[:'user_c', '+12045550193', null, 'en', 'NEW', '{}', now()::text]),
  '"42501"'::jsonb, 'USER_INSERT_SQL: a user cannot create another user (WITH CHECK)');
select is(pg_temp.u($sql$insert into users.users (id, phone_e164, pending_bsuid, language,
  onboarding_step, onboarding_data, created_at, onboarding_updated_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)$sql$, :'sys',
  array[:'user_c', '+12045550191', null, 'en', 'NEW', '{}', now()::text]),
  '"23505"'::jsonb, 'USER_INSERT_SQL: one user per phone number');
select is(pg_temp.u($sql$insert into users.users (id, phone_e164, pending_bsuid, language,
  onboarding_step, onboarding_data, created_at, onboarding_updated_at)
  values ($1, $2, $3, $4, $5, $6::jsonb, $7, $7)$sql$, :'sys',
  array[:'user_c', '2045550193', null, 'en', 'NEW', '{}', now()::text]),
  '"23514"'::jsonb, 'USER_INSERT_SQL: a number not in E.164 is refused');

select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where id = $1$sql$, :'as_a', array[:'user_a']) -> 0 ->> 'id',
  :'user_a', 'USER_SQL: a user reads their own row');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where id = $1$sql$, :'as_a', array[:'user_b']),
  '[]'::jsonb, 'USER_SQL: never another user''s');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where id = $1$sql$, :'nobody', array[:'user_a']),
  '[]'::jsonb, 'USER_SQL: no context reads nothing');
select is(jsonb_array_length(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where id = $1$sql$, :'support', array[:'user_a'])),
  1, 'USER_SQL: support staff read it');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where id = $1$sql$, :'finance', array[:'user_a']),
  '[]'::jsonb, 'USER_SQL: finance staff do not');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where id = $1 for update$sql$, :'as_a', array[:'user_a']) -> 0 ->> 'id',
  :'user_a', 'USER_LOCK_SQL: own row, locked');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users where phone_e164 = $1$sql$, :'sys', array['+12045550191']) -> 0 ->> 'id',
  :'user_a', 'USER_BY_PHONE_SQL: system finds a user by number');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users u
  where u.id = (select w.user_id from users.whatsapp_identities w where w.bsuid = $1)
     or ($2::boolean and u.pending_bsuid = $1)$sql$, :'sys', array['CA.probe-b', 'true']) -> 0 ->> 'id',
  :'user_b', 'USER_BY_BSUID_SQL: a pending BSUID when asked for');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users u
  where u.id = (select w.user_id from users.whatsapp_identities w where w.bsuid = $1)
     or ($2::boolean and u.pending_bsuid = $1)$sql$, :'sys', array['CA.probe-b', 'false']),
  '[]'::jsonb, 'USER_BY_BSUID_SQL: never a pending one otherwise');

select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'sys',
  array[:'user_b', '+12045550192', null, 'Bea', 'fr', 'active', 'VERIFIED', '{"firstName": "Bea"}',
        now()::text, null, 'pickup', now()::text, now()::text, now()::text, '1', null, null, now()::text]),
  '1'::jsonb, 'USER_SAVE_SQL: system saves a verified user');
select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'as_a',
  array[:'user_b', '+12045550192', null, 'Eve', 'fr', 'active', 'VERIFIED', '{}',
        now()::text, null, null, now()::text, now()::text, now()::text, '0', null, null, null]),
  '0'::jsonb, 'USER_SAVE_SQL: a user changes no other user''s row');
select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'sys',
  array[:'user_a', '+12045550191', null, null, 'en', 'active', 'VERIFIED', '{}',
        now()::text, null, null, now()::text, null, now()::text, '0', null, null, now()::text]),
  '"23514"'::jsonb, 'USER_SAVE_SQL: never verified without a PIN (D-079)');
select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'sys',
  array[:'user_a', '+12045550191', null, null, 'en', 'active', 'VERIFIED', '{}',
        now()::text, null, null, now()::text, now()::text, now()::text, '0', null, null, null]),
  '"23514"'::jsonb, 'USER_SAVE_SQL: never verified without an email saved (D-105)');
select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'sys',
  array[:'user_a', '+12045550191', 'CA.probe-a', null, 'en', 'pending', 'NEW', '{}',
        now()::text, null, null, null, null, null, '0', null, null, null]),
  '"23514"'::jsonb, 'USER_SAVE_SQL: a phone and a pending BSUID never together');
select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'sys',
  array[:'user_a', '+12045550191', null, null, 'en', 'pending', 'NEW', '{}',
        now()::text, null, null, null, null, null, '-1', null, null, null]),
  '"23514"'::jsonb, 'USER_SAVE_SQL: the freeze count is never below 0');
select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'as_a',
  array[:'user_a', '+12045550191', null, 'Ada', 'en', 'pending', 'NAME', '{"firstName": "Ada"}',
        now()::text, null, null, null, null, null, '0', null, null, null]),
  '1'::jsonb, 'USER_SAVE_SQL: a user saves their own row');

-- whatsapp_identities -------------------------------------------------------------------------------
select is(pg_temp.u($sql$insert into users.whatsapp_identities (bsuid, user_id, pin_linked)
  values ($1, $2, $3) on conflict (bsuid) do nothing$sql$, :'sys', array['CA.probe-b', :'user_b', 'false']),
  '1'::jsonb, 'BSUID_LINK_SQL: system links a BSUID');
select is(pg_temp.u($sql$insert into users.whatsapp_identities (bsuid, user_id, pin_linked)
  values ($1, $2, $3) on conflict (bsuid) do nothing$sql$, :'sys', array['CA.probe-b', :'user_a', 'false']),
  '0'::jsonb, 'BSUID_LINK_SQL: a linked BSUID is never moved to another user');
select is(pg_temp.u($sql$insert into users.whatsapp_identities (bsuid, user_id, pin_linked)
  values ($1, $2, $3) on conflict (bsuid) do nothing$sql$, :'as_b', array['CA.probe-b2', :'user_b', 'false']),
  '"42501"'::jsonb, 'BSUID_LINK_SQL: a user cannot link one');
select is(pg_temp.u($sql$insert into users.whatsapp_identities (bsuid, user_id, pin_linked)
  values ($1, $2, $3) on conflict (bsuid) do nothing$sql$, :'sys', array['CA.probe-b3', :'user_b', 'true']),
  '1'::jsonb, 'BSUID_LINK_SQL: a BSUID linked with the account''s PIN (D-106)');
select is(pg_temp.u($sql$delete from users.whatsapp_identities
  where user_id = $1 and pin_linked$sql$, :'as_b', array[:'user_b']),
  '0'::jsonb, 'BSUID_UNLINK_PIN_SQL: system only');
select is(pg_temp.u($sql$delete from users.whatsapp_identities
  where user_id = $1 and pin_linked$sql$, :'sys', array[:'user_b']),
  '1'::jsonb, 'BSUID_UNLINK_PIN_SQL: "That wasn''t me" removes the PIN-linked one only');
select is(pg_temp.u($sql$select bsuid from users.whatsapp_identities where user_id = $1 order by bsuid$sql$, :'sys', array[:'user_b']),
  '[{"bsuid": "CA.probe-b"}]'::jsonb, 'BSUIDS_SQL: system lists a user''s BSUIDs');
select is(pg_temp.u($sql$select bsuid from users.whatsapp_identities where user_id = $1 order by bsuid$sql$, :'as_b', array[:'user_b']),
  '[]'::jsonb, 'BSUIDS_SQL: system only');
select is(pg_temp.u($sql$select id, phone_e164, pending_bsuid, first_name, language, status, onboarding_step,
  onboarding_data, onboarding_updated_at, reminder_sent_at, fulfilment_default, phone_verified_at,
  pin_set_at, verified_at, frozen_count, closed_at, close_mode, created_at, email_saved_at from users.users u
  where u.id = (select w.user_id from users.whatsapp_identities w where w.bsuid = $1)
     or ($2::boolean and u.pending_bsuid = $1)$sql$, :'sys', array['CA.probe-b', 'false']) -> 0 ->> 'id',
  :'user_b', 'USER_BY_BSUID_SQL: a linked BSUID');

-- addresses ----------------------------------------------------------------------------------------
select is(pg_temp.u($sql$insert into users.addresses (id, user_id, label, line1, line2,
  city, province, postal_code, geom, provider_place_id, delivery_notes, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8,
    extensions.st_setsrid(extensions.st_makepoint($9, $10), 4326)::extensions.geography,
    $11, $12, $13, $14)$sql$, :'as_a',
  array[:'addr_1', :'user_a', 'home', '100 Main St', null, 'Winnipeg', 'MB', 'R3C 1A1',
        '-97.1384', '49.8951', 'dXJuOm1ieGFkcjp0ZXN0', null, 'false', now()::text]),
  '1'::jsonb, 'ADDRESS_INSERT_SQL: a user adds their own address');
select is(pg_temp.u($sql$insert into users.addresses (id, user_id, label, line1, line2,
  city, province, postal_code, geom, provider_place_id, delivery_notes, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8,
    extensions.st_setsrid(extensions.st_makepoint($9, $10), 4326)::extensions.geography,
    $11, $12, $13, $14)$sql$, :'as_a',
  array[:'addr_2', :'user_b', null, '1 Elm St', null, 'Winnipeg', 'MB', 'R3C 1A1',
        '-97.1', '49.9', null, null, 'false', now()::text]),
  '"42501"'::jsonb, 'ADDRESS_INSERT_SQL: never to another user (WITH CHECK)');
select is(pg_temp.u($sql$insert into users.addresses (id, user_id, label, line1, line2,
  city, province, postal_code, geom, provider_place_id, delivery_notes, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8,
    extensions.st_setsrid(extensions.st_makepoint($9, $10), 4326)::extensions.geography,
    $11, $12, $13, $14)$sql$, :'as_a',
  array[:'addr_2', :'user_a', null, '1 Elm St', null, 'Winnipeg', 'MB', 'R3C1A1',
        '-97.1', '49.9', null, null, 'false', now()::text]),
  '"23514"'::jsonb, 'ADDRESS_INSERT_SQL: a postal code not in the A1A 1A1 form is refused');
select is(pg_temp.u($sql$insert into users.addresses (id, user_id, label, line1, line2,
  city, province, postal_code, geom, provider_place_id, delivery_notes, is_default, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8,
    extensions.st_setsrid(extensions.st_makepoint($9, $10), 4326)::extensions.geography,
    $11, $12, $13, $14)$sql$, :'as_a',
  array[:'addr_2', :'user_a', null, '1 Elm St', 'Unit 2', 'Winnipeg', 'MB', 'R3C 1A1',
        '-97.1', '49.9', null, 'side door', 'false', (now() + interval '1 second')::text]),
  '1'::jsonb, 'ADDRESS_INSERT_SQL: a second address');
select is(pg_temp.u($sql$update users.addresses set is_default = false
  where user_id = $1 and is_default and id <> $2$sql$, :'as_a', array[:'user_a', :'addr_1']),
  '0'::jsonb, 'ADDRESS_CLEAR_DEFAULT_SQL: nothing to clear yet');
select is(pg_temp.u($sql$update users.addresses set is_default = true
  where user_id = $1 and id = $2$sql$, :'as_a', array[:'user_a', :'addr_1']),
  '1'::jsonb, 'ADDRESS_SET_DEFAULT_SQL: the default');
select is(pg_temp.u($sql$update users.addresses set is_default = true
  where user_id = $1 and id = $2$sql$, :'as_a', array[:'user_a', :'addr_2']),
  '"23505"'::jsonb, 'ADDRESS_SET_DEFAULT_SQL: never two defaults');
select is(pg_temp.u($sql$update users.addresses set is_default = false
  where user_id = $1 and is_default and id <> $2$sql$, :'as_a', array[:'user_a', :'addr_2']),
  '1'::jsonb, 'ADDRESS_CLEAR_DEFAULT_SQL: clears the old default first');
select is(pg_temp.u($sql$update users.addresses set is_default = true
  where user_id = $1 and id = $2$sql$, :'as_a', array[:'user_a', :'addr_2']),
  '1'::jsonb, 'ADDRESS_SET_DEFAULT_SQL: then sets the new one');
select is(pg_temp.u($sql$update users.addresses set is_default = true
  where user_id = $1 and id = $2$sql$, :'as_b', array[:'user_a', :'addr_1']),
  '0'::jsonb, 'ADDRESS_SET_DEFAULT_SQL: never another user''s');
select is(
  (select jsonb_agg(jsonb_build_array(r ->> 'id', round((r ->> 'lat')::numeric, 4),
                                      round((r ->> 'lng')::numeric, 4), r ->> 'is_default'))
   from jsonb_array_elements(pg_temp.u($sql$select id, user_id, label, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  provider_place_id, delivery_notes, is_default, created_at from users.addresses
  where user_id = $1 and ($2::uuid is null or (created_at, id) >
    (select a.created_at, a.id from users.addresses a where a.id = $2 and a.user_id = $1))
  order by created_at, id limit $3$sql$, :'as_a',
                                       array[:'user_a', null, '10'])) r),
  jsonb_build_array(jsonb_build_array(:'addr_1', 49.8951, -97.1384, 'false'),
                    jsonb_build_array(:'addr_2', 49.9, -97.1, 'true')),
  'ADDRESSES_SQL: own addresses in order, with the point read back as lat and lng');
select is(
  (select jsonb_agg(r ->> 'id') from jsonb_array_elements(pg_temp.u($sql$select id, user_id, label, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  provider_place_id, delivery_notes, is_default, created_at from users.addresses
  where user_id = $1 and ($2::uuid is null or (created_at, id) >
    (select a.created_at, a.id from users.addresses a where a.id = $2 and a.user_id = $1))
  order by created_at, id limit $3$sql$,
     :'as_a', array[:'user_a', :'addr_1', '10'])) r),
  jsonb_build_array(:'addr_2'), 'ADDRESSES_SQL: the page after a cursor');
select is(pg_temp.u($sql$select id, user_id, label, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  provider_place_id, delivery_notes, is_default, created_at from users.addresses
  where user_id = $1 and ($2::uuid is null or (created_at, id) >
    (select a.created_at, a.id from users.addresses a where a.id = $2 and a.user_id = $1))
  order by created_at, id limit $3$sql$, :'as_b', array[:'user_a', null, '10']),
  '[]'::jsonb, 'ADDRESSES_SQL: never another user''s');
select is(pg_temp.u($sql$select id, user_id, label, line1, line2, city, province, postal_code,
  extensions.st_y(geom::extensions.geometry) as lat, extensions.st_x(geom::extensions.geometry) as lng,
  provider_place_id, delivery_notes, is_default, created_at from users.addresses where user_id = $1 and id = $2$sql$, :'as_a', array[:'user_a', :'addr_1']) -> 0 ->> 'city',
  'Winnipeg', 'ADDRESS_SQL: one own address');

-- waitlist -----------------------------------------------------------------------------------------
-- Written as system: ON CONFLICT needs the row to pass the select policy, and only system reads it.
select is(pg_temp.u($sql$insert into users.waitlist (user_id, postal_prefix) values ($1, $2)
  on conflict (user_id) do nothing$sql$, :'sys', array[:'user_a', 'R3C']),
  '1'::jsonb, 'WAITLIST_SQL: system puts a user on the waitlist by postal prefix');
select is(pg_temp.u($sql$insert into users.waitlist (user_id, postal_prefix) values ($1, $2)
  on conflict (user_id) do nothing$sql$, :'sys', array[:'user_a', 'R3C']),
  '0'::jsonb, 'WAITLIST_SQL: once');
select is(pg_temp.u($sql$insert into users.waitlist (user_id, postal_prefix) values ($1, $2)
  on conflict (user_id) do nothing$sql$, :'as_a', array[:'user_b', 'R3C']),
  '"42501"'::jsonb, 'WAITLIST_SQL: never as a user');
select is(pg_temp.u($sql$insert into users.waitlist (user_id, postal_prefix) values ($1, $2)
  on conflict (user_id) do nothing$sql$, :'sys', array[:'user_b', 'R3C 1A1']),
  '"23514"'::jsonb, 'WAITLIST_SQL: the prefix only, never a full postal code');
select is(pg_temp.as_actor('svc_user_app', :'as_a', 'select 1 from users.waitlist'),
  'ok:0', 'the waitlist is read by system only');

-- consents -----------------------------------------------------------------------------------------
select is(pg_temp.u($sql$insert into users.consents (id, user_id, kind, version, granted,
  method, source, at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'as_a',
  array[:'consent_1', :'user_a', 'terms', '2026-11-01', 'true', 'web', null, now()::text]),
  '1'::jsonb, 'CONSENT_INSERT_SQL: a user records their own consent with its version');
select is(pg_temp.u($sql$insert into users.consents (id, user_id, kind, version, granted,
  method, source, at) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'as_a',
  array[gen_random_uuid()::text, :'user_b', 'terms', '2026-11-01', 'true', 'web', null, now()::text]),
  '"42501"'::jsonb, 'CONSENT_INSERT_SQL: never for another user');
select is(jsonb_array_length(pg_temp.u($sql$select id, user_id, kind, version, granted, method, source, at
  from users.consents where user_id = $1 order by at, id$sql$, :'as_a', array[:'user_a'])),
  1, 'CONSENTS_SQL: own consents');
select is(jsonb_array_length(pg_temp.u($sql$select id, user_id, kind, version, granted, method, source, at
  from users.consents where user_id = $1 order by at, id$sql$, :'support', array[:'user_a'])),
  1, 'CONSENTS_SQL: support staff read them');
select is(
  array[pg_temp.as_actor('svc_user_app', :'sys', format(
          'update users.consents set granted = false where id = %L', :'consent_1')),
        pg_temp.as_actor('svc_user_app', :'sys', format(
          'delete from users.consents where id = %L', :'consent_1'))],
  array['42501', '42501'], 'consents are append-only, even for system');

-- idempotency --------------------------------------------------------------------------------------
select is(jsonb_array_length(pg_temp.u($sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$, :'as_a', array['updateProfile:probe-key-1'])),
  1, 'KEY_LOCK_SQL: a transaction lock on the key');
select is(pg_temp.u($sql$insert into users.idempotency (method, idempotency_key, user_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a',
  array['updateProfile', 'probe-key-1', :'user_a', repeat('a', 64), '{"ok": true}']),
  '[{"method": "updateProfile"}]'::jsonb, 'KEYED_INSERT_SQL: a user records their own answer');
select is(pg_temp.u($sql$insert into users.idempotency (method, idempotency_key, user_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a',
  array['updateProfile', 'probe-key-1', :'user_a', repeat('b', 64), '{"ok": true}']),
  '[]'::jsonb, 'KEYED_INSERT_SQL: a key already taken returns nothing');
select is(pg_temp.u($sql$insert into users.idempotency (method, idempotency_key, user_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a',
  array['updateProfile', 'probe-key-2', :'user_b', repeat('a', 64), '{"ok": true}']),
  '"42501"'::jsonb, 'KEYED_INSERT_SQL: never as another user');
select is(pg_temp.u($sql$select request_hash, response from users.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'as_a', array['updateProfile', 'probe-key-1']),
  jsonb_build_array(jsonb_build_object('request_hash', repeat('a', 64), 'response', '{"ok": true}'::jsonb)),
  'KEYED_SQL: own answer');
select is(pg_temp.u($sql$select request_hash, response from users.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'as_b', array['updateProfile', 'probe-key-1']),
  '[]'::jsonb, 'KEYED_SQL: never another user''s');
select is(pg_temp.u($sql$insert into users.idempotency (method, idempotency_key, user_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_a',
  array['closeAccount', 'probe-key-3', :'user_a', repeat('c', 64), '{"closedAt": "x"}']),
  '[{"method": "closeAccount"}]'::jsonb, 'KEYED_INSERT_SQL: a closing''s answer');
select is(pg_temp.u($sql$insert into users.idempotency (method, idempotency_key, user_id,
  request_hash, response) values ($1, $2, $3, $4, $5::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'sys',
  array['saveEmailAddress', 'probe-key-4', :'user_a', repeat('d', 64), '{"saved": true}']),
  '[{"method": "saveEmailAddress"}]'::jsonb, 'KEYED_INSERT_SQL: a saved address''s answer');
select is(pg_temp.u($sql$delete from users.idempotency
  where method = 'saveEmailAddress' and created_at <= $1$sql$, :'as_a', array[(now() + interval '1 hour')::text]),
  '0'::jsonb, 'KEYED_EMAILS_PURGE_SQL: system only');
-- On a database in use (--existing), real saved addresses' answers count too (users.idempotency
-- has no update policy, so they cannot be moved aside): expect them in each delete's count; -1 if
-- they cannot be counted. A real write between the count and the delete fails the run; rerun it.
select coalesce((pg_temp.u($sql$select count(*)::int as n from users.idempotency
  where method = 'saveEmailAddress' and created_at <= now() - interval '72 hours'$sql$, :'sys')
  -> 0 ->> 'n')::int, -1) as old_saved \gset
select is(pg_temp.u($sql$delete from users.idempotency
  where method = 'saveEmailAddress' and created_at <= $1$sql$, :'sys', array[(now() - interval '72 hours')::text]),
  to_jsonb(:old_saved), 'KEYED_EMAILS_PURGE_SQL: not a recent one');
select coalesce((pg_temp.u($sql$select count(*)::int as n from users.idempotency
  where method = 'saveEmailAddress' and idempotency_key <> 'probe-key-4'$sql$, :'sys') -> 0 ->> 'n')::int,
  -1) as other_saved \gset
select is(pg_temp.u($sql$delete from users.idempotency
  where method = 'saveEmailAddress' and created_at <= $1$sql$, :'sys', array[(now() + interval '1 hour')::text]),
  to_jsonb(1 + :other_saved), 'KEYED_EMAILS_PURGE_SQL: a saved address''s answer past the cutoff, no other method''s');

-- security_emails ----------------------------------------------------------------------------------
select is(pg_temp.u($sql$insert into users.security_emails (id, user_id, email, role, created_at)
  values ($1, $2, $3, $4, $5)$sql$, :'sys',
  array[:'email_1', :'user_a', 'ada@example.com', 'confirmed', now()::text]),
  '1'::jsonb, 'EMAIL_INSERT_SQL: system keeps an address');
select is(pg_temp.u($sql$insert into users.security_emails (id, user_id, email, role, created_at)
  values ($1, $2, $3, $4, $5)$sql$, :'as_a',
  array[:'email_2', :'user_a', 'ada@example.com', 'pending', now()::text]),
  '"42501"'::jsonb, 'EMAIL_INSERT_SQL: system only');
select is(pg_temp.u($sql$insert into users.security_emails (id, user_id, email, role, created_at)
  values ($1, $2, $3, $4, $5)$sql$, :'sys',
  array[:'email_2', :'user_a', 'not an address', 'pending', now()::text]),
  '"23514"'::jsonb, 'EMAIL_INSERT_SQL: one address, no spaces');
select is(pg_temp.u($sql$select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id$sql$, :'sys', array[:'user_a']) -> 0 ->> 'role',
  'confirmed', 'EMAILS_SQL: system reads them');
select is(pg_temp.u($sql$select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id$sql$, :'as_a', array[:'user_a']),
  '[]'::jsonb, 'EMAILS_SQL: never the user themselves (only through the private entrypoints)');
select is(pg_temp.u($sql$select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id$sql$, :'support', array[:'user_a']),
  '[]'::jsonb, 'EMAILS_SQL: nor staff');
select is(pg_temp.u($sql$select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id$sql$, :'sys', array[:'user_b']),
  '[]'::jsonb, 'EMAILS_SQL: system reads only the person bound (an export runs as system)');
select is(pg_temp.u($sql$insert into users.security_emails (id, user_id, email, role, created_at)
  values ($1, $2, $3, $4, $5)$sql$, :'sys',
  array[:'email_2', :'user_a', 'ada.new@example.com', 'pending', now()::text]),
  '1'::jsonb, 'EMAIL_INSERT_SQL: a pending one beside the confirmed one');
select is(pg_temp.u($sql$insert into users.security_emails (id, user_id, email, role, created_at)
  values ($1, $2, $3, $4, $5)$sql$, :'sys',
  array[:'email_3', :'user_a', 'ada.other@example.com', 'pending', now()::text]),
  '"23505"'::jsonb, 'EMAIL_INSERT_SQL: one live address per role');
select is(pg_temp.u($sql$delete from users.security_emails where id = $1$sql$, :'sys', array[:'email_2']),
  '1'::jsonb, 'EMAIL_DELETE_SQL: a pending one replaced is gone at once');
select is(pg_temp.u($sql$update users.security_emails set role = $2, removed_at = $3
  where id = $1$sql$, :'sys',
  array[:'email_1', 'confirmed', (now() - interval '71 hours')::text]),
  '1'::jsonb, 'EMAIL_SAVE_SQL: an address dropped');
select is(pg_temp.u($sql$select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id$sql$, :'sys', array[:'user_a']) -> 0 ->> 'id',
  :'email_1', 'EMAILS_SQL: a dropped address is readable within 72 hours');
select is(pg_temp.u($sql$update users.security_emails set role = $2, removed_at = $3
  where id = $1$sql$, :'sys',
  array[:'email_1', 'confirmed', (now() - interval '73 hours')::text]),
  '1'::jsonb, 'EMAIL_SAVE_SQL: dropped more than 72 hours ago');
select is(pg_temp.u($sql$select id, user_id, email, role, created_at, removed_at
  from users.security_emails
  where user_id = $1 and (removed_at is null or removed_at > now() - interval '72 hours')
  order by created_at, id$sql$, :'sys', array[:'user_a']),
  '[]'::jsonb, 'EMAILS_SQL: not after 72 hours');
select ok(pg_temp.u($sql$delete from users.security_emails
  where removed_at <= now() - interval '72 hours' returning id$sql$, :'sys') @> jsonb_build_array(jsonb_build_object('id', :'email_1')),
  'EMAILS_PURGE_SQL: erases it');
select is(pg_temp.u($sql$delete from users.security_emails
  where removed_at <= now() - interval '72 hours' returning id$sql$, :'as_a'),
  '[]'::jsonb, 'EMAILS_PURGE_SQL: system only');

-- privacy_requests, erasure_answers, legal_holds --------------------------------------------------
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'as_a',
  array[:'request_1', :'user_a', 'delete', 'open', 'delete', (now() - interval '8 days')::text,
        (now() + interval '22 days')::text, '+12045550141']),
  '1'::jsonb, 'REQUEST_INSERT_SQL: a user''s own delete request, holding the number (D-119)');
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'as_a',
  array[:'request_2', :'user_b', 'access', 'open', null, now()::text, (now() + interval '30 days')::text, null]),
  '"42501"'::jsonb, 'REQUEST_INSERT_SQL: never for another user');
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'request_2', :'user_b', 'access', 'open', null, now()::text, (now() + interval '31 days')::text, null]),
  '"23514"'::jsonb, 'REQUEST_INSERT_SQL: answered within 30 days');
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'request_2', :'user_a', 'delete', 'open', 'delete', now()::text, (now() + interval '30 days')::text, null]),
  '"23505"'::jsonb, 'REQUEST_INSERT_SQL: one open request per kind');
select is(pg_temp.u($sql$select id, user_id, kind, status, mode, created_at, due_at, overdue_flagged_at, completed_at from users.privacy_requests
  where user_id = $1 order by created_at, id$sql$, :'as_a', array[:'user_a']) -> 0 ->> 'id',
  :'request_1', 'REQUESTS_SQL: own requests');
select is(pg_temp.u($sql$update users.privacy_requests set status = $2,
  completed_at = $3 where id = $1$sql$, :'as_a',
  array[:'request_1', 'completed', now()::text]),
  '0'::jsonb, 'REQUEST_SAVE_SQL: a user cannot change one');
select ok(pg_temp.u($sql$select id, user_id, kind, status, mode, created_at, due_at, overdue_flagged_at, completed_at from users.privacy_requests r
  where r.status = 'open' and r.overdue_flagged_at is null
    and ((r.kind = 'delete' and r.created_at < $1 and not exists (select 1
          from users.legal_holds h where h.user_id = r.user_id and h.released_at is null))
      or (r.kind in ('access', 'portability') and r.due_at < $2))
  order by r.created_at limit 100$sql$, :'sys', array[(now() - interval '7 days')::text, now()::text])
            @> jsonb_build_array(jsonb_build_object('id', :'request_1')),
  'REQUESTS_OVERDUE_SQL: an open delete request older than 7 days');
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'request_3', :'user_b', 'access', 'open', null, (now() - interval '31 days')::text,
        (now() - interval '1 day')::text, null]),
  '1'::jsonb, 'REQUEST_INSERT_SQL: an access request');
select ok(pg_temp.u($sql$select id, user_id, kind, status, mode, created_at, due_at, overdue_flagged_at, completed_at from users.privacy_requests r
  where r.status = 'open' and r.overdue_flagged_at is null
    and ((r.kind = 'delete' and r.created_at < $1 and not exists (select 1
          from users.legal_holds h where h.user_id = r.user_id and h.released_at is null))
      or (r.kind in ('access', 'portability') and r.due_at < $2))
  order by r.created_at limit 100$sql$, :'sys', array[(now() - interval '7 days')::text, now()::text])
            @> jsonb_build_array(jsonb_build_object('id', :'request_3')),
  'REQUESTS_OVERDUE_SQL: an access request past its due date');
select is(pg_temp.u($sql$update users.privacy_requests set overdue_flagged_at = $2
  where id = $1 and overdue_flagged_at is null$sql$, :'as_b', array[:'request_3', now()::text]),
  '0'::jsonb, 'REQUEST_FLAG_SQL: system only');
select is(
  array[pg_temp.u($sql$update users.privacy_requests set overdue_flagged_at = $2
  where id = $1 and overdue_flagged_at is null$sql$, :'sys', array[:'request_3', now()::text]),
        pg_temp.u($sql$update users.privacy_requests set overdue_flagged_at = $2
  where id = $1 and overdue_flagged_at is null$sql$, :'sys', array[:'request_3', now()::text])],
  array['1', '0']::jsonb[], 'REQUEST_FLAG_SQL: flags once');
select ok(not (pg_temp.u($sql$select id, user_id, kind, status, mode, created_at, due_at, overdue_flagged_at, completed_at from users.privacy_requests r
  where r.status = 'open' and r.overdue_flagged_at is null
    and ((r.kind = 'delete' and r.created_at < $1 and not exists (select 1
          from users.legal_holds h where h.user_id = r.user_id and h.released_at is null))
      or (r.kind in ('access', 'portability') and r.due_at < $2))
  order by r.created_at limit 100$sql$, :'sys', array[(now() - interval '7 days')::text, now()::text])
                 @> jsonb_build_array(jsonb_build_object('id', :'request_3'))),
  'REQUESTS_OVERDUE_SQL: not once flagged');
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'as_b',
  array[:'request_4', :'user_b', 'access', 'open', null, now()::text, (now() + interval '30 days')::text, null]),
  '1'::jsonb, 'REQUEST_INSERT_SQL: a new request of a kind whose stuck one is flagged overdue');

-- The number a delete request holds for messaging-gateway (0053, D-119).
select is(
  array[pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'as_a', array[:'user_a']),
        pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'sys', array[:'user_a'])],
  array['[{"phone_e164": "+12045550141"}]', '[{"phone_e164": "+12045550141"}]']::jsonb[],
  'ERASURE_TARGET_SQL: the number the open delete request holds');
select is(
  array[pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'as_b', array[:'user_a']),
        pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'support', array[:'user_a']),
        pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'finance', array[:'user_a']),
        pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'nobody', array[:'user_a'])],
  array['[]', '[]', '[]', '[]']::jsonb[],
  'ERASURE_TARGET_SQL: never to another customer, staff or no actor');
select is(pg_temp.as_actor('svc_user_app', :'sys', format(
  'insert into users.users (id, status, closed_at, close_mode) values (%L, ''closed'', now(), ''delete'')', :'user_c')),
  'ok:1', 'a second account, closed, that had the same number before');
select is(pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
  array[:'request_2', :'user_c', 'delete', 'open', 'delete', now()::text, (now() + interval '30 days')::text,
        '+12045550141']),
  '1'::jsonb, 'REQUEST_INSERT_SQL: another closed account that had the same number holds it too');
select is(
  array[pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
          array[:'request_4', :'user_c', 'access', 'open', null, now()::text, (now() + interval '30 days')::text,
                '+12045550141']),
        pg_temp.u($sql$insert into users.privacy_requests (id, user_id, kind, status,
  mode, created_at, due_at, phone_e164) values ($1, $2, $3, $4, $5, $6, $7, $8)$sql$, :'sys',
          array[:'request_4', :'user_b', 'delete', 'open', 'delete', now()::text, (now() + interval '30 days')::text,
                '2045550141'])],
  array['"23514"', '"23514"']::jsonb[],
  'privacy_requests_phone: a number only on a delete request, and only E.164');
select is(pg_temp.u($sql$update users.privacy_requests set status = $2,
  completed_at = $3 where id = $1$sql$, :'sys',
  array[:'request_1', 'completed', now()::text]),
  '"23514"'::jsonb, 'privacy_requests_phone: no request completes with its number still held');
select is(
  array[pg_temp.u($sql$update users.privacy_requests set phone_e164 = null
  where id = $1 and phone_e164 is not null$sql$, :'as_a', array[:'request_1']),
        pg_temp.u($sql$update users.privacy_requests set phone_e164 = null
  where id = $1 and phone_e164 is not null$sql$, :'sys', array[:'request_1']),
        pg_temp.u($sql$update users.privacy_requests set phone_e164 = null
  where id = $1 and phone_e164 is not null$sql$, :'sys', array[:'request_1'])],
  array['0', '1', '0']::jsonb[], 'ERASURE_PHONE_DROP_SQL: system only, once');
select is(
  array[pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'sys', array[:'user_a']),
        pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'sys', array[:'user_c'])],
  array['[{"phone_e164": null}]', '[{"phone_e164": "+12045550141"}]']::jsonb[],
  'ERASURE_TARGET_SQL: none once dropped; the other account''s stays');

select is(pg_temp.u($sql$update users.users set phone_e164 = $2, pending_bsuid = $3,
  first_name = $4, language = $5, status = $6, onboarding_step = $7, onboarding_data = $8::jsonb,
  onboarding_updated_at = $9, reminder_sent_at = $10, fulfilment_default = $11,
  phone_verified_at = $12, pin_set_at = $13, verified_at = $14, frozen_count = $15,
  closed_at = $16, close_mode = $17, email_saved_at = $18
  where id = $1$sql$, :'as_a',
  array[:'user_a', null, null, null, 'en', 'closed', 'NAME', '{}',
        now()::text, null, null, null, null, null, '0', now()::text, 'delete', null]),
  '1'::jsonb, 'USER_SAVE_SQL: closing anonymises the row (the tombstone stays)');
select ok(pg_temp.u($sql$select u.id from users.users u
  join users.privacy_requests r on r.user_id = u.id and r.kind = 'delete' and r.status = 'open'
  where u.status = 'closed' and not exists (select 1 from users.erasure_answers e
    where e.request_id = r.id and e.service = 'user-service')
  order by u.closed_at limit $1$sql$, :'sys', array['1000'])
            @> jsonb_build_array(jsonb_build_object('id', :'user_a')),
  'CLOSED_NOT_ERASED_SQL: a closed user whose own part is not erased yet');
select is(pg_temp.u($sql$insert into users.erasure_answers (request_id, service)
  values ($1, $2) on conflict do nothing$sql$, :'sys', array[:'request_1', 'user-service']),
  '1'::jsonb, 'ANSWER_INSERT_SQL: a service''s answer');
select is(pg_temp.u($sql$insert into users.erasure_answers (request_id, service)
  values ($1, $2) on conflict do nothing$sql$, :'sys', array[:'request_1', 'user-service']),
  '0'::jsonb, 'ANSWER_INSERT_SQL: once');
select is(pg_temp.u($sql$insert into users.erasure_answers (request_id, service)
  values ($1, $2) on conflict do nothing$sql$, :'as_a', array[:'request_1', 'wallet-payments-service']),
  '"42501"'::jsonb, 'ANSWER_INSERT_SQL: system only');
select is(pg_temp.u($sql$select service from users.erasure_answers where request_id = $1
  order by service$sql$, :'sys', array[:'request_1']),
  '[{"service": "user-service"}]'::jsonb, 'ANSWERS_SQL: who answered');
select ok(not (pg_temp.u($sql$select u.id from users.users u
  join users.privacy_requests r on r.user_id = u.id and r.kind = 'delete' and r.status = 'open'
  where u.status = 'closed' and not exists (select 1 from users.erasure_answers e
    where e.request_id = r.id and e.service = 'user-service')
  order by u.closed_at limit $1$sql$, :'sys', array['1000'])
                 @> jsonb_build_array(jsonb_build_object('id', :'user_a'))),
  'CLOSED_NOT_ERASED_SQL: not once its own part is answered');
select is(pg_temp.as_actor('svc_user_app', :'sys', format(
  'insert into users.legal_holds (id, user_id, reason) values (%L, %L, ''chargeback'')', :'hold_1', :'user_a')),
  'ok:1', 'system sets a legal hold');
select ok(not (pg_temp.u($sql$select id, user_id, kind, status, mode, created_at, due_at, overdue_flagged_at, completed_at from users.privacy_requests r
  where r.status = 'open' and r.overdue_flagged_at is null
    and ((r.kind = 'delete' and r.created_at < $1 and not exists (select 1
          from users.legal_holds h where h.user_id = r.user_id and h.released_at is null))
      or (r.kind in ('access', 'portability') and r.due_at < $2))
  order by r.created_at limit 100$sql$, :'sys', array[(now() - interval '7 days')::text, now()::text])
                 @> jsonb_build_array(jsonb_build_object('id', :'request_1'))),
  'REQUESTS_OVERDUE_SQL: never while a legal hold is open');
select is(pg_temp.u($sql$update users.privacy_requests set overdue_flagged_at = $2
  where id = $1 and overdue_flagged_at is null$sql$, :'sys', array[:'request_1', now()::text]),
  '1'::jsonb, 'REQUEST_FLAG_SQL: a delete request flagged');
select is(pg_temp.u($sql$update users.privacy_requests set status = $2,
  completed_at = $3 where id = $1$sql$, :'sys', array[:'request_1', 'completed', null]),
  '"23514"'::jsonb, 'REQUEST_SAVE_SQL: completed only with its time');
select is(pg_temp.u($sql$update users.privacy_requests set status = $2,
  completed_at = $3 where id = $1$sql$, :'sys',
  array[:'request_1', 'completed', now()::text]),
  '1'::jsonb, 'REQUEST_SAVE_SQL: system completes it');
select ok((select overdue_flagged_at is not null and status = 'completed'
             from users.privacy_requests where id = :'request_1'),
  'REQUEST_SAVE_SQL: a completion keeps the overdue flag (each writes its own column)');
select is(pg_temp.u($sql$select phone_e164 from users.privacy_requests
  where user_id = $1 and kind = 'delete' and status = 'open'$sql$, :'sys', array[:'user_a']),
  '[]'::jsonb, 'ERASURE_TARGET_SQL: nothing once the request is completed');
select is(
  array[pg_temp.as_actor('svc_user_app', :'sys', format('delete from users.privacy_requests where id = %L', :'request_1')),
        pg_temp.as_actor('svc_user_app', :'sys', format('delete from users.legal_holds where id = %L', :'hold_1')),
        pg_temp.as_actor('svc_user_app', :'sys', format('update users.erasure_answers set service = ''x'' where request_id = %L', :'request_1'))],
  array['42501', '42501', '42501'], 'requests, holds and answers are kept records');

-- Erasing user-service's own part (§22) ------------------------------------------------------------
select is(pg_temp.u($sql$delete from users.addresses where user_id = $1$sql$, :'as_b', array[:'user_a']),
  '0'::jsonb, 'ERASE_ADDRESSES_SQL: never another user''s');
select is(pg_temp.u($sql$delete from users.whatsapp_identities where user_id = $1$sql$, :'as_b', array[:'user_b']),
  '0'::jsonb, 'ERASE_BSUIDS_SQL: system only');
select is(
  array[pg_temp.u($sql$delete from users.whatsapp_identities where user_id = $1$sql$, :'sys', array[:'user_b']),
        pg_temp.u($sql$delete from users.addresses where user_id = $1$sql$, :'sys', array[:'user_a']),
        pg_temp.u($sql$delete from users.security_emails where user_id = $1$sql$, :'sys', array[:'user_a']),
        pg_temp.u($sql$delete from users.waitlist where user_id = $1$sql$, :'sys', array[:'user_a']),
        pg_temp.u($sql$delete from users.idempotency where user_id = $1 and method <> 'closeAccount'$sql$, :'sys', array[:'user_a'])],
  array['1', '2', '0', '1', '1']::jsonb[],
  'ERASE_*: the BSUID, addresses, emails, waitlist and answers go; a closing''s answer stays');
select is(pg_temp.u($sql$select request_hash, response from users.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'sys', array['closeAccount', 'probe-key-3']) -> 0 ->> 'request_hash',
  repeat('c', 64), 'the closing''s answer is still there for its retry');

select * from finish();
rollback;
