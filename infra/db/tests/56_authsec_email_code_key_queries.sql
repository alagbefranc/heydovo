-- auth-security-service: the statements that use migration 0056 (one emailed code per tap, D-251),
-- word for word as the service's src/db.ts sends them, run as svc_auth_app with actor kind `system`
-- (test/email-db.test.ts keeps the texts equal). Every row is added here and rolled back with it; the
-- file is one transaction, so now() is the same throughout and older rows are given their times.
\ir helpers.psql

select plan(9);

\set u1 00000000-0000-4000-8000-00000000f661
\set u2 00000000-0000-4000-8000-00000000f662
\set l1 00000000-0000-7000-8000-00000000f671
\set l2 00000000-0000-7000-8000-00000000f672
\set l3 00000000-0000-7000-8000-00000000f673
\set l4 00000000-0000-7000-8000-00000000f674
\set c1 00000000-0000-7000-8000-00000000f681
\set c2 00000000-0000-7000-8000-00000000f682
\set c3 00000000-0000-7000-8000-00000000f683
\set c4 00000000-0000-7000-8000-00000000f684
\set c5 00000000-0000-7000-8000-00000000f685
\set c6 00000000-0000-7000-8000-00000000f686

-- Runs `p_sql` as svc_auth_app with actor kind system: its rows as JSON, `ok:<rows>` for one that
-- answers none (`p_rows` false), or the SQLSTATE.
create function pg_temp.q56(p_sql text, p text[], p_rows boolean default true) returns text
language plpgsql as $$
declare
  n bigint;
  out text;
begin
  begin
    execute 'set local role svc_auth_app';
    perform set_config('app.actor_kind', 'system', true);
    if p_rows and p_sql like 'update%' then
      execute format('with q as (%s) select coalesce(jsonb_agg(to_jsonb(q)), ''[]'')::text from q', p_sql)
        into out using p[1], p[2], p[3], p[4], p[5], p[6];
    elsif p_rows then
      execute format('select coalesce(jsonb_agg(to_jsonb(q)), ''[]'')::text from (%s) q', p_sql)
        into out using p[1], p[2], p[3], p[4], p[5], p[6];
    else
      execute p_sql using p[1], p[2], p[3], p[4], p[5], p[6];
      get diagnostics n = row_count;
      out := 'ok:' || n;
    end if;
  exception when others then
    out := sqlstate;
  end;
  reset role;
  perform set_config('app.actor_kind', '', true);
  return out;
end
$$;

-- The code a repeated tap is answered: its id, or 'none'.
create function pg_temp.repeat56(p_link text, p_user text, p_key text) returns text
language sql as $$
  select coalesce(pg_temp.q56($sql$select c.id, c.expires_at from authsec.email_challenges c
    where c.link_id = $1::uuid and c.ended_at is null and c.expires_at > now()
      and exists (select 1 from authsec.email_challenges k
        where k.link_id = c.link_id and k.user_id = $2::uuid and k.idempotency_key = $3::text)
    order by c.created_at desc, c.id desc
    limit 1$sql$,
    array[p_link, p_user, p_key])::jsonb -> 0 ->> 'id', 'none')
$$;
-- A code started by a tap with a key.
create function pg_temp.start56(p_id text, p_user text, p_link text, p_key text) returns text
language sql as $$
  select pg_temp.q56($sql$insert into authsec.email_challenges
      (id, user_id, link_id, code_hash, expires_at, idempotency_key)
    values ($1::uuid, $2::uuid, $3::uuid, $4::text, $5::timestamptz, $6::text)$sql$,
    array[p_id, p_user, p_link, repeat('a', 64), (now() + interval '10 minutes')::text, p_key], false)
$$;
-- Which time a code is taken to be handed over: 1, 2, 3, or 'none' (3 times at most, 15 s apart).
create function pg_temp.claim56(p_id text) returns text language sql as $$
  select coalesce(pg_temp.q56($sql$update authsec.email_challenges
    set handovers = handovers + 1
    where id = $1::uuid and idempotency_key is not null and handed_over_at is null
      and ended_at is null and expires_at > now() and handovers < $2::int
      and now() >= created_at + make_interval(secs => handovers * $3::int)
    returning code_hash, expires_at, handovers$sql$, array[p_id, '3', '15'])::jsonb -> 0 ->> 'handovers', 'none')
$$;
-- The same for a code of link l4 started `p_age` ago and taken `p_taken` times.
create function pg_temp.aged56(p_age text, p_taken int) returns text language plpgsql as $$
declare
  v_id text := gen_random_uuid()::text;
  added text;
begin
  added := pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.email_challenges
          (id, user_id, link_id, code_hash, created_at, expires_at, idempotency_key, handovers)
        values (%L, '00000000-0000-4000-8000-00000000f661', '00000000-0000-7000-8000-00000000f674',
          repeat('e', 64), now() - %L::interval, now() + interval '5 minutes', %L, %s) $q$,
    v_id, p_age, 'tap-' || v_id, p_taken));
  if added <> 'ok:1' then return added; end if;
  return pg_temp.claim56(v_id);
end
$$;
create function pg_temp.done56(p_id text) returns text language sql as $$
  select pg_temp.q56($sql$update authsec.email_challenges set handed_over_at = now()
    where id = $1::uuid and handed_over_at is null and voided_at is null$sql$, array[p_id], false)
$$;
create function pg_temp.end56(p_link text) returns text language sql as $$
  select pg_temp.q56($sql$update authsec.email_challenges set ended_at = now()
    where link_id = $1::uuid and ended_at is null$sql$, array[p_link], false)
$$;

