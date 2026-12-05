-- auth-security-service step 6 slice 6 part 3b-1: the setup page's email and its confirm link
-- (migration 0016; D-079, D-081 C8, C15, D-094 item 3, D-096 items 1, 2 and 7). The new columns and
-- their rights, the email_confirm purpose's limits, the ticket's two final uses, the email's
-- confirm link (its own person's, one factor per link), confirmation only through a used link, the
-- policies' shape, other actors refused, and every new statement of src/db.ts verbatim.
\ir helpers.psql

select plan(15);

\set u1 00000000-0000-4000-8000-00000000a161
\set u2 00000000-0000-4000-8000-00000000a162
\set s1 00000000-0000-7000-8000-00000000a171
\set k1 00000000-0000-7000-8000-00000000a172
\set k2 00000000-0000-7000-8000-00000000a173
\set c1 00000000-0000-7000-8000-00000000a181
\set c2 00000000-0000-7000-8000-00000000a182
\set c3 00000000-0000-7000-8000-00000000a183
\set e1 00000000-0000-7000-8000-00000000a191
\set e2 00000000-0000-7000-8000-00000000a192
\set f1 00000000-0000-7000-8000-00000000a1a1
\set f2 00000000-0000-7000-8000-00000000a1a2

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows16(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5], p[6];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- Runs a statement with no rows to answer (an insert): `ok:<rows>` or the SQLSTATE.
create function pg_temp.run16(p_sql text, p text[]) returns text
language plpgsql as $$
declare
  n bigint;
  outcome text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute p_sql using p[1], p[2], p[3], p[4], p[5], p[6];
    get diagnostics n = row_count;
    outcome := 'ok:' || n;
  exception when others then
    outcome := sqlstate;
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return outcome;
end
$$;

-- The columns and their rights ----------------------------------------------------------------------
select is(
  array[
    (select format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text from pg_attribute a
     where a.attrelid = 'authsec.passkey_tickets'::regclass and a.attname = 'email_used_at'),
    (select format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text from pg_attribute a
     where a.attrelid = 'authsec.email_factors'::regclass and a.attname = 'confirm_link_id')],
  array['timestamp with time zone:false', 'uuid:false'],
  'passkey_tickets.email_used_at and email_factors.confirm_link_id');

select is(
  array[
    has_column_privilege('svc_auth_app', 'authsec.passkey_tickets', 'email_used_at', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.email_factors', 'confirm_link_id', 'update'),
    has_column_privilege('svc_auth_app', 'authsec.email_factors', 'confirm_link_id', 'insert'),
    has_table_privilege('svc_auth_app', 'authsec.email_factors', 'delete')],
  array[true, false, true, false],
  'svc_auth_app sets a ticket''s email use; an email''s link is set once; no email is deleted');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename in ('secure_links', 'passkey_tickets', 'email_factors')
     and p.cmd = 'ALL' and p.permissive = 'PERMISSIVE' and p.roles = array['svc_auth_app']::name[]
     and p.qual like '%actor_kind()%''system''%' and p.with_check like '%actor_kind()%''system''%'),
  3, 'secure_links, passkey_tickets and email_factors keep one policy each, svc_auth_app as system');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename in ('secure_links', 'passkey_tickets', 'email_factors')
     and 'svc_auth_app' = any(p.roles)),
  3, 'and no other policy for svc_auth_app on them');

