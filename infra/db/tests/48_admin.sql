-- admin-service, step 19 (0048): the admin schema's tables. Shape, RLS (docs/RLS_POLICIES.md,
-- "admin.*" and "admin.audit_log"), who can reach the tables, the constraints and triggers the
-- service relies on, and every statement of services/admin-service/src/db.ts run verbatim as
-- svc_admin_app (test/db.test.ts keeps each text equal to the one in src/db.ts). Every row is added
-- by this test (ids below, dates in 2001) and rolled back with it, and every assertion is filtered
-- to those rows, so it can run on a database in use (--existing).
\ir helpers.psql
select plan(59);

create temp table admin_tables (name text primary key);
insert into admin_tables values ('settings'), ('feature_flags'), ('launch_regions'),
  ('takeover_sessions'), ('audit_log'), ('review_items'), ('endings'), ('idempotency');

-- Runs `p_sql` as svc_admin_app with the context `p_ctx` (actor_kind, user_id, staff_role), its $n replaced
-- by the n-th of `p_args` as a quoted literal (NULL for null). Returns the rows as a JSON array for
-- a select or a statement with RETURNING, otherwise the number of rows changed, or the error's
-- SQLSTATE as a JSON string. Role and context are cleared afterwards either way.
create function pg_temp.a(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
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
    execute 'set local role svc_admin_app';
    foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role',
                             'vendor_status', 'staff_role'] loop
      perform set_config('app.' || k, coalesce(p_ctx ->> k, ''), true);
    end loop;
    if s ~* '\mreturning\M' then
      execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', s)
        into out;
    elsif s ~* '^\s*select' then
      -- A sub-select, not a CTE: `for update` (a locking read) runs in both.
      execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from (%s) q', s) into out;
    else
      execute s;
      get diagnostics n = row_count;
      out := to_jsonb(n);
    end if;
  exception when others then
    out := to_jsonb(sqlstate::text);
  end;
  reset role;
  foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role',
                           'vendor_status', 'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

\set sys '{"actor_kind": "system"}'
-- Four staff members, each with their own id: owner is staff_1, support staff_2.
\set owner '{"actor_kind": "staff", "staff_role": "owner", "user_id": "00000000-0000-4000-8000-00000000a021"}'
\set support '{"actor_kind": "staff", "staff_role": "support", "user_id": "00000000-0000-4000-8000-00000000a022"}'
\set finance '{"actor_kind": "staff", "staff_role": "finance", "user_id": "00000000-0000-4000-8000-00000000a023"}'
\set ops '{"actor_kind": "staff", "staff_role": "ops", "user_id": "00000000-0000-4000-8000-00000000a024"}'
-- The audit line of staff_1's own transaction (src/db.ts `asSystem`).
\set sys_for_1 '{"actor_kind": "system", "user_id": "00000000-0000-4000-8000-00000000a021"}'
\set customer '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-00000000a001"}'
\set vendor '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-00000000a101", "vendor_role": "owner", "vendor_status": "approved"}'
\set nobody '{}'
\set user_a 00000000-0000-7000-8000-00000000a001
\set conv_a 00000000-0000-7000-8000-00000000a011
\set staff_1 00000000-0000-4000-8000-00000000a021
\set staff_2 00000000-0000-4000-8000-00000000a022
\set corr 00000000-0000-7000-8000-00000000a031
\set audit_1 00000000-0000-7000-8000-00000000a041
\set audit_2 00000000-0000-7000-8000-00000000a042
\set session_1 00000000-0000-7000-8000-00000000a051
\set session_2 00000000-0000-7000-8000-00000000a052
\set region_1 00000000-0000-7000-8000-00000000a061
\set event_1 00000000-0000-7000-8000-00000000a071
-- Review items ...ab01 to ...ab09, one per kind, in the order of the contract's ReviewItemKind.
\set item_1 00000000-0000-7000-8000-00000000ab01
\set item_2 00000000-0000-7000-8000-00000000ab02
\set item_5 00000000-0000-7000-8000-00000000ab05
\set by_system '{"kind": "system"}'

