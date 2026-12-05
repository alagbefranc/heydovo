-- auth-security-service: a resumed setup's ticket (migration 0034; D-147). The column and its
-- rights, PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL and PASSKEY_TICKET_FIND_SQL verbatim (an email-only
-- ticket waits; a plain setup ticket does not), and the policy unchanged.
\ir helpers.psql

select plan(4);

\set u1 00000000-0000-4000-8000-00000000a341
\set s1 00000000-0000-7000-8000-00000000a351
\set k1 00000000-0000-7000-8000-00000000a361
\set k2 00000000-0000-7000-8000-00000000a362

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows34(p_sql text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]''::jsonb) from q', p_sql)
      into out using p[1], p[2], p[3], p[4], p[5];
  exception when others then
    out := to_jsonb(sqlstate);
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- Runs a statement with no rows to answer (an insert): `ok:<rows>` or the SQLSTATE.
create function pg_temp.run34(p_sql text, p text[]) returns text
language plpgsql as $$
declare
  n bigint;
  outcome text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    execute p_sql using p[1], p[2], p[3], p[4], p[5];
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

select is(
  (select format_type(a.atttypid, a.atttypmod) || ':' || a.attnotnull::text || ':'
      || pg_get_expr(d.adbin, d.adrelid)
   from pg_attribute a join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
   where a.attrelid = 'authsec.passkey_tickets'::regclass and a.attname = 'email_only'),
  'boolean:true:false',
  'passkey_tickets.email_only: boolean, required, false by default');

select is(
  array[
    has_column_privilege('svc_auth_app', 'authsec.passkey_tickets', 'email_only', 'insert'),
    has_column_privilege('svc_auth_app', 'authsec.passkey_tickets', 'email_only', 'update')],
  array[true, false],
  'svc_auth_app sets email_only only when it makes the ticket');

select is(
  array[
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at)
          values (%L, repeat('5', 64), %L, 'setup', now() + interval '1 hour') $q$, :'s1', :'u1')),
    pg_temp.run34($sql$insert into authsec.passkey_tickets
      (id, user_id, setup_link_id, token_hash, expires_at, email_only)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, true)$sql$,
      array[:'k1', :'u1', :'s1', repeat('3', 64), (now() + interval '5 minutes')::text]),
    pg_temp.run34($sql$insert into authsec.passkey_tickets
      (id, user_id, setup_link_id, token_hash, expires_at)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz)$sql$,
      array[:'k2', :'u1', :'s1', repeat('4', 64), (now() + interval '5 minutes')::text]),
    (pg_temp.rows34($sql$select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text$sql$, array[repeat('3', 64)]) -> 0 ->> 'waits'),
    (pg_temp.rows34($sql$select t.id, t.user_id, t.expires_at, t.used_at, t.email_used_at,
      l.purpose = 'factor' or t.email_only as waits, t.email_only
    from authsec.passkey_tickets t join authsec.secure_links l on l.id = t.setup_link_id
    where t.token_hash = $1::text$sql$, array[repeat('4', 64)]) -> 0 ->> 'waits'),
    pg_temp.try_as('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ update authsec.passkey_tickets set email_only = false where id = %L $q$, :'k1'))],
  array['ok:1', 'ok:1', 'ok:1', 'true', 'false', '42501'],
  'PASSKEY_TICKET_INSERT_EMAIL_ONLY_SQL makes an email-only ticket, which PASSKEY_TICKET_FIND_SQL reads as waiting; a plain setup ticket does not wait; email_only never changes');

select is(
  (select count(*)::int from pg_policies p
   where p.schemaname = 'authsec' and p.tablename = 'passkey_tickets'
     and 'svc_auth_app' = any(p.roles)),
  1, 'passkey_tickets keeps its one policy for svc_auth_app');

select * from finish();
rollback;