-- The email_confirm link ------------------------------------------------------------------------------
select is(
  array[
    pg_temp.rows16($sql$insert into authsec.secure_links
      (id, token_hash, user_id, purpose, expires_at)
    values ($1::uuid, $2::text, $3::uuid, 'email_confirm', now() + make_interval(mins => $4::int))
    returning expires_at$sql$, array[:'c1', repeat('c', 64), :'u1', '1440']) -> 0 ->> 'expires_at' is not null,
    pg_temp.rows16($sql$insert into authsec.secure_links
      (id, token_hash, user_id, purpose, expires_at)
    values ($1::uuid, $2::text, $3::uuid, 'email_confirm', now() + make_interval(mins => $4::int))
    returning expires_at$sql$, array[:'c3', repeat('e', 64), :'u1', '1441']) = to_jsonb('23514'::text),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at, issued_by, idempotency_key)
          values (gen_random_uuid(), repeat('d', 64), %L, 'email_confirm', now() + interval '1 hour', 'agent-orchestrator', 'email-confirm:1') $q$, :'u1')) = '23514',
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at, otp_required)
          values (gen_random_uuid(), repeat('d', 64), %L, 'email_confirm', now() + interval '1 hour', true) $q$, :'u1')) = '23514',
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (gen_random_uuid(), repeat('d', 64), %L, 'email_konfirm', now() + interval '1 hour') $q$, :'u1')) = '23514',
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}',
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (gen_random_uuid(), repeat('d', 64), null, 'email_confirm', now() + interval '1 hour') $q$) = '23502'],
  array[true, true, true, true, true, true],
  'EMAIL_CONFIRM_LINK_INSERT_SQL makes a 24-hour email_confirm link; no longer, never with an issuer, a code or no person (the 0006 not null), no unknown purpose');

-- A second person's live link, and an expired one of u1 (made 2 days ago, so within the 24 hours).
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (%L, repeat('f', 64), %L, 'email_confirm', now() + interval '1 hour') $q$, :'c2', :'u2')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, created_at, expires_at)
          values (%L, repeat('a', 64), %L, 'email_confirm', now() - interval '2 days', now() - interval '1 day') $q$, :'c3', :'u1'))],
  array['ok:1', 'ok:1'],
  'links for the tests below');

-- The ticket's two uses --------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (%L, repeat('5', 64), %L, 'setup', now() + interval '1 hour') $q$, :'s1', :'u1')),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkey_tickets (id, user_id, setup_link_id, token_hash, expires_at)
          values (%L, %L, %L, repeat('6', 64), now() + interval '5 minutes') $q$, :'k1', :'u1', :'s1')),
    (pg_temp.rows16($sql$update authsec.passkey_tickets set email_used_at = now()
    where id = $1::uuid and email_used_at is null and expires_at > now()
    returning user_id$sql$, array[:'k1']) -> 0 ->> 'user_id'),
    pg_temp.rows16($sql$update authsec.passkey_tickets set email_used_at = now()
    where id = $1::uuid and email_used_at is null and expires_at > now()
    returning user_id$sql$, array[:'k1'])::text,
    (pg_temp.rows16($sql$update authsec.passkey_tickets set used_at = now()
    where id = $1::uuid and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'k1']) -> 0 ->> 'user_id'),
    ((pg_temp.rows16($sql$select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text$sql$, array[repeat('6', 64)]) -> 0 ->> 'email_used_at') is not null)::text],
  array['ok:1', 'ok:1', :'u1', '[]', :'u1', 'true'],
  'EMAIL_TICKET_USE_SQL uses a ticket''s email once, apart from its passkey use; PASSKEY_TICKET_FIND_SQL reads both');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkey_tickets set email_used_at = now() + interval '1 second' where id = %L $q$, :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkey_tickets set email_used_at = null where id = %L $q$, :'k1')),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkey_tickets set used_at = null where id = %L $q$, :'k1'))],
  array['P0001', 'P0001', 'P0001'],
  'each use of a ticket is final (the trigger)');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.passkey_tickets (id, user_id, setup_link_id, token_hash, expires_at)
          values (%L, %L, %L, repeat('7', 64), now() + interval '5 minutes') $q$, :'k2', :'u1', :'s1')),
    (pg_temp.rows16($sql$update authsec.passkey_tickets set used_at = now()
    where id = $1::uuid and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'k2']) -> 0 ->> 'user_id'),
    (pg_temp.rows16($sql$update authsec.passkey_tickets
    set used_at = coalesce(used_at, now()), email_used_at = coalesce(email_used_at, now())
    where user_id = $1::uuid and (used_at is null or email_used_at is null) and expires_at > now()
    returning id$sql$, array[:'u1']) -> 0 ->> 'id'),
    pg_temp.rows16($sql$update authsec.passkey_tickets set email_used_at = now()
    where id = $1::uuid and email_used_at is null and expires_at > now()
    returning user_id$sql$, array[:'k2'])::text,
    pg_temp.rows16($sql$update authsec.passkey_tickets
    set used_at = coalesce(used_at, now()), email_used_at = coalesce(email_used_at, now())
    where user_id = $1::uuid and (used_at is null or email_used_at is null) and expires_at > now()
    returning id$sql$, array[:'u1'])::text],
  array['ok:1', :'u1', :'k2', '[]', '[]'],
  'a freeze (PASSKEY_TICKETS_VOID_SQL) voids a ticket''s remaining email use after its passkey was registered');