-- The statements of src/db.ts, verbatim (test/db.test.ts keeps them equal).
create temp table stmt (name text primary key, sql text not null);
insert into stmt values
  ('SET_ACTOR_SQL', $sql$select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true),
  set_config('app.staff_role', $6, true)$sql$),
  ('ITEM_INSERT_SQL', $sql$insert into admin.review_items (id, kind, subject_type, subject_id,
  opened_by, alarm, reason, sla_due_at, evidence_due_at, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)$sql$),
  ('ITEM_UNRESOLVED_SQL', $sql$select id from admin.review_items
  where kind = $1 and subject_type = $2 and subject_id = $3 and alarm = $4
    and status <> 'resolved' limit 1$sql$),
  ('ITEM_NOTE_SQL', $sql$update admin.review_items set reason = left($5 || ' ' || reason, 500)
  where kind = $1 and subject_type = $2 and subject_id = $3 and ($4::text is null or alarm = $4)
    and status <> 'resolved' returning id$sql$),
  ('CHARGEBACK_SQL', $sql$select id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at, evidence_due_at from admin.review_items
  where kind = 'chargeback' and subject_type = 'chargeback_case' and subject_id = $1
  order by created_at desc, id desc limit 1 for update$sql$),
  ('CHARGEBACK_MOVE_SQL', $sql$update admin.review_items set sla_due_at = $2, evidence_due_at = $3,
  reason = $4, sla_reported_at = null where id = $1$sql$),
  ('CHARGEBACK_CLOSE_SQL', $sql$update admin.review_items set status = 'resolved', resolution = $2,
  resolved_at = $3 where id = $1 returning id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at$sql$),
  ('ITEM_LOCK_SQL', $sql$select id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at from admin.review_items where id = $1 for update$sql$),
  ('ITEMS_SQL', $sql$select id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at from admin.review_items
  where kind = any($1::text[]) and ($2::text is null or status = $2)
    and ($3::text = 'anyone' or ($3 = 'me' and assignee_id = $4::uuid)
      or ($3 = 'none' and assignee_id is null))
    and ($5::timestamptz is null or (sla_due_at, id) > ($5::timestamptz, $6::uuid))
  order by sla_due_at, id limit $7$sql$),
  ('ITEM_ASSIGN_SQL', $sql$update admin.review_items set status = 'in_review', assignee_id = $2
  where id = $1 returning id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at$sql$),
  ('ITEM_RESOLVE_SQL', $sql$update admin.review_items set status = 'resolved', resolution = $2,
  resolved_by = $3, resolved_at = $4, assignee_id = coalesce(assignee_id, $3::uuid)
  where id = $1 returning id, kind, subject_type, subject_id, opened_by, reason, status, assignee_id,
  sla_due_at, resolution, resolved_by, created_at, resolved_at$sql$),
  ('ITEMS_OVERDUE_SQL', $sql$update admin.review_items set sla_reported_at = $1
  where id in (select id from admin.review_items
    where status <> 'resolved' and sla_due_at < $1
      and (sla_reported_at is null or sla_reported_at <= $1::timestamptz - interval '24 hours'
        or (sla_reported_at < date_trunc('day', evidence_due_at, 'America/Toronto')
          and date_trunc('day', evidence_due_at, 'America/Toronto') <= $1))
    order by sla_due_at limit $2 for update skip locked)
  returning id, kind,
    coalesce(date_trunc('day', evidence_due_at, 'America/Toronto') <= $1, false) as evidence_due$sql$),
  ('ENDING_INSERT_SQL', $sql$insert into admin.endings (topic, subject_id, ended_at, outcome)
  values ($1, $2, $3, $4) on conflict do nothing$sql$),
  ('ENDING_SQL', $sql$select topic, subject_id, ended_at, outcome from admin.endings
  where topic = $1 and subject_id = $2 and ended_at > $3 order by ended_at limit 1$sql$),
  ('ENDINGS_PURGE_SQL', $sql$delete from admin.endings where created_at < $1 returning topic$sql$),
  ('SESSION_INSERT_SQL', $sql$insert into admin.takeover_sessions (id, conversation_id, user_id,
  reason, requested_at) values ($1, $2, $3, $4, $5)
  on conflict (id) do update set requested_at = excluded.requested_at,
    reason = excluded.reason, ended_at = null, end_reason = null
  where takeover_sessions.requested_at < excluded.requested_at$sql$),
  ('SESSIONS_END_SQL', $sql$update admin.takeover_sessions set ended_at = $2, end_reason = $3
  where conversation_id = $1 and ended_at is null and requested_at < $2 returning id$sql$),
  ('SETTINGS_SQL', $sql$select key, value, version, updated_by, updated_at from admin.settings
  order by key$sql$),
  ('SETTING_SAVE_SQL', $sql$insert into admin.settings (key, value, version, updated_by, updated_at)
  values ($1, $2, 1, $3, $4)
  on conflict (key) do update set value = excluded.value, version = settings.version + 1,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at
  returning version$sql$),
  ('FLAGS_SQL', $sql$select key, enabled, rules, version, updated_by, updated_at
  from admin.feature_flags order by key$sql$),
  ('FLAG_SAVE_SQL', $sql$insert into admin.feature_flags (key, enabled, rules, version, updated_by,
  updated_at) values ($1, $2, $3, 1, $4, $5)
  on conflict (key) do update set enabled = excluded.enabled, rules = excluded.rules,
    version = feature_flags.version + 1, updated_by = excluded.updated_by,
    updated_at = excluded.updated_at
  returning version$sql$),
  ('AUDIT_INSERT_SQL', $sql$insert into admin.audit_log (id, actor_kind, actor_id, action,
  target_type, target_id, before, after, correlation_id, at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)$sql$),
  ('LOCK_SQL', $sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$),
  ('KEYED_SQL', $sql$select request_hash, response from admin.idempotency
  where staff_id = $1 and method = $2 and idempotency_key = $3$sql$),
  ('KEYED_INSERT_SQL', $sql$insert into admin.idempotency (staff_id, method, idempotency_key,
  request_hash, response) values ($1, $2, $3, $4, $5)$sql$),
  ('KEYED_PURGE_SQL', $sql$delete from admin.idempotency where created_at < $1 returning method$sql$);
create function pg_temp.s(p_name text) returns text language sql stable as
  $$ select sql from stmt where name = p_name $$;

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from admin_tables t
   join pg_class c on c.oid = to_regclass(format('admin.%I', t.name))
   where pg_get_userbyid(c.relowner) = 'svc_admin_owner' and c.relrowsecurity
     and c.relforcerowsecurity),
  8, 'the eight tables exist in admin, owned by svc_admin_owner, RLS enabled and forced');
