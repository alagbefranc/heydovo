-- auth-security slice 4 (0010): staff approvals (docs/ALGORITHMS.md §20, D-026, D-088). Shape, RLS
-- (authsec.* is system only, docs/RLS_POLICIES.md), the constraints, the runtime role's narrow
-- rights and the trigger, and the exact statements src/db.ts sends for slice 4 (run verbatim as
-- svc_auth_app with the context withSystemActor sets; test/db.test.ts checks each text is the one
-- in src/db.ts). Every row is added by this test (probe ids below) and rolled back with it, and
-- every assertion on rows is filtered to them, so it can run on a database in use (--existing).
-- The whole file is one transaction, so now() is the same everywhere in it: older rows are
-- written with explicit times.
\ir helpers.psql
select plan(28);

\set staff_a 00000000-0000-4000-8000-00000000f001
\set staff_b 00000000-0000-4000-8000-00000000f002
\set staff_gone 00000000-0000-4000-8000-00000000f003
\set ap1 00000000-0000-7000-8000-00000000f010
\set ap2 00000000-0000-7000-8000-00000000f011
\set ap3 00000000-0000-7000-8000-00000000f012
\set ap_old 00000000-0000-7000-8000-00000000f013
\set ap_solo_old 00000000-0000-7000-8000-00000000f014
\set ap_pair 00000000-0000-7000-8000-00000000f015
\set ap_lift 00000000-0000-7000-8000-00000000f016
\set ap_x 00000000-0000-7000-8000-00000000f017
\set probe_ref 00000000-0000-7000-8000-00000000f020
\set probe_block 00000000-0000-7000-8000-00000000f021
\set hash1 '1111111111111111111111111111111111111111111111111111111111111111'
\set hash1b '1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b1b'
\set hash2 '2222222222222222222222222222222222222222222222222222222222222222'
\set hash3 '3333333333333333333333333333333333333333333333333333333333333333'

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind` (as withSystemActor does) and returns its
-- rows as a JSON array, or the SQLSTATE as a JSON string (09's helper).
create function pg_temp.rows4(p_sql text, p_kind text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5], p[6], p[7], p[8], p[9];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- Shape -----------------------------------------------------------------------------------------
select ok(
  (select pg_get_userbyid(c.relowner) = 'svc_auth_owner' and c.relrowsecurity and c.relforcerowsecurity
   from pg_class c where c.oid = to_regclass('authsec.staff_approvals')),
  'staff_approvals exists in authsec, owned by svc_auth_owner, RLS enabled and forced');

select results_eq(
  $$ select attname::text collate "default", format_type(atttypid, atttypmod) collate "default",
            attnotnull
     from pg_attribute
     where attrelid = 'authsec.staff_approvals'::regclass and attnum > 0 and not attisdropped
     order by attnum $$,
  $$ values ('id', 'uuid', true), ('approval_hash', 'text', true), ('staff_id', 'uuid', true),
            ('action', 'text', true), ('ref_type', 'text', true), ('ref_id', 'uuid', true),
            ('amount_cents', 'integer', false), ('idempotency_key', 'text', true),
            ('created_at', 'timestamp with time zone', true),
            ('expires_at', 'timestamp with time zone', true),
            ('redeemed_at', 'timestamp with time zone', false), ('redeem_key', 'text', false),
            ('redeemed_with', 'integer', false), ('voided_at', 'timestamp with time zone', false) $$,
  'staff_approvals: the approval id''s hash (never the id), the approver, the bound action, ref and amount, life, redemption and voiding');

-- Indexes, read by position (indkey is an int2vector, subscripts from 0).
select is(
  (select array_agg(x order by x) from (
     select a0.attname::text || coalesce('+' || a1.attname::text, '') || ':'
       || i.indisunique::text as x
     from pg_index i
     join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
     left join pg_attribute a1 on a1.attrelid = i.indrelid and i.indnatts = 2
       and a1.attnum = i.indkey[1]
     where i.indrelid = 'authsec.staff_approvals'::regclass and not i.indisprimary
       and i.indnatts <= 2) q),
  array['approval_hash:true', 'redeem_key:false', 'ref_id:false', 'staff_id+idempotency_key:true',
        'staff_id+redeemed_at:false'],
  'staff_approvals: the id hash unique, one approval per staff member and key, indexed by staff and redemption time, by redemption key and by a lift''s block');

select is(
  (select array_agg(a0.attname::text)
   from pg_index i join pg_attribute a0 on a0.attrelid = i.indrelid and a0.attnum = i.indkey[0]
   where i.indrelid = 'authsec.staff_approvals'::regclass and i.indisprimary and i.indnatts = 1),
  array['id'], 'staff_approvals: the primary key is id alone');

-- Policies, privileges and the trigger -------------------------------------------------------------
select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'staff_approvals'
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  1, 'staff_approvals: one policy, svc_auth_app as system');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'staff_approvals'),
  1, 'no other policy on staff_approvals');

select is(
  array(select p from unnest(array['select', 'insert', 'update', 'delete', 'truncate']) p
        where has_table_privilege('svc_auth_app', 'authsec.staff_approvals', p) order by 1),
  array['insert', 'select'],
  'svc_auth_app reads and adds approvals, never deletes them, and has no table-wide update');

select is(
  array(select attname::text from pg_attribute
        where attrelid = 'authsec.staff_approvals'::regclass and attnum > 0 and not attisdropped
          and has_column_privilege('svc_auth_app', 'authsec.staff_approvals', attname, 'update')
        order by 1),
  array['redeem_key', 'redeemed_at', 'redeemed_with', 'voided_at'],
  'svc_auth_app updates only the redemption and the voiding, never the id hash (no re-key, D-088 item 3)');

select is(
  (select array_agg(t.tgname::text || ':' || (t.tgtype & 1)::text || ':' || (t.tgtype & 16)::text)
   from pg_trigger t
   where t.tgrelid = 'authsec.staff_approvals'::regclass and not t.tgisinternal
     and t.tgenabled = 'O' and (t.tgtype & 2) = 2),
  array['staff_approvals_redeemed_final:1:16'],
  'a BEFORE row trigger on UPDATE keeps a redeemed or voided approval final');

-- Probe staff records (written by the staff-records workflow's role, 0007, never the service) ----
select is(
  array[
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_roles (auth_user_id, role, email)
          values (%L, 'support', 'probe.approvals.a@heydovo.test') $q$, :'staff_a')),
    pg_temp.as_actor('svc_auth_owner', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_roles (auth_user_id, role, email)
          values (%L, 'finance', 'probe.approvals.b@heydovo.test') $q$, :'staff_b'))],
  array['ok:1', 'ok:1'], 'two probe staff records written');

-- STAFF_APPROVAL_INSERT_SQL ---------------------------------------------------------------------
select is(
  array[
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap1', :'hash1', :'staff_a', 'refund', 'order',
      :'probe_ref', '4250', 'approve:key-0001', '24']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap2', :'hash2', :'staff_b', 'lift_block', 'block',
      :'probe_block', null, 'approve:key-0002', '24']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap3', :'hash3', :'staff_gone', 'refund', 'order',
      :'probe_ref', '4250', 'approve:key-0003', '24'])],
  array[jsonb_build_array(jsonb_build_object('expires_at', now() + interval '24 hours')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '24 hours')),
        jsonb_build_array(jsonb_build_object('expires_at', now() + interval '24 hours'))],
  'STAFF_APPROVAL_INSERT_SQL adds an approval bound to its staff member, action, ref and amount, for 24 hours');

select is(
  array[
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap_x', repeat('4', 64), :'staff_a', 'refund', 'order',
      :'probe_ref', '4250', 'approve:key-0001', '24']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap_x', repeat('4', 64), :'staff_a', 'refund', 'order',
      :'probe_ref', '4250', 'approve:key-0009', '25']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap_x', repeat('4', 64), :'staff_a', 'refund', 'order',
      :'probe_ref', null, 'approve:key-0009', '24']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap_x', repeat('4', 64), :'staff_a', 'lift_block', 'block',
      :'probe_block', '100', 'approve:key-0009', '24']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap_x', repeat('4', 64), :'staff_a', 'refund', 'user',
      :'probe_ref', '100', 'approve:key-0009', '24']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, 'system', array[:'ap_x', 'not-a-hash', :'staff_a', 'refund', 'order',
      :'probe_ref', '100', 'approve:key-0009', '24'])],
  array['[]'::jsonb, to_jsonb('23514'::text), to_jsonb('23514'::text), to_jsonb('23514'::text),
        to_jsonb('23514'::text), to_jsonb('23514'::text)],
  'STAFF_APPROVAL_INSERT_SQL: a second approval under a staff member''s key adds nothing; refused: over 24 hours, a refund without an amount, a lift with one, a refund on a user, a hash that is not one');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, expires_at, redeemed_at)
          values (%L, repeat('5', 64), %L, 'refund', 'order', %L, 100, 'approve:key-0010',
            now() + interval '1 hour', now()) $q$, :'ap_x', :'staff_a', :'probe_ref')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, expires_at, redeemed_at, redeem_key, redeemed_with)
          values (%L, repeat('5', 64), %L, 'refund', 'order', %L, 100, 'approve:key-0010',
            now() + interval '1 hour', now(), 'hold:key-0010', 3) $q$, :'ap_x', :'staff_a', :'probe_ref')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, expires_at, redeemed_at, redeem_key, redeemed_with, voided_at)
          values (%L, repeat('5', 64), %L, 'refund', 'order', %L, 100, 'approve:key-0010',
            now() + interval '1 hour', now(), 'hold:key-0010', 1, now()) $q$, :'ap_x', :'staff_a', :'probe_ref')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, expires_at)
          values (%L, repeat('5', 64), %L, 'refund', 'order', %L, 1000000001, 'approve:key-0010',
            now() + interval '1 hour') $q$, :'ap_x', :'staff_a', :'probe_ref')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, expires_at)
          values (%L, repeat('5', 64), %L, 'refund', 'order', %L, 1000000000, 'approve:key-0010',
            now() + interval '1 hour') $q$, :'ap_x', :'staff_a', :'probe_ref'))],
  array['23514', '23514', '23514', '23514', 'ok:1'],
  'a redemption carries its key and count (1 or 2), all or none, and is never also voided; the amount stops at the contract''s Cents maximum');

-- STAFF_APPROVAL_BY_KEY_SQL ---------------------------------------------------------------------
select is(
  array[
    (pg_temp.rows4($sql$select a.id, a.approval_hash, a.staff_id, a.action, a.ref_type,
  a.ref_id, a.amount_cents, a.expires_at, a.redeemed_at, a.redeem_key, a.redeemed_with,
  a.voided_at, r.role as approver_role
  from authsec.staff_approvals a left join authsec.staff_roles r on r.auth_user_id = a.staff_id
  where a.staff_id = $1::uuid and a.idempotency_key = $2::text$sql$, 'system', array[:'staff_a', 'approve:key-0001']) -> 0)
      - 'expires_at',
    pg_temp.rows4($sql$select a.id, a.approval_hash, a.staff_id, a.action, a.ref_type,
  a.ref_id, a.amount_cents, a.expires_at, a.redeemed_at, a.redeem_key, a.redeemed_with,
  a.voided_at, r.role as approver_role
  from authsec.staff_approvals a left join authsec.staff_roles r on r.auth_user_id = a.staff_id
  where a.staff_id = $1::uuid and a.idempotency_key = $2::text$sql$, 'system', array[:'staff_b', 'approve:key-0001'])],
  array[jsonb_build_object('id', :'ap1', 'approval_hash', :'hash1', 'staff_id', :'staff_a',
          'action', 'refund', 'ref_type', 'order', 'ref_id', :'probe_ref', 'amount_cents', 4250,
          'redeemed_at', null, 'redeem_key', null, 'redeemed_with', null, 'voided_at', null,
          'approver_role', 'support'),
        '[]'::jsonb],
  'STAFF_APPROVAL_BY_KEY_SQL finds an approval by its staff member and key only, with their role now');

select is(
  pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ update authsec.staff_approvals set approval_hash = %L where id = %L $q$, :'hash1b', :'ap1')),
  '42501', 'svc_auth_app cannot give an approval a new id hash (no re-key, D-088 item 3)');

-- STAFF_APPROVALS_FOR_UPDATE_SQL -------------------------------------------------------------------
select is(
  (select jsonb_agg(jsonb_build_object('id', e ->> 'id', 'role', e -> 'approver_role') order by n)
   from jsonb_array_elements(pg_temp.rows4($sql$select a.id, a.approval_hash, a.staff_id, a.action, a.ref_type,
  a.ref_id, a.amount_cents, a.expires_at, a.redeemed_at, a.redeem_key, a.redeemed_with,
  a.voided_at, r.role as approver_role
  from authsec.staff_approvals a left join authsec.staff_roles r on r.auth_user_id = a.staff_id
  where a.approval_hash = any($1::text[]) order by a.id for update of a$sql$, 'system',
      array[format('{%s,%s,%s}', :'hash3', :'hash1', repeat('9', 64))])) with ordinality t(e, n)),
  jsonb_build_array(jsonb_build_object('id', :'ap1', 'role', 'support'),
                    jsonb_build_object('id', :'ap3', 'role', null)),
  'STAFF_APPROVALS_FOR_UPDATE_SQL reads the approvals by id hash in id order (one lock order), each with its approver''s role or none');

-- STAFF_APPROVALS_REDEEM_SQL ----------------------------------------------------------------------
select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
          amount_cents, idempotency_key, created_at, expires_at)
        values (%L, repeat('6', 64), %L, 'refund', 'order', %L, 100, 'approve:key-0011',
          now() - interval '25 hours', now() - interval '1 hour') $q$, :'ap_old', :'staff_a', :'probe_ref')),
  'ok:1', 'an expired probe approval written');

select is(
  array[
    pg_temp.rows4($sql$update authsec.staff_approvals set redeemed_at = now(),
  redeem_key = $2::text, redeemed_with = $3::int
  where id = any($1::uuid[]) and redeemed_at is null and voided_at is null
    and expires_at > now()
  returning id$sql$, 'system', array[format('{%s,%s}', :'ap1', :'ap_old'), 'hold:key-0001', '1']),
    pg_temp.rows4($sql$update authsec.staff_approvals set redeemed_at = now(),
  redeem_key = $2::text, redeemed_with = $3::int
  where id = any($1::uuid[]) and redeemed_at is null and voided_at is null
    and expires_at > now()
  returning id$sql$, 'system', array[format('{%s}', :'ap1'), 'hold:key-0002', '1'])],
  array[jsonb_build_array(jsonb_build_object('id', :'ap1')), '[]'::jsonb],
  'STAFF_APPROVALS_REDEEM_SQL redeems live approvals once, never an expired one');

select is(
  (select jsonb_build_object('hash', approval_hash, 'key', redeem_key, 'with', redeemed_with,
     'at', redeemed_at = now())
   from authsec.staff_approvals where id = :'ap1'),
  jsonb_build_object('hash', :'hash1', 'key', 'hold:key-0001', 'with', 1, 'at', true),
  'the redemption records its key and how many approvals it used');

select is(
  array[
    pg_temp.rows4($sql$select approval_hash from authsec.staff_approvals
  where redeem_key = $1::text and (action = 'lift_block') = $2::boolean$sql$, 'system', array['hold:key-0001', 'false']),
    pg_temp.rows4($sql$select approval_hash from authsec.staff_approvals
  where redeem_key = $1::text and (action = 'lift_block') = $2::boolean$sql$, 'system', array['hold:key-0001', 'true']),
    pg_temp.rows4($sql$select approval_hash from authsec.staff_approvals
  where redeem_key = $1::text and (action = 'lift_block') = $2::boolean$sql$, 'system', array['hold:key-9999', 'false'])],
  array[jsonb_build_array(jsonb_build_object('approval_hash', :'hash1')), '[]'::jsonb, '[]'::jsonb],
  'STAFF_APPROVALS_BY_REDEEM_KEY_SQL finds the ids a key already redeemed, the wallet''s or a lift''s');

-- The trigger and the narrow rights -------------------------------------------------------------
select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set redeem_key = 'hold:key-9999' where id = %L $q$, :'ap1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set redeemed_at = null, redeem_key = null,
            redeemed_with = null where id = %L $q$, :'ap1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set redeem_key = 'hold:key-9999', redeemed_at = now(),
            redeemed_with = 1 where id = %L $q$, :'ap3'))],
  array['P0001', 'P0001', 'ok:1'],
  'a redeemed approval is final (not changed, not un-redeemed) whatever the grants; an open one can be redeemed');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set amount_cents = 1 where id = %L $q$, :'ap3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set staff_id = %L where id = %L $q$, :'staff_b', :'ap3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set expires_at = now() + interval '1 hour' where id = %L $q$, :'ap3')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ delete from authsec.staff_approvals where id = %L $q$, :'ap3'))],
  array['42501', '42501', '42501', '42501'],
  'svc_auth_app cannot change what an approval is bound to, who made it or its life, nor delete one');

-- STAFF_SOLO_SQL ----------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, created_at, expires_at, redeemed_at, redeem_key, redeemed_with)
          values (%L, repeat('7', 64), %L, 'refund', 'order', %L, 9000, 'approve:key-0012',
            now() - interval '30 hours', now() - interval '7 hours', now() - interval '25 hours',
            'hold:key-0012', 1) $q$, :'ap_solo_old', :'staff_a', :'probe_ref')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            amount_cents, idempotency_key, expires_at, redeemed_at, redeem_key, redeemed_with)
          values (%L, repeat('8', 64), %L, 'refund', 'booking', %L, 15000, 'approve:key-0013',
            now() + interval '1 hour', now(), 'hold:key-0013', 2) $q$, :'ap_pair', :'staff_a', :'probe_ref')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.staff_approvals (id, approval_hash, staff_id, action, ref_type, ref_id,
            idempotency_key, expires_at, redeemed_at, redeem_key, redeemed_with)
          values (%L, repeat('a', 64), %L, 'lift_block', 'block', %L, 'approve:key-0014',
            now() + interval '1 hour', now(), 'lift:key-0014', 1) $q$, :'ap_lift', :'staff_a', :'probe_block'))],
  array['ok:1', 'ok:1', 'ok:1'],
  'probe redemptions written: a solo refund 25 hours ago, a two-person refund and a solo lift now');

select is(
  array[
    pg_temp.rows4($sql$select coalesce(sum(amount_cents), 0)::int as solo
  from authsec.staff_approvals
  where staff_id = $1::uuid and action = 'refund' and redeemed_with = 1
    and redeemed_at > now() - make_interval(hours => $2::int)$sql$, 'system', array[:'staff_a', '24']),
    pg_temp.rows4($sql$select coalesce(sum(amount_cents), 0)::int as solo
  from authsec.staff_approvals
  where staff_id = $1::uuid and action = 'refund' and redeemed_with = 1
    and redeemed_at > now() - make_interval(hours => $2::int)$sql$, 'system', array[:'staff_a', '48']),
    pg_temp.rows4($sql$select coalesce(sum(amount_cents), 0)::int as solo
  from authsec.staff_approvals
  where staff_id = $1::uuid and action = 'refund' and redeemed_with = 1
    and redeemed_at > now() - make_interval(hours => $2::int)$sql$, 'system', array[:'staff_b', '24'])],
  array['[{"solo": 4250}]', '[{"solo": 13250}]', '[{"solo": 0}]']::jsonb[],
  'STAFF_SOLO_SQL sums the refunds a staff member approved alone in the window, never a two-person one or a lift');

-- RLS without the system context ----------------------------------------------------------------
select is(
  array[
    pg_temp.rows4($sql$select a.id, a.approval_hash, a.staff_id, a.action, a.ref_type,
  a.ref_id, a.amount_cents, a.expires_at, a.redeemed_at, a.redeem_key, a.redeemed_with,
  a.voided_at, r.role as approver_role
  from authsec.staff_approvals a left join authsec.staff_roles r on r.auth_user_id = a.staff_id
  where a.staff_id = $1::uuid and a.idempotency_key = $2::text$sql$, 'user', array[:'staff_a', 'approve:key-0001']),
    pg_temp.rows4($sql$insert into authsec.staff_approvals (id, approval_hash,
  staff_id, action, ref_type, ref_id, amount_cents, idempotency_key, expires_at)
  values ($1::uuid, $2::text, $3::uuid, $4::text, $5::text, $6::uuid, $7::int, $8::text,
    now() + make_interval(hours => $9::int))
  on conflict (staff_id, idempotency_key) do nothing
  returning expires_at$sql$, '', array[:'ap_x', repeat('b', 64), :'staff_a', 'refund', 'order',
      :'probe_ref', '100', 'approve:key-0015', '24']),
    pg_temp.rows4($sql$update authsec.staff_approvals set redeemed_at = now(),
  redeem_key = $2::text, redeemed_with = $3::int
  where id = any($1::uuid[]) and redeemed_at is null and voided_at is null
    and expires_at > now()
  returning id$sql$, 'user', array[format('{%s}', :'ap2'), 'hold:key-0016', '1'])],
  array['[]'::jsonb, to_jsonb('42501'::text), '[]'::jsonb],
  'without actor kind system svc_auth_app sees, adds and redeems no approval');

select ok(
  (select redeemed_at is null from authsec.staff_approvals where id = :'ap2'),
  'the approval tried without the system context is still open');

-- STAFF_LIFT_APPROVALS_VOID_SQL (review fix 5) -----------------------------------------------------
select is(
  array[
    pg_temp.rows4($sql$update authsec.staff_approvals set voided_at = now()
  where action = 'lift_block' and ref_id = any($1::uuid[]) and redeemed_at is null
    and voided_at is null
  returning id$sql$, 'system', array[format('{%s,%s}', :'probe_block', :'probe_ref')]),
    pg_temp.rows4($sql$update authsec.staff_approvals set voided_at = now()
  where action = 'lift_block' and ref_id = any($1::uuid[]) and redeemed_at is null
    and voided_at is null
  returning id$sql$, 'system', array[format('{%s}', :'probe_block')])],
  array[jsonb_build_array(jsonb_build_object('id', :'ap2')), '[]'::jsonb],
  'STAFF_LIFT_APPROVALS_VOID_SQL voids only open lift approvals of the blocks, once (never a redeemed one or a refund on the same id)');

select is(
  array[
    pg_temp.rows4($sql$update authsec.staff_approvals set redeemed_at = now(),
  redeem_key = $2::text, redeemed_with = $3::int
  where id = any($1::uuid[]) and redeemed_at is null and voided_at is null
    and expires_at > now()
  returning id$sql$, 'system', array[format('{%s}', :'ap2'), 'lift:key-0017', '1']),
    to_jsonb(pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.staff_approvals set voided_at = null where id = %L $q$, :'ap2')))],
  array['[]'::jsonb, to_jsonb('P0001'::text)],
  'a voided approval is never redeemed, and stays voided whatever the grants');

select * from finish();
rollback;