-- The email and its confirm link -------------------------------------------------------------------------
select is(
  array[
    pg_temp.run16($sql$insert into authsec.email_factors
      (id, user_id, address_hash, key_version, confirm_link_id)
    values ($1::uuid, $2::uuid, $3::text, $4::smallint, $5::uuid)$sql$, array[:'e1', :'u1', repeat('1', 64), '2', :'c1']),
    pg_temp.run16($sql$insert into authsec.factor_state
      (id, user_id, kind, email_factor_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'email', $3::uuid, null, case when $4::boolean then now() end)$sql$, array[:'f1', :'u1', :'e1', 'false']),
    pg_temp.rows16($sql$select id, confirmed_at, confirm_link_id from authsec.email_factors
    where user_id = $1::uuid and removed_at is null
    for update$sql$, array[:'u1'])::text,
    ((pg_temp.rows16($sql$select l.id as link_id, l.user_id, l.expires_at, l.used_at,
      e.id as factor_id, e.confirmed_at, e.removed_at, f.cancelled_at
    from authsec.secure_links l
    join authsec.email_factors e on e.confirm_link_id = l.id and e.user_id = l.user_id
    join authsec.factor_state f on f.email_factor_id = e.id and f.user_id = e.user_id
    where l.token_hash = $1::text and l.purpose = 'email_confirm'$sql$, array[repeat('c', 64)]) -> 0) - 'expires_at')::text],
  array['ok:1', 'ok:1',
    jsonb_build_array(jsonb_build_object('id', :'e1', 'confirmed_at', null, 'confirm_link_id', :'c1'))::text,
    jsonb_build_object('link_id', :'c1', 'user_id', :'u1', 'used_at', null, 'factor_id', :'e1',
      'confirmed_at', null, 'removed_at', null, 'cancelled_at', null)::text],
  'EMAIL_FACTOR_INSERT_SQL and EMAIL_FACTOR_STATE_INSERT_SQL add a waiting email; EMAIL_CURRENT_SQL and EMAIL_CONFIRM_FIND_SQL read it');

select is(
  array[
    pg_temp.run16($sql$insert into authsec.email_factors
      (id, user_id, address_hash, key_version, confirm_link_id)
    values ($1::uuid, $2::uuid, $3::text, $4::smallint, $5::uuid)$sql$, array[gen_random_uuid()::text, :'u2', repeat('2', 64), '1', :'c3']),
    pg_temp.run16($sql$insert into authsec.email_factors
      (id, user_id, address_hash, key_version, confirm_link_id)
    values ($1::uuid, $2::uuid, $3::text, $4::smallint, $5::uuid)$sql$, array[gen_random_uuid()::text, :'u2', repeat('2', 64), '1', :'c1'])],
  array['23503', '23505'],
  'a confirm link is its own person''s (another''s is refused) and serves one email');

