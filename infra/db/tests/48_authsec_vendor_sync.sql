-- auth-security-service: the inbox consumer of vendor-service's events (src/vendor-sync.ts, D-197).
-- No migration: the statements src/db.ts sends, run verbatim as svc_auth_app with actor kind system
-- (test/db.test.ts checks each text is the one in src/db.ts): each event recorded once
-- (EVENT_RECORD_SQL), the status cache read and saved, a member's index row written only from a
-- newer event (a new staff id starts with no locations), an inactive member's row removed unless
-- newer, and every row of a vendor removed (a rejected or closed vendor). Also: none of them works
-- without the system context. Every row is a probe row, rolled back with the test.
\ir helpers.psql

select plan(14);

\set u1 00000000-0000-4000-8000-00000000d471
\set u2 00000000-0000-4000-8000-00000000d472
\set v1 00000000-0000-7000-8000-00000000d481
\set v2 00000000-0000-7000-8000-00000000d482
\set s1 00000000-0000-7000-8000-00000000d491
\set s2 00000000-0000-7000-8000-00000000d492
\set s3 00000000-0000-7000-8000-00000000d493
\set e1 00000000-0000-7000-8000-00000000d4a1
\set e2 00000000-0000-7000-8000-00000000d4a2
\set l1 00000000-0000-7000-8000-00000000d4b1

-- Runs `p_sql` as svc_auth_app with actor kind `p_kind`: its rows as JSON, or the SQLSTATE.
create function pg_temp.rows47(p_sql text, p_kind text, p text[]) returns jsonb
language plpgsql as $$
declare
  out jsonb;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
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

-- Runs a statement that answers no rows: `ok:<rows>` or the SQLSTATE.
create function pg_temp.run47(p_sql text, p_kind text, p text[]) returns text
language plpgsql as $$
declare
  n bigint;
  outcome text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', coalesce(p_kind, ''), true);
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

-- The index row of (sign-in, vendor) as "staff:role:locations:synced", read as the system actor.
create function pg_temp.member47(u uuid, v uuid) returns text language sql as $$
  select q ->> 'm' from jsonb_array_elements(pg_temp.rows47(
    $q$select staff_id || ':' || role || ':' || location_ids::text || ':'
         || to_char(synced_at at time zone 'UTC', 'HH24:MI') as m
       from authsec.vendor_staff_index where auth_user_id = $1::uuid and vendor_id = $2::uuid$q$,
    'system', array[u::text, v::text])) q
$$;

-- How many index rows a vendor has, read as the system actor.
create function pg_temp.count47(v uuid) returns text language sql as $$
  select pg_temp.rows47(
    'select count(*) as n from authsec.vendor_staff_index where vendor_id = $1::uuid',
    'system', array[v::text]) -> 0 ->> 'n'
$$;

-- EVENT_RECORD_SQL: the first time answers the id, a replay nothing.
select is(
  array[
    pg_temp.rows47($sql$insert into authsec.processed_events (event_id) values ($1::uuid)
  on conflict (event_id) do nothing returning event_id$sql$, 'system', array[:'e1']),
    pg_temp.rows47($sql$insert into authsec.processed_events (event_id) values ($1::uuid)
  on conflict (event_id) do nothing returning event_id$sql$, 'system', array[:'e1'])],
  array[jsonb_build_array(jsonb_build_object('event_id', :'e1')), '[]'::jsonb],
  'EVENT_RECORD_SQL records an event once; a replay answers nothing');

-- VENDOR_STATUS_SAVE_SQL then VENDOR_STATUS_ROW_SQL; a second save replaces the row.
select is(
  array[
    pg_temp.run47($sql$insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
  values ($1::uuid, $2::text, $3::timestamptz, $4::uuid)
  on conflict (vendor_id) do update set status = excluded.status, status_at = excluded.status_at,
    event_id = excluded.event_id$sql$, 'system', array[:'v1', 'applied', '2026-12-08T10:00:00Z', :'e1']),
    pg_temp.run47($sql$insert into authsec.vendor_status_cache (vendor_id, status, status_at, event_id)
  values ($1::uuid, $2::text, $3::timestamptz, $4::uuid)
  on conflict (vendor_id) do update set status = excluded.status, status_at = excluded.status_at,
    event_id = excluded.event_id$sql$, 'system', array[:'v1', 'under_review', '2026-12-08T11:00:00Z', :'e2'])],
  array['ok:1', 'ok:1'],
  'VENDOR_STATUS_SAVE_SQL inserts, then replaces');

select is(
  pg_temp.rows47($sql$select vendor_id, status, status_at, event_id
  from authsec.vendor_status_cache where vendor_id = $1::uuid$sql$, 'system', array[:'v1'])
    -> 0 ->> 'status',
  'under_review',
  'VENDOR_STATUS_ROW_SQL reads the saved row');

-- VENDOR_STAFF_SYNC_SQL: a first row, then an older event changes nothing, a newer one does.
select is(
  pg_temp.run47($sql$insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at$sql$, 'system', array[:'u1', :'v1', :'s1', 'owner', '2026-12-08T10:00:00Z']),
  'ok:1',
  'VENDOR_STAFF_SYNC_SQL writes a new member as owner');