select results_eq(
  $$ select p.tablename::text collate "default",
       string_agg(p.cmd::text collate "default", ' ' order by p.cmd::text collate "default")
     from pg_policies p join admin_tables t on p.tablename = t.name
     where p.schemaname = 'admin' and p.roles = array['svc_admin_app']::name[]
       and p.permissive = 'PERMISSIVE'
     group by 1 order by 1 $$,
  $$ values ('audit_log', 'INSERT SELECT'), ('endings', 'DELETE INSERT SELECT'),
            ('feature_flags', 'INSERT SELECT UPDATE'),
            ('idempotency', 'DELETE INSERT SELECT'), ('launch_regions', 'INSERT SELECT UPDATE'),
            ('review_items', 'INSERT SELECT UPDATE'), ('settings', 'INSERT SELECT UPDATE'),
            ('takeover_sessions', 'INSERT SELECT UPDATE') $$,
  'svc_admin_app: exactly these policies, one per command');
select is(
  (select count(*)::int from pg_policies p join admin_tables t on p.tablename = t.name
   where p.schemaname = 'admin'), 23, 'no policy for any other role');
select is(
  (select string_agg(t.name, ' ' order by t.name) from admin_tables t
   where has_table_privilege('svc_admin_app', format('admin.%I', t.name), 'delete')),
  'endings idempotency', 'nothing is deleted but keyed answers and endings past their 30 days');
select ok(
  not has_table_privilege('svc_admin_app', 'admin.audit_log', 'update')
  and not has_any_column_privilege('svc_admin_app', 'admin.audit_log', 'update')
  and not has_table_privilege('svc_admin_app', 'admin.audit_log', 'truncate')
  and not has_table_privilege('svc_admin_app', 'admin.idempotency', 'update')
  and not has_table_privilege('svc_admin_app', 'admin.endings', 'update'),
  'the audit log is append-only; a keyed answer or an ending is never changed');
select ok(
  not exists (select 1 from svc s where s.schema_name <> 'admin'
    and has_schema_privilege(s.app_role, 'admin', 'usage')),
  'no other service''s runtime role can use the admin schema');
select hasnt_table('admin', 'refund_approvals',
  'no second store of approvals: auth-security alone records and redeems them (D-026, D-088)');

-- Review items: opened by system, read and worked by staff of the kind's roles --------------------
create temp table kinds (n int, kind text, subject_type text, subject_id text);
insert into kinds values
  (1, 'sim_change', 'user', :'user_a'), (2, 'not_me', 'user', :'user_a'),
  (3, 'vendor_command_lock', 'staff_phone', '+15005550006'), (4, 'exposure_limit', 'user', :'user_a'),
  (5, 'chargeback', 'chargeback_case', '00000000-0000-7000-8000-00000000a081'),
  (6, 'inactive_reset', 'user', :'user_a'),
  (7, 'photo_refund_review', 'order', '00000000-0000-7000-8000-00000000a082'),
  (8, 'wallet_close_remainder', 'user', :'user_a'), (9, 'erasure_overdue', 'user', :'user_a');
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('ITEM_INSERT_SQL'), :'sys', array[
     '00000000-0000-7000-8000-00000000ab0' || n, kind, subject_type, subject_id, :'by_system',
     'alarm', 'test', '2001-01-0' || n || 'T00:00:00Z',
     case when kind = 'chargeback' then '2001-01-08T20:00:00Z' end, '2001-01-01T00:00:00Z']) order by n) from kinds),
  '[1, 1, 1, 1, 1, 1, 1, 1, 1]'::jsonb, 'ITEM_INSERT_SQL: system opens an item of every kind');
create function pg_temp.seen(p_ctx jsonb) returns text language sql as $$
  select string_agg(k.n::text, '' order by k.n) from kinds k
  where pg_temp.a('select id from admin.review_items where id = $1', p_ctx,
    array['00000000-0000-7000-8000-00000000ab0' || k.n]) <> '[]'::jsonb $$;
select is(
  array[pg_temp.seen(:'owner'), pg_temp.seen(:'support'), pg_temp.seen(:'finance'),
        pg_temp.seen(:'ops'), pg_temp.seen(:'sys')],
  array['123456789', '1234679', '578', '3', '123456789'],
  'each staff role sees its own kinds only; owner and system see all');
select is(
  array[pg_temp.seen(:'customer'), pg_temp.seen(:'vendor'), pg_temp.seen(:'nobody')],
  array[null, null, null]::text[], 'no customer, vendor or unset actor sees any');
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('ITEM_INSERT_SQL'), c, array[
     '00000000-0000-7000-8000-00000000ab10', 'not_me', 'user', :'user_a', :'by_system', 'alarm', 'test',
     '2001-01-01T00:00:00Z', null, '2001-01-01T00:00:00Z']))
   from unnest(array[:'owner', :'support', :'customer', :'nobody']::jsonb[]) c),
  '["42501", "42501", "42501", "42501"]'::jsonb, 'only system opens an item, never a person');
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('ITEM_INSERT_SQL'), :'sys', array['00000000-0000-7000-8000-00000000ab10',
     kind, subject_type, subject_id, :'by_system', 'alarm', 'test', '2001-01-01T00:00:00Z', evidence, '2001-01-01T00:00:00Z']) order by n)
   from (values
     (1, 'not_me', 'user', '+15005550006', null), (2, 'vendor_command_lock', 'staff_phone', :'user_a', null),
     (3, 'refund', 'user', :'user_a', null), (4, 'not_me', 'user', upper(:'user_a'), null),
     (5, 'chargeback', 'user', :'user_a', null), (6, 'not_me', 'user', :'user_a', '2001-01-08T20:00:00Z')
   ) x(n, kind, subject_type, subject_id, evidence)),
  '["23514", "23514", "23514", "23514", "23514", "23514"]'::jsonb,
  'a phone number only for a staff phone, an id in lower case for the rest, a known kind, Stripe''s deadline for a chargeback alone');