select is(
  array[
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set confirmed_at = now() where id = %L $q$, :'e1')),
    pg_temp.rows16($sql$update authsec.email_factors set confirmed_at = now()
    where id = $1::uuid and confirm_link_id = $2::uuid
      and confirmed_at is null and removed_at is null
    returning id$sql$, array[:'e1', :'c1']) #>> '{}',
    (pg_temp.rows16($sql$update authsec.secure_links set used_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'c1']) -> 0 ->> 'user_id'),
    pg_temp.rows16($sql$update authsec.secure_links set used_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'c1'])::text,
    (pg_temp.rows16($sql$update authsec.email_factors set confirmed_at = now()
    where id = $1::uuid and confirm_link_id = $2::uuid
      and confirmed_at is null and removed_at is null
    returning id$sql$, array[:'e1', :'c1']) -> 0 ->> 'id'),
    (pg_temp.rows16($sql$update authsec.factor_state
    set counts_from = case when waits_from is null then now() end
    where email_factor_id = $1::uuid and cancelled_at is null and counts_from is null
    returning id$sql$, array[:'e1']) -> 0 ->> 'id'),
    pg_temp.rows16($sql$update authsec.factor_state
    set counts_from = case when waits_from is null then now() end
    where email_factor_id = $1::uuid and cancelled_at is null and counts_from is null
    returning id$sql$, array[:'e1'])::text,
    (pg_temp.rows16($sql$select e.id, e.address_hash, e.key_version from authsec.email_factors e
    join authsec.factor_state f on f.email_factor_id = e.id
    where e.user_id = $1::uuid and e.confirmed_at is not null and e.removed_at is null
      and f.user_id = e.user_id and f.cancelled_at is null and ((f.counts_from is not null and f.counts_from <= now())
      or (f.waits_from is not null and now() - f.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = f.user_id and p.reset_required_at is not null
            and p.reset_required_at - f.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, f.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = f.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours')))
      and not exists (select 1 from authsec.email_factors ne
        join authsec.factor_state nf on nf.email_factor_id = ne.id
        where ne.user_id = e.user_id and (ne.created_at, ne.id) > (e.created_at, e.id)
          and ne.confirmed_at is not null and ne.removed_at is null and nf.user_id = ne.user_id
          and nf.cancelled_at is null and ((nf.counts_from is not null and nf.counts_from <= now())
      or (nf.waits_from is not null and now() - nf.waits_from - (
        select coalesce(sum(greatest(least(b.lifted_at, b.until, now())
          - greatest(b.set_at, nf.waits_from), interval '0')), interval '0')
        from authsec.blocks b where b.subject_type = 'user' and b.subject_id = nf.user_id::text
          and b.kind in ('sim_change', 'locked', 'reset_required')) >= interval '72 hours'
        and not exists (select 1 from authsec.pins p
          where p.user_id = nf.user_id and p.reset_required_at is not null
            and p.reset_required_at - nf.waits_from - (
            select coalesce(sum(greatest(least(b.lifted_at, b.until, p.reset_required_at)
              - greatest(b.set_at, nf.waits_from), interval '0')), interval '0')
            from authsec.blocks b where b.subject_type = 'user' and b.subject_id = nf.user_id::text
              and b.kind in ('sim_change', 'locked', 'reset_required')) < interval '72 hours'))))
    order by e.created_at desc, e.id desc
    limit 1$sql$, array[:'u1']) -> 0 ->> 'id')],
  array['P0001', 'P0001', :'u1', '[]', :'e1', :'f1', '[]', :'e1'],
  'confirmed only once its link is used (the trigger); EMAIL_CONFIRM_LINK_USE_SQL uses it once; EMAIL_CONFIRM_SQL and EMAIL_COUNTS_NOW_SQL make it count');