select is(
  pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
    $q$ insert into authsec.secure_links (id, token_hash, user_id, purpose, expires_at) values
        (%L, repeat('c', 62) || '61', %L, 'pin_reset', now() + interval '30 minutes'),
        (%L, repeat('c', 62) || '62', %L, 'unfreeze', now() + interval '30 minutes'),
        (%L, repeat('c', 62) || '63', %L, 'pin_reset', now() + interval '30 minutes'),
        (%L, repeat('c', 62) || '64', %L, 'factor', now() + interval '10 minutes') $q$,
    :'l1', :'u1', :'l2', :'u1', :'l3', :'u2', :'l4', :'u1')),
  'ok:4', 'three links of one person and one of another');

select is(
  array[pg_temp.repeat56(:'l1', :'u1', 'tap-0001'), pg_temp.start56(:'c1', :'u1', :'l1', 'tap-0001'),
    pg_temp.repeat56(:'l1', :'u1', 'tap-0001'), pg_temp.repeat56(:'l1', :'u1', 'tap-0002'),
    pg_temp.start56(:'c6', :'u1', :'l1', 'tap-0001')],
  array['none', 'ok:1', :'c1', 'none', '23505'],
  'a new key finds nothing; once its code is started the same key finds it, and no second is taken');

select is(
  array[pg_temp.repeat56(:'l2', :'u1', 'tap-0001'), pg_temp.repeat56(:'l3', :'u2', 'tap-0001'),
    pg_temp.repeat56(:'l1', :'u2', 'tap-0001')],
  array['none', 'none', 'none'],
  'a key is its own link''s and person''s: on another link, or for another person, it finds nothing');

select is(
  array[pg_temp.claim56(:'c1'), pg_temp.claim56(:'c1'), pg_temp.claim56(:'c1')],
  array['1', 'none', 'none'],
  'taps at once take a code to be handed over once: the next try waits');

select is(
  array[pg_temp.aged56('0 seconds', 0), pg_temp.aged56('9 minutes', 0),
    pg_temp.aged56('14.999 seconds', 1), pg_temp.aged56('15 seconds', 1),
    pg_temp.aged56('29.999 seconds', 2), pg_temp.aged56('30 seconds', 2),
    pg_temp.aged56('9 minutes', 3)],
  array['1', '1', 'none', '2', 'none', '3', 'none'],
  'the first try at once, the second from 15 seconds after the code''s start, the third from 30, then no more');

select is(
  array[pg_temp.start56(:'c2', :'u1', :'l2', 'tap-0003'), pg_temp.claim56(:'c2'),
    pg_temp.done56(:'c2'), pg_temp.claim56(:'c2'), pg_temp.done56(:'c2'),
    pg_temp.repeat56(:'l2', :'u1', 'tap-0003')],
  array['ok:1', '1', 'ok:1', 'none', 'ok:0', :'c2'],
  'once handed over it is not taken again; the same key still finds it');

-- Replaced: by a tap with another key, then by one without (the live service's insert, 0014).
select is(
  array[pg_temp.end56(:'l1'), pg_temp.start56(:'c3', :'u1', :'l1', 'tap-0004'),
    pg_temp.repeat56(:'l1', :'u1', 'tap-0001'), pg_temp.end56(:'l1'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_challenges (id, user_id, link_id, code_hash, expires_at)
          values (%L, %L, %L, repeat('b', 64), now() + interval '10 minutes') $q$,
      :'c4', :'u1', :'l1')),
    pg_temp.repeat56(:'l1', :'u1', 'tap-0001'), pg_temp.repeat56(:'l1', :'u1', 'tap-0004'),
    pg_temp.claim56(:'c3'), pg_temp.claim56(:'c4')],
  array['ok:1', 'ok:1', :'c3', 'ok:1', 'ok:1', :'c4', :'c4', 'none', 'none'],
  'a replaced code''s key finds the live one; an ended code, or one without a key, is never handed over');

-- Nothing live: the key finds nothing, and starts a new code once the open ones are ended.
select is(
  array[pg_temp.end56(:'l1'), pg_temp.repeat56(:'l1', :'u1', 'tap-0001'),
    pg_temp.as_actor('svc_auth_app', '{"actor_kind": "system"}', format(
      $q$ insert into authsec.email_challenges
            (id, user_id, link_id, code_hash, created_at, expires_at, idempotency_key)
          values (%L, %L, %L, repeat('d', 64), now() - interval '11 minutes',
            now() - interval '1 minute', 'tap-0005') $q$, :'c5', :'u2', :'l3')),
    pg_temp.repeat56(:'l3', :'u2', 'tap-0005'), pg_temp.claim56(:'c5'), pg_temp.end56(:'l3'),
    pg_temp.start56(:'c6', :'u2', :'l3', 'tap-0005'), pg_temp.repeat56(:'l3', :'u2', 'tap-0005')],
  array['ok:1', 'none', 'ok:1', 'none', 'none', 'ok:1', 'ok:1', :'c6'],
  'an ended or expired code is neither found nor handed over, and its key starts a new one');

select is(
  array[pg_temp.claim56(:'c6'),
    (select jsonb_array_length(pg_temp.q56($sql$update authsec.email_challenges
    set ended_at = coalesce(ended_at, now()), voided_at = now()
    where user_id = $1::uuid and voided_at is null
      and ((ended_at is null and expires_at > now())
        or (pass_hash is not null and pass_used_at is null and pass_expires_at > now()))
    returning id$sql$, array[:'u2'])::jsonb)::text),
    pg_temp.done56(:'c6'), pg_temp.claim56(:'c6'), pg_temp.repeat56(:'l3', :'u2', 'tap-0005')],
  array['1', '1', 'ok:0', 'none', 'none'],
  'a freeze while the email was on its way: the voided code is left as it is, never found or taken');

select * from finish();
rollback;