-- Locations come only from vendor-service's sync elsewhere; set one to see it kept or reset.
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ update authsec.vendor_staff_index set location_ids = array[%L]::uuid[]
      where auth_user_id = %L and vendor_id = %L $q$, :'l1', :'u1', :'v1')) as seeded \gset

select is(
  array[
    pg_temp.run47($sql$insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at$sql$, 'system', array[:'u1', :'v1', :'s1', 'staff', '2026-12-08T09:00:00Z']),
    pg_temp.run47($sql$insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at$sql$, 'system', array[:'u1', :'v1', :'s1', 'owner', '2026-12-08T10:00:00Z'])],
  array['ok:0', 'ok:0'],
  'an older event, or the same one again, changes nothing');
select is(pg_temp.member47(:'u1', :'v1'), :'s1' || ':owner:{' || :'l1' || '}:10:00',
  'the row is as the newest event left it, its locations kept');

select is(
  pg_temp.run47($sql$insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at$sql$, 'system', array[:'u1', :'v1', :'s1', 'manager', '2026-12-08T11:00:00Z']),
  'ok:1',
  'a newer event changes the role');
select is(pg_temp.member47(:'u1', :'v1'), :'s1' || ':manager:{' || :'l1' || '}:11:00',
  'the same staff id keeps its locations');

select is(
  pg_temp.run47($sql$insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at$sql$, 'system', array[:'u1', :'v1', :'s2', 'owner', '2026-12-08T12:00:00Z'])
    || ':' || pg_temp.member47(:'u1', :'v1'),
  'ok:1:' || :'s2' || ':owner:{}:12:00',
  'a new staff id for the same sign-in and vendor starts with no locations');

-- VENDOR_STAFF_DROP_SQL: not from an older event; from a newer one.
select is(
  array[
    pg_temp.run47($sql$delete from authsec.vendor_staff_index
  where vendor_id = $1::uuid and staff_id = $2::uuid and synced_at <= $3::timestamptz$sql$,
      'system', array[:'v1', :'s2', '2026-12-08T11:30:00Z']),
    pg_temp.run47($sql$delete from authsec.vendor_staff_index
  where vendor_id = $1::uuid and staff_id = $2::uuid and synced_at <= $3::timestamptz$sql$,
      'system', array[:'v1', :'s2', '2026-12-08T12:00:00Z'])],
  array['ok:0', 'ok:1'],
  'VENDOR_STAFF_DROP_SQL removes a member only for an event as new as its row');

-- VENDOR_STAFF_CLEAR_SQL: every row of that vendor, no other vendor's.
select pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
  $q$ insert into authsec.vendor_staff_index (auth_user_id, vendor_id, staff_id, role)
      values (%L, %L, %L, 'owner'), (%L, %L, %L, 'staff'), (%L, %L, %L, 'owner') $q$,
  :'u1', :'v1', :'s1', :'u2', :'v1', :'s3', :'u2', :'v2', :'s2')) as seeded \gset
select is(
  pg_temp.run47($sql$delete from authsec.vendor_staff_index where vendor_id = $1::uuid$sql$,
    'system', array[:'v1']) || ':' || pg_temp.count47(:'v1') || ':' || pg_temp.count47(:'v2'),
  'ok:2:0:1',
  'VENDOR_STAFF_CLEAR_SQL removes the vendor''s rows only');

-- Without the system context nothing is read or written (authsec is system only).
select is(
  array[
    pg_temp.rows47($sql$insert into authsec.processed_events (event_id) values ($1::uuid)
  on conflict (event_id) do nothing returning event_id$sql$, 'user', array[:'e2'])::text,
    pg_temp.rows47($sql$select vendor_id, status, status_at, event_id
  from authsec.vendor_status_cache where vendor_id = $1::uuid$sql$, '', array[:'v1'])::text],
  array['"42501"', '[]'],
  'another actor kind cannot record an event, nor read the cache');
select is(
  pg_temp.run47($sql$insert into authsec.vendor_staff_index as i
    (auth_user_id, vendor_id, staff_id, role, location_ids, synced_at)
  values ($1::uuid, $2::uuid, $3::uuid, $4::text, '{}', $5::timestamptz)
  on conflict (auth_user_id, vendor_id) do update set staff_id = excluded.staff_id,
    role = excluded.role, synced_at = excluded.synced_at,
    location_ids = case when i.staff_id = excluded.staff_id then i.location_ids else '{}' end
  where i.synced_at < excluded.synced_at$sql$, 'vendor', array[:'u1', :'v1', :'s1', 'owner', '2026-12-08T13:00:00Z']),
  '42501',
  'a vendor actor cannot write an index row');
select is(
  pg_temp.run47($sql$delete from authsec.vendor_staff_index where vendor_id = $1::uuid$sql$,
    'vendor', array[:'v2']) || ':' || pg_temp.count47(:'v2'),
  'ok:0:1',
  'a vendor actor removes nothing');

select * from finish();