select is(
  array[
    pg_temp.rows16($sql$update authsec.secure_links set used_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null and expires_at > now()
    returning user_id$sql$, array[:'c3'])::text,
    pg_temp.rows16($sql$update authsec.email_factors set removed_at = now()
    where id = $1::uuid and confirmed_at is null and removed_at is null
    returning id$sql$, array[:'e1'])::text,
    pg_temp.rows16($sql$update authsec.secure_links set used_at = now(), voided_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null
    returning id$sql$, array[:'c1'])::text,
    pg_temp.rows16($sql$update authsec.secure_links set used_at = now(), voided_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null
    returning id$sql$, array[:'s1'])::text],
  array['[]', '[]', '[]', '[]'],
  'an expired link is not used; a confirmed email is never removed as unconfirmed; a used link or another purpose is not voided');

-- u2: a waiting email replaced, and a voided link that can never confirm it.
select is(
  array[
    pg_temp.run16($sql$insert into authsec.email_factors
      (id, user_id, address_hash, key_version, confirm_link_id)
    values ($1::uuid, $2::uuid, $3::text, $4::smallint, $5::uuid)$sql$, array[:'e2', :'u2', repeat('3', 64), '1', :'c2']),
    pg_temp.run16($sql$insert into authsec.factor_state
      (id, user_id, kind, email_factor_id, counts_from, waits_from)
    values ($1::uuid, $2::uuid, 'email', $3::uuid, null, case when $4::boolean then now() end)$sql$, array[:'f2', :'u2', :'e2', 'false']),
    (pg_temp.rows16($sql$update authsec.secure_links set used_at = now(), voided_at = now()
    where id = $1::uuid and purpose = 'email_confirm' and used_at is null
    returning id$sql$, array[:'c2']) -> 0 ->> 'id'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.email_factors set confirmed_at = now() where id = %L $q$, :'e2')),
    (pg_temp.rows16($sql$update authsec.email_factors set removed_at = now()
    where id = $1::uuid and confirmed_at is null and removed_at is null
    returning id$sql$, array[:'e2']) -> 0 ->> 'id'),
    (pg_temp.rows16($sql$update authsec.factor_state
    set cancelled_at = now(), cancelled_by = 'replaced'
    where email_factor_id = $1::uuid and cancelled_at is null
    returning id$sql$, array[:'e2']) -> 0 ->> 'id'),
    pg_temp.rows16($sql$update authsec.factor_state
    set cancelled_at = now(), cancelled_by = 'replaced'
    where email_factor_id = $1::uuid and cancelled_at is null
    returning id$sql$, array[:'e2'])::text,
    pg_temp.rows16($sql$select id, confirmed_at, confirm_link_id from authsec.email_factors
    where user_id = $1::uuid and removed_at is null
    for update$sql$, array[:'u2'])::text],
  array['ok:1', 'ok:1', :'c2', 'P0001', :'e2', :'f2', '[]', '[]'],
  'a voided link never confirms; EMAIL_REMOVE_UNCONFIRMED_SQL, EMAIL_FACTOR_CANCEL_SQL and EMAIL_CONFIRM_LINK_VOID_SQL replace a waiting email');

-- Other actors ---------------------------------------------------------------------------------------------
select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select email_used_at from authsec.passkey_tickets'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "user"}', 'select confirm_link_id from authsec.email_factors'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "user"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (gen_random_uuid(), repeat('8', 64), %L, 'email_confirm', now() + interval '1 hour') $q$, :'u2')),
    pg_temp.as_actor('svc_notify_app', '{"actor_kind": "system"}', 'select confirm_link_id from authsec.email_factors'),
    pg_temp.as_actor('svc_user_app', '{"actor_kind": "system"}', 'select purpose from authsec.secure_links'),
    pg_temp.as_actor('svc_user_app', '{"actor_kind": "system"}', 'select email_used_at from authsec.passkey_tickets')],
  array['ok:0', 'ok:0', '42501', '42501', '42501', '42501'],
  'actor kind user sees and adds nothing; notification-service''s and user-service''s roles read nothing');

select * from finish();
rollback;