select is(
  array[pg_temp.a(pg_temp.s('ITEM_UNRESOLVED_SQL'), :'sys', array['not_me', 'user', :'user_a', 'alarm']) -> 0 ->> 'id',
        pg_temp.a(pg_temp.s('ITEM_UNRESOLVED_SQL'), :'sys', array['not_me', 'user', :'user_a', 'other']) ->> 0],
  array[:'item_2', null], 'ITEM_UNRESOLVED_SQL: the same kind, subject and alarm');
select is(
  array[jsonb_array_length(pg_temp.a(pg_temp.s('ITEM_LOCK_SQL'), :'support', array[:'item_1'])),
        jsonb_array_length(pg_temp.a(pg_temp.s('ITEM_LOCK_SQL'), :'finance', array[:'item_1']))],
  array[1, 0], 'ITEM_LOCK_SQL: locked by a role that may work on it, not found by another');
create function pg_temp.list(p_ctx jsonb, p_args text[]) returns text language sql as $$
  select string_agg(right(i ->> 'id', 1), '' order by o)
  from jsonb_array_elements(pg_temp.a(pg_temp.s('ITEMS_SQL'), p_ctx, p_args)) with ordinality x(i, o)
  where i ->> 'id' like '00000000-0000-7000-8000-00000000ab0%' $$;
\set all_kinds '{sim_change,not_me,vendor_command_lock,exposure_limit,chargeback,inactive_reset,photo_refund_review,wallet_close_remainder,erasure_overdue}'
select is(
  array[pg_temp.list(:'owner', array[:'all_kinds', null, 'anyone', :'staff_1', null, null, '9']),
        pg_temp.list(:'finance', array[:'all_kinds', null, 'anyone', :'staff_1', null, null, '9']),
        pg_temp.list(:'owner', array['{chargeback}', 'open', 'none', :'staff_1', null, null, '9']),
        pg_temp.list(:'owner', array[:'all_kinds', null, 'anyone', :'staff_1', '2001-01-07T00:00:00Z',
          '00000000-0000-7000-8000-00000000ab07', '9'])],
  array['123456789', '578', '5', '89'],
  'ITEMS_SQL: soonest deadline first, by kind, status and page; another role''s kinds stay out');
select is(
  array[pg_temp.a(pg_temp.s('ITEM_ASSIGN_SQL'), :'support', array[:'item_1', :'staff_1']) -> 0 ->> 'status',
        pg_temp.a(pg_temp.s('ITEM_ASSIGN_SQL'), :'finance', array[:'item_2', :'staff_1']) ->> 0,
        pg_temp.a(pg_temp.s('ITEM_ASSIGN_SQL'), :'customer', array[:'item_2', :'staff_1']) ->> 0],
  array['in_review', null, null], 'ITEM_ASSIGN_SQL: a role that may, no other');
select is(
  array[pg_temp.list(:'support', array[:'all_kinds', null, 'me', :'staff_1', null, null, '9']),
        pg_temp.list(:'support', array[:'all_kinds', null, 'me', :'staff_2', null, null, '9'])],
  array['1', null], 'ITEMS_SQL: "me" is the caller''s own');
create function pg_temp.overdue(p_at text) returns text language sql as $$
  select string_agg(right(i ->> 'id', 1) || case when (i ->> 'evidence_due')::boolean then '!' else '' end,
    '' order by i ->> 'id')
  from jsonb_array_elements(pg_temp.a(pg_temp.s('ITEMS_OVERDUE_SQL'), '{"actor_kind": "system"}', array[p_at, '50'])) i
  where i ->> 'id' like '00000000-0000-7000-8000-00000000ab0%' $$;
select is(
  array[pg_temp.overdue('2001-01-03T12:00:00Z'), pg_temp.overdue('2001-01-03T12:15:00Z'),
        pg_temp.overdue('2001-01-04T12:00:00Z')],
  array['123', null, '1234'], 'ITEMS_OVERDUE_SQL: past the deadline, then once in 24 hours');
-- Stripe's deadline for item 5 is on 8 January in Toronto, a day that starts at 05:00 UTC.
select is(
  array[pg_temp.overdue('2001-01-08T04:50:00Z'), pg_temp.overdue('2001-01-08T05:00:00Z'),
        pg_temp.overdue('2001-01-08T05:15:00Z')],
  array['12345678', '5!', null],
  'ITEMS_OVERDUE_SQL: a chargeback again as soon as the day of Stripe''s deadline starts, once');
select is(
  array[pg_temp.a('update admin.review_items set reason = ''x'' where id = $1', :'owner', array[:'item_2']),
        pg_temp.a('update admin.review_items set sla_due_at = now() where id = $1', :'owner', array[:'item_2']),
        pg_temp.a('update admin.review_items set status = ''resolved'' where id = $1', :'sys', array[:'item_2']),
        pg_temp.a('update admin.review_items set sla_due_at = now() where id = $1', :'sys', array[:'item_2'])],
  array['"42501"', '"42501"', '"42501"', '"42501"']::jsonb[],
  'staff change only who has an item and how it ended; system never how one ended or when it is due');
-- Notes, and a chargeback's own life: moved and closed by system, in nobody's name.
select is(
  array[pg_temp.a(pg_temp.s('ITEM_NOTE_SQL'), :'sys', array['not_me', 'user', :'user_a', null, 'Lifted.']),
        pg_temp.a(pg_temp.s('ITEM_NOTE_SQL'), :'sys', array['not_me', 'user', :'user_a', 'other', 'Lifted.']),
        pg_temp.a(pg_temp.s('ITEM_NOTE_SQL'), :'support', array['not_me', 'user', :'user_a', null, 'Lifted.'])],
  array[format('[{"id": "%s"}]', :'item_2'), '[]', '"42501"']::jsonb[],
  'ITEM_NOTE_SQL: system, on the subject''s unresolved items, of one alarm when named');
select is(
  array[pg_temp.a('select reason from admin.review_items where id = $1', :'support', array[:'item_2']) -> 0 ->> 'reason',
        (pg_temp.a(pg_temp.s('ITEM_NOTE_SQL'), :'sys', array['not_me', 'user', :'user_a', null, repeat('x', 600)]) -> 0 ->> 'id'),
        pg_temp.a('select char_length(reason) as n from admin.review_items where id = $1', :'support', array[:'item_2']) -> 0 ->> 'n'],
  array['Lifted. test', :'item_2', '500'], 'ITEM_NOTE_SQL: the newest note first, never past 500 characters');
\set case_a 00000000-0000-7000-8000-00000000a081
select is(
  array[pg_temp.a(pg_temp.s('CHARGEBACK_MOVE_SQL'), :'finance', array[:'item_5', '2001-01-10T00:00:00Z', '2001-01-13T20:00:00Z', 'moved']),
        pg_temp.a(pg_temp.s('CHARGEBACK_MOVE_SQL'), :'sys', array[:'item_5', '2001-01-10T00:00:00Z', '2001-01-13T20:00:00Z', 'moved'])],
  array['"42501"', '1']::jsonb[], 'CHARGEBACK_MOVE_SQL: a new deadline, from system only');
select is(
  array[pg_temp.a(pg_temp.s('CHARGEBACK_SQL'), :'sys', array[:'case_a']) -> 0 ->> 'reason',
        (pg_temp.a(pg_temp.s('CHARGEBACK_SQL'), :'sys', array[:'case_a']) -> 0 ->> 'evidence_due_at')::timestamptz::text,
        pg_temp.overdue('2001-01-09T04:00:00Z')],
  -- Item 9 is due that day; item 5, moved, is not.
  array['moved', '2001-01-13T20:00:00Z'::timestamptz::text, '9'], 'CHARGEBACK_SQL: the case''s item, not overdue until its new deadline');
select is(
  array[pg_temp.a(pg_temp.s('CHARGEBACK_CLOSE_SQL'), :'finance', array[:'item_5', 'Closed.', '2001-01-02T00:00:00Z']),
        pg_temp.a('update admin.review_items set status = ''resolved'', resolution = ''x'', resolved_at = now(), resolved_by = $2 where id = $1',
          :'sys', array[:'item_5', :'staff_1']),
        pg_temp.a(pg_temp.s('CHARGEBACK_CLOSE_SQL'), :'sys', array[:'item_2', 'Closed.', '2001-01-02T00:00:00Z'])],
  array['"42501"', '"42501"', '"42501"']::jsonb[],
  'staff close nothing without their name, system nothing in a staff member''s, and only a chargeback');
select is(
  pg_temp.a(pg_temp.s('CHARGEBACK_CLOSE_SQL'), :'sys', array[:'item_5', 'Closed.', '2001-01-02T00:00:00Z']) -> 0
    -> 'resolved_by', 'null'::jsonb, 'CHARGEBACK_CLOSE_SQL: closed with its case, by nobody');
select is(
  array[pg_temp.a(pg_temp.s('ITEM_RESOLVE_SQL'), :'finance', array[:'item_2', 'Done.', '00000000-0000-4000-8000-00000000a023', '2001-01-02T00:00:00Z']),
        pg_temp.a(pg_temp.s('ITEM_RESOLVE_SQL'), :'support', array[:'item_2', 'Done.', :'staff_1', '2001-01-02T00:00:00Z'])],
  array['[]', '"42501"']::jsonb[],
  'ITEM_RESOLVE_SQL: not another role''s item, nor in a colleague''s name');
select is(
  pg_temp.a(pg_temp.s('ITEM_RESOLVE_SQL'), :'support', array[:'item_2', 'Called back.', :'staff_2',
    '2001-01-02T00:00:00Z']) -> 0 ->> 'assignee_id', :'staff_2',
  'ITEM_RESOLVE_SQL: an item nobody had becomes the resolver''s');
select is(
  pg_temp.a(pg_temp.s('ITEM_RESOLVE_SQL'), :'support', array[:'item_1', 'Done.', :'staff_2',
    '2001-01-02T00:00:00Z']) -> 0 ->> 'assignee_id', :'staff_1',
  'ITEM_RESOLVE_SQL: an item someone had stays theirs');
select is(
  array[pg_temp.a(pg_temp.s('ITEM_ASSIGN_SQL'), :'owner', array[:'item_2', :'staff_1']),
        pg_temp.a('update admin.review_items set sla_reported_at = now() where id = $1', :'sys', array[:'item_2'])],
  array['"42501"', '"42501"']::jsonb[], 'a resolved item never changes');

-- The audit log: written by system, read by finance, ops and owner, never changed -----------------
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('AUDIT_INSERT_SQL'), c, array[:'audit_1', 'staff', :'staff_1',
     'review_item.assigned', 'review_item', :'item_1', '{"status": "open"}', '{"status": "in_review"}',
     :'corr', '2001-01-01T00:00:00Z']))
   from unnest(array[:'owner', :'support', :'finance', :'ops', :'customer', :'nobody', :'sys']::jsonb[]) c),
  '["42501", "42501", "42501", "42501", "42501", "42501", 1]'::jsonb,
  'AUDIT_INSERT_SQL: system only, no staff member in their own name either');
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('AUDIT_INSERT_SQL'), :'sys_for_1', array[:'audit_2', kind, id,
     'review_item.assigned', 'review_item', :'item_1', null, null, :'corr', '2001-01-01T00:00:00Z']) order by n)
   from (values (1, 'staff', :'staff_2'), (2, 'staff', null), (3, 'system', null), (4, 'user', :'staff_1'),
     (5, 'staff', :'staff_1')) x(n, kind, id)),
  '["42501", "42501", "42501", "42501", 1]'::jsonb,
  'AUDIT_INSERT_SQL: in a staff member''s transaction the line names them and nobody else');
select is(
  (select jsonb_agg(jsonb_array_length(pg_temp.a('select id from admin.audit_log where id = $1', c, array[:'audit_1'])))
   from unnest(array[:'owner', :'finance', :'ops', :'support', :'sys', :'vendor']::jsonb[]) c),
  '[1, 1, 1, 0, 0, 0]'::jsonb, 'finance, ops and owner read it; support and system do not');
select is(
  array[pg_temp.a('update admin.audit_log set action = ''x'' where id = $1', :'owner', array[:'audit_1']),
        pg_temp.a('delete from admin.audit_log where id = $1', :'sys', array[:'audit_1'])],
  array['"42501"', '"42501"']::jsonb[], 'the runtime role cannot change or delete a line');
select is(
  array[pg_temp.as_actor('svc_admin_owner', '{}', 'update admin.audit_log set action = ''x'''),
        pg_temp.as_actor('svc_admin_owner', '{}', 'delete from admin.audit_log'),
        pg_temp.as_actor('svc_admin_owner', '{}', 'truncate admin.audit_log')],
  array['42501', '42501', '42501'], 'nor can the table''s own owner: a trigger refuses it');

-- Settings and flags: the owner alone writes ------------------------------------------------------
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('SETTING_SAVE_SQL'), c, array['testOnly.pgtap', '300', :'staff_1',
     '2001-01-01T00:00:00Z']))
   from unnest(array[:'support', :'finance', :'ops', :'sys', :'nobody', :'owner', :'owner']::jsonb[]) c),
  '["42501", "42501", "42501", "42501", "42501", [{"version": 1}], [{"version": 2}]]'::jsonb,
  'SETTING_SAVE_SQL: owner only; the version counts up');
create function pg_temp.has_key(p_name text, p_ctx jsonb, p_key text) returns int language sql as $$
  select count(*)::int from jsonb_array_elements(pg_temp.a(pg_temp.s(p_name), p_ctx)) r
  where r ->> 'key' = p_key $$;
select is(
  (select jsonb_agg(pg_temp.has_key('SETTINGS_SQL', c, 'testOnly.pgtap'))
   from unnest(array[:'owner', :'sys', :'support', :'finance', :'ops', :'customer']::jsonb[]) c),
  '[1, 1, 0, 0, 0, 0]'::jsonb, 'SETTINGS_SQL: owner and system read');
select is(
  array[pg_temp.a(pg_temp.s('SETTING_SAVE_SQL'), :'owner', array['testOnly.other', '300', :'staff_2', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('SETTING_SAVE_SQL'), :'owner', array['testOnly.pgtap', '300', :'staff_2', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('FLAG_SAVE_SQL'), :'owner', array['test.other', 'true', '{}', :'staff_2', '2001-01-01T00:00:00Z'])],
  array['"42501"', '"42501"', '"42501"']::jsonb[], 'nor may an owner change one in another''s name, new or not');
select is(pg_temp.a(pg_temp.s('SETTING_SAVE_SQL'), :'owner', array['Bad Key', '300', :'staff_1',
  '2001-01-01T00:00:00Z']), '"23514"'::jsonb, 'a setting key has the contract''s shape');
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('FLAG_SAVE_SQL'), c, array['test.pgtap', 'true', '{"percentage": 10}',
     :'staff_1', '2001-01-01T00:00:00Z']))
   from unnest(array[:'support', :'finance', :'ops', :'sys', :'owner', :'owner']::jsonb[]) c),
  '["42501", "42501", "42501", "42501", [{"version": 1}], [{"version": 2}]]'::jsonb,
  'FLAG_SAVE_SQL: owner only; the version counts up');
select is(
  (select jsonb_agg(pg_temp.has_key('FLAGS_SQL', c, 'test.pgtap'))
   from unnest(array[:'owner', :'sys', :'support', :'customer']::jsonb[]) c),
  '[1, 1, 0, 0]'::jsonb, 'FLAGS_SQL: owner and system read');

-- Launch regions: every staff role reads, the owner writes ----------------------------------------
\set region_insert 'insert into admin.launch_regions (id, name, polygon, active, updated_by) values ($1, $2, $3::extensions.geography, $4, $5)'
\set square 'POLYGON((-80 43, -79 43, -79 44, -80 44, -80 43))'
select is(
  (select jsonb_agg(pg_temp.a(:'region_insert', c, array[:'region_1', 'Test square', :'square', 'true', :'staff_1']))
   from unnest(array[:'support', :'ops', :'sys', :'owner']::jsonb[]) c),
  '["42501", "42501", "42501", 1]'::jsonb, 'only the owner adds a region');
select is(
  pg_temp.a('update admin.launch_regions set updated_by = $2 where id = $1', :'owner', array[:'region_1', :'staff_2']),
  '"42501"'::jsonb, 'nor in another''s name');
select is(
  (select jsonb_agg(jsonb_array_length(pg_temp.a('select id from admin.launch_regions where id = $1', c, array[:'region_1'])))
   from unnest(array[:'owner', :'support', :'finance', :'ops', :'sys', :'customer', :'nobody']::jsonb[]) c),
  '[1, 1, 1, 1, 1, 0, 0]'::jsonb, 'staff and system read regions');
select is(
  (select jsonb_agg(jsonb_array_length(pg_temp.a(
     'select id from admin.launch_regions where id = $1 and active and extensions.st_covers(polygon, $2::extensions.geography)',
     :'sys', array[:'region_1', p])) order by o)
   from unnest(array['POINT(-79.5 43.5)', 'POINT(-78 43.5)']) with ordinality x(p, o)),
  '[1, 0]'::jsonb, 'a point is inside or outside a region');

-- Takeover sessions -------------------------------------------------------------------------------
select is(
  array[pg_temp.a(pg_temp.s('SESSION_INSERT_SQL'), :'support', array[:'session_1', :'conv_a', :'user_a', 'user_asked', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('SESSION_INSERT_SQL'), :'sys', array[:'session_1', :'conv_a', :'user_a', 'user_asked', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('SESSION_INSERT_SQL'), :'sys', array[:'session_2', :'conv_a', :'user_a', 'frustration', '2001-01-01T02:00:00Z'])],
  array['"42501"', '1', '1']::jsonb[], 'SESSION_INSERT_SQL: system, from handoff.requested');
select is(
  array[pg_temp.a(pg_temp.s('SESSION_INSERT_SQL'), :'sys', array[:'session_1', :'conv_a', :'user_a', 'user_asked', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('SESSION_INSERT_SQL'), :'sys', array[:'session_1', :'conv_a', :'user_a', 'frustration', '2001-01-01T00:00:01Z']),
        pg_temp.a('select requested_at = $2 and reason = ''frustration'' as later from admin.takeover_sessions where id = $1', :'sys', array[:'session_1', '2001-01-01T00:00:01Z'])],
  array['0', '1', '[{"later": true}]']::jsonb[], 'SESSION_INSERT_SQL: asked again, the same session from the later moment');
select is(
  (select jsonb_agg(jsonb_array_length(pg_temp.a('select id from admin.takeover_sessions where id = $1', c, array[:'session_1'])))
   from unnest(array[:'owner', :'support', :'ops', :'finance', :'sys', :'customer']::jsonb[]) c),
  '[1, 1, 1, 0, 1, 0]'::jsonb, 'support, ops and owner see conversations; finance does not (AUTH.md §7)');
select is(
  array[pg_temp.a(pg_temp.s('SESSIONS_END_SQL'), :'sys', array[:'conv_a', '2001-01-01T02:00:00Z', 'user_ended']),
        pg_temp.a(pg_temp.s('SESSIONS_END_SQL'), :'sys', array[:'conv_a', '2001-01-01T02:00:00Z', 'user_ended'])],
  array[format('[{"id": "%s"}]', :'session_1'), '[]']::jsonb[],
  'SESSIONS_END_SQL: ends those asked for before, once, never one asked for at the same moment');

\set take 'update admin.takeover_sessions set staff_id = $2, started_at = now() where id = $1'
select is(
  array[pg_temp.a(:'take', :'support', array[:'session_2', :'staff_1']),
        pg_temp.a(:'take', :'finance', array[:'session_2', '00000000-0000-4000-8000-00000000a023']),
        pg_temp.a(:'take', :'support', array[:'session_2', :'staff_2'])],
  array['"42501"', '0', '1']::jsonb[], 'a staff member takes a conversation in their own name; finance none');

-- Endings: system alone ---------------------------------------------------------------------------
select is(
  array[pg_temp.a(pg_temp.s('ENDING_INSERT_SQL'), :'owner', array['handoff', :'conv_a', '2001-01-01T03:00:00Z', 'timed_out']),
        pg_temp.a(pg_temp.s('ENDING_INSERT_SQL'), :'sys', array['handoff', :'conv_a', '2001-01-01T03:00:00Z', 'timed_out']),
        pg_temp.a(pg_temp.s('ENDING_INSERT_SQL'), :'sys', array['handoff', :'conv_a', '2001-01-01T03:00:00Z', 'user_ended']),
        pg_temp.a(pg_temp.s('ENDING_INSERT_SQL'), :'sys', array['handoff', :'conv_a', '2001-01-01T05:00:00Z', 'user_ended'])],
  array['"42501"', '1', '0', '1']::jsonb[], 'ENDING_INSERT_SQL: system only, the same ending once');
select is(
  (select jsonb_agg(pg_temp.a(pg_temp.s('ENDING_SQL'), c, array['handoff', :'conv_a', since]) -> 0 ->> 'outcome' order by n)
   from (values (1, :'sys'::jsonb, '2001-01-01T02:59:59Z'), (2, :'sys', '2001-01-01T03:00:00Z'), (3, :'sys', '2001-01-01T05:00:00Z'),
     (4, :'owner', '2001-01-01T00:00:00Z')) x(n, c, since)),
  '["timed_out", "user_ended", null, null]'::jsonb, 'ENDING_SQL: the first one after, never one of the same moment; not for staff');
select is(
  array[pg_temp.a('insert into admin.endings (topic, subject_id, ended_at, outcome, created_at) values ($1, $2, $3, $4, $5)',
          :'sys', array['chargeback', :'case_a', '2001-01-01T00:00:00Z', 'won', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('ENDINGS_PURGE_SQL'), :'owner', array['2001-01-02T00:00:00Z']),
        pg_temp.a(pg_temp.s('ENDINGS_PURGE_SQL'), :'sys', array['2001-01-02T00:00:00Z'])],
  array['1', '[]', '[{"topic": "chargeback"}]']::jsonb[], 'ENDINGS_PURGE_SQL: system, by when they were kept');

-- Keyed answers and the sdk's tables --------------------------------------------------------------
\set hash_1 eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee
\set hash_2 dddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddddd
select is(
  array[pg_temp.a(pg_temp.s('KEYED_INSERT_SQL'), :'support', array[:'staff_2', 'assignReviewItem', 'pgtap-key-1', :'hash_1', '{"ok": true}']),
        pg_temp.a(pg_temp.s('KEYED_INSERT_SQL'), :'owner', array[:'staff_1', 'assignReviewItem', 'pgtap-key-1', :'hash_2', '{"ok": true}']),
        pg_temp.a(pg_temp.s('KEYED_INSERT_SQL'), :'support', array[:'staff_1', 'assignReviewItem', 'pgtap-key-2', :'hash_1', '{"ok": true}']),
        pg_temp.a(pg_temp.s('KEYED_INSERT_SQL'), :'customer', array[:'user_a', 'assignReviewItem', 'pgtap-key-2', :'hash_1', '{"ok": true}'])],
  array['1', '1', '"42501"', '"42501"']::jsonb[],
  'KEYED_INSERT_SQL: staff only, in their own name; two people''s equal keys are two requests');
select is(
  array[pg_temp.a(pg_temp.s('KEYED_SQL'), :'support', array[:'staff_2', 'assignReviewItem', 'pgtap-key-1']) -> 0 ->> 'request_hash',
        pg_temp.a(pg_temp.s('KEYED_SQL'), :'owner', array[:'staff_1', 'assignReviewItem', 'pgtap-key-1']) -> 0 ->> 'request_hash',
        pg_temp.a(pg_temp.s('KEYED_SQL'), :'owner', array[:'staff_2', 'assignReviewItem', 'pgtap-key-1']) ->> 0,
        pg_temp.a(pg_temp.s('KEYED_SQL'), :'customer', array[:'staff_2', 'assignReviewItem', 'pgtap-key-1']) ->> 0],
  array[:'hash_1', :'hash_2', null, null], 'KEYED_SQL: a staff member reads back their own answer, never a colleague''s');
select is(
  array[pg_temp.a('insert into admin.idempotency (staff_id, method, idempotency_key, request_hash, response, created_at) values ($1, $2, $3, $4, $5, $6)',
          :'support', array[:'staff_2', 'assignReviewItem', 'pgtap-key-3', :'hash_1', '{}', '2001-01-01T00:00:00Z']),
        pg_temp.a(pg_temp.s('KEYED_PURGE_SQL'), :'support', array['2001-01-02T00:00:00Z']),
        pg_temp.a(pg_temp.s('KEYED_PURGE_SQL'), :'sys', array['2001-01-02T00:00:00Z'])],
  array['1', '[]', '[{"method": "assignReviewItem"}]']::jsonb[], 'KEYED_PURGE_SQL: system, by age');
select is(jsonb_array_length(pg_temp.a(pg_temp.s('LOCK_SQL'), :'sys', array['settings:all'])), 1,
  'LOCK_SQL: a transaction lock');
select is(
  jsonb_array_length(pg_temp.a(pg_temp.s('SET_ACTOR_SQL'), :'sys', array['staff', '', '', '', '', 'owner'])), 1,
  'SET_ACTOR_SQL: sets the whole context');
-- The sdk's prune (postgresProcessed('admin').prune; test/db.test.ts keeps the text equal).
select is(
  array[pg_temp.a('insert into admin.processed_events (event_id, processed_at) values ($1, $2)', :'sys',
          array[:'event_1', '2001-01-01T00:00:00Z']),
        pg_temp.a($sql$delete from admin.processed_events where processed_at < now() - ($1 * interval '1 millisecond') returning event_id$sql$,
          :'sys', array['31536000000'])],
  array['1'::jsonb, jsonb_build_array(jsonb_build_object('event_id', :'event_1'))],
  'processed_events prune: system forgets event ids past retention');

select * from finish();
rollback;
