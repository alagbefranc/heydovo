-- reviews-disputes-service, step 15 (0030): the reviews schema's tables. Shape, RLS
-- (docs/RLS_POLICIES.md, "reviews tables"), who can reach the tables, the constraints the service
-- relies on, and every statement of services/reviews-disputes-service/src/db.ts run verbatim as
-- svc_reviews_app with the context withActor sets (test/db.test.ts keeps each text equal to the one
-- in src/db.ts). Parameters are put in as untyped literals, as node-postgres sends them. Every row
-- is added by this test and rolled back with it, and every assertion is filtered to those rows, so
-- it can run on a database in use (--existing).
\ir helpers.psql
select plan(66);

create temp table reviews_tables (name text primary key);
insert into reviews_tables values ('refs'), ('reviews'), ('disputes'), ('dispute_messages'),
  ('chargebacks'), ('evidence_retained'), ('erasures'), ('idempotency');

-- Runs `p_sql` as svc_reviews_app with the context `p_ctx` (actor_kind, user_id, vendor_id,
-- vendor_role, vendor_status, staff_role), its $n replaced by the n-th of `p_args` as a quoted
-- literal (NULL for null). Returns the rows as a JSON array for a select or a statement with
-- RETURNING, otherwise the number of rows changed, or the error's SQLSTATE as a JSON string.
create function pg_temp.r(p_sql text, p_ctx jsonb, p_args text[] default '{}') returns jsonb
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
    execute 'set local role svc_reviews_app';
    foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role',
                             'vendor_status', 'staff_role'] loop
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
  foreach k in array array['actor_kind', 'user_id', 'vendor_id', 'vendor_role',
                           'vendor_status', 'staff_role'] loop
    perform set_config('app.' || k, '', true);
  end loop;
  return out;
end
$$;

-- Ids (UUID v7 shape, made up) and contexts.
--   user A ...d001, user B ...d002; vendor V ...d101, vendor W ...d102
--   refs: order 1 ...d201 (A, V), order 2 ...d202 (A, V), order 3 ...d203 (B, W)
--   reviews ...d301, ...d302; disputes ...d401, ...d402; messages ...d501, ...d502
--   chargeback ...d601; staff ...d701; vendor staff ...d801

-- Shape ------------------------------------------------------------------------------------------
select is(
  (select count(*)::int from reviews_tables t
   join pg_class c on c.oid = to_regclass(format('reviews.%I', t.name))
   where pg_get_userbyid(c.relowner) = 'svc_reviews_owner' and c.relrowsecurity
     and c.relforcerowsecurity),
  8, 'the eight tables exist in reviews, owned by svc_reviews_owner, RLS enabled and forced');

select results_eq(
  $$ select p.tablename::text collate "default", p.cmd::text collate "default"
     from pg_policies p join reviews_tables t on p.tablename = t.name
     where p.schemaname = 'reviews' and p.roles = array['svc_reviews_app']::name[]
       and p.permissive = 'PERMISSIVE'
     order by 1, 2 $$,
  $$ values ('chargebacks', 'INSERT'), ('chargebacks', 'SELECT'), ('chargebacks', 'UPDATE'),
            ('dispute_messages', 'DELETE'), ('dispute_messages', 'INSERT'),
            ('dispute_messages', 'SELECT'), ('dispute_messages', 'UPDATE'),
            ('disputes', 'INSERT'), ('disputes', 'SELECT'), ('disputes', 'UPDATE'),
            ('erasures', 'INSERT'), ('erasures', 'SELECT'), ('erasures', 'UPDATE'),
            ('evidence_retained', 'DELETE'), ('evidence_retained', 'INSERT'),
            ('evidence_retained', 'SELECT'),
            ('idempotency', 'DELETE'), ('idempotency', 'INSERT'), ('idempotency', 'SELECT'),
            ('refs', 'INSERT'), ('refs', 'SELECT'), ('refs', 'UPDATE'),
            ('reviews', 'INSERT'), ('reviews', 'SELECT'), ('reviews', 'UPDATE') $$,
  'svc_reviews_app: exactly these policies, one per command');

select results_eq(
  $$ select t.name collate "default", count(p.policyname)::int
     from reviews_tables t left join pg_policies p
       on p.schemaname = 'reviews' and p.tablename = t.name
     group by t.name order by 1 $$,
  $$ values ('chargebacks', 3), ('dispute_messages', 4), ('disputes', 3), ('erasures', 3),
            ('evidence_retained', 3), ('idempotency', 3), ('refs', 3), ('reviews', 3) $$,
  'total policies per table, for any role: 25, none another role''s');

select ok(
  not has_table_privilege('svc_reviews_app', 'reviews.refs', 'delete')
  and not has_table_privilege('svc_reviews_app', 'reviews.reviews', 'delete')
  and not has_table_privilege('svc_reviews_app', 'reviews.disputes', 'delete')
  and not has_table_privilege('svc_reviews_app', 'reviews.chargebacks', 'delete')
  and not has_table_privilege('svc_reviews_app', 'reviews.erasures', 'delete')
  and not has_table_privilege('svc_reviews_app', 'reviews.idempotency', 'update')
  and not has_table_privilege('svc_reviews_app', 'reviews.evidence_retained', 'update'),
  'kept records are never deleted; keyed answers and kept photos never updated');

select ok(
  not has_table_privilege('svc_reviews_app', 'reviews.dispute_messages', 'update')
  and has_column_privilege('svc_reviews_app', 'reviews.dispute_messages', 'evidence_keys', 'update')
  and not has_column_privilege('svc_reviews_app', 'reviews.dispute_messages', 'text', 'update')
  and not has_column_privilege('svc_reviews_app', 'reviews.dispute_messages', 'author_id', 'update'),
  'a message is append-only but for clearing its evidence keys');

select ok(
  not exists (select 1 from svc s where s.schema_name <> 'reviews'
    and has_schema_privilege(s.app_role, 'reviews', 'usage')),
  'no other service''s runtime role can use the reviews schema');

-- Context sets ----------------------------------------------------------------------------------
\set sys '{"actor_kind": "system"}'
\set as_a '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-00000000d001"}'
\set as_b '{"actor_kind": "user", "user_id": "00000000-0000-7000-8000-00000000d002"}'
\set vendor_v '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-00000000d101", "vendor_role": "owner", "vendor_status": "approved"}'
\set vendor_v_staff '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-00000000d101", "vendor_role": "staff", "vendor_status": "approved"}'
\set vendor_v_applied '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-00000000d101", "vendor_role": "owner", "vendor_status": "applied"}'
\set vendor_w '{"actor_kind": "vendor", "vendor_id": "00000000-0000-7000-8000-00000000d102", "vendor_role": "owner", "vendor_status": "approved"}'
\set support '{"actor_kind": "staff", "staff_role": "support"}'
\set finance '{"actor_kind": "staff", "staff_role": "finance"}'
\set ops '{"actor_kind": "staff", "staff_role": "ops"}'
\set nobody '{}'

-- Refs (system writes from order-booking's events) -----------------------------------------------
select is(
  array[pg_temp.r($sql$insert into reviews.refs (ref_type, ref_id, ref, user_id, vendor_id,
  created_at) values ($1, $2, $3, $4, $5, $6) on conflict (ref_type, ref_id) do nothing$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d201', 'D10001', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '2026-12-02T10:00:00Z']),
        pg_temp.r($sql$insert into reviews.refs (ref_type, ref_id, ref, user_id, vendor_id,
  created_at) values ($1, $2, $3, $4, $5, $6) on conflict (ref_type, ref_id) do nothing$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d201', 'D10009', '00000000-0000-7000-8000-00000000d002', '00000000-0000-7000-8000-00000000d102', '2026-12-02T10:00:00Z']),
        pg_temp.r($sql$insert into reviews.refs (ref_type, ref_id, ref, user_id, vendor_id,
  created_at) values ($1, $2, $3, $4, $5, $6) on conflict (ref_type, ref_id) do nothing$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d202', 'D10002', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '2026-12-02T10:00:00Z']),
        pg_temp.r($sql$insert into reviews.refs (ref_type, ref_id, ref, user_id, vendor_id,
  created_at) values ($1, $2, $3, $4, $5, $6) on conflict (ref_type, ref_id) do nothing$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d203', 'D10003', '00000000-0000-7000-8000-00000000d002', '00000000-0000-7000-8000-00000000d102', '2026-12-02T10:00:00Z'])],
  array['1', '0', '1', '1']::jsonb[],
  'REF_UPSERT_SQL: a ref is written once; the first writer wins');
select is(pg_temp.r($sql$insert into reviews.refs (ref_type, ref_id, ref, user_id, vendor_id,
  created_at) values ($1, $2, $3, $4, $5, $6) on conflict (ref_type, ref_id) do nothing$sql$, :'as_a', array['order', '00000000-0000-7000-8000-00000000d209', 'D10009', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '2026-12-02T10:00:00Z']),
  '"42501"'::jsonb, 'a customer cannot write a ref');
select is(
  array[pg_temp.r($sql$update reviews.refs set fulfilled_at = coalesce(fulfilled_at, $3),
  completed_at = coalesce(completed_at, $4) where ref_type = $1 and ref_id = $2$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d201', '2026-12-02T11:00:00Z', '2026-12-02T11:30:00Z']),
        pg_temp.r($sql$update reviews.refs set fulfilled_at = coalesce(fulfilled_at, $3),
  completed_at = coalesce(completed_at, $4) where ref_type = $1 and ref_id = $2$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d201', '2026-12-03T11:00:00Z', NULL]),
        pg_temp.r($sql$update reviews.refs set fulfilled_at = coalesce(fulfilled_at, $3),
  completed_at = coalesce(completed_at, $4) where ref_type = $1 and ref_id = $2$sql$, :'sys', array['order', '00000000-0000-7000-8000-00000000d202', '2026-12-02T11:00:00Z', NULL])],
  array['1', '1', '1']::jsonb[], 'REF_MARK_SQL: fulfilment and completion marked');
select is(pg_temp.r($sql$select ref_type, ref_id, ref, user_id, vendor_id, fulfilled_at, completed_at, created_at from reviews.refs where ref_type = $1 and ref_id = $2$sql$, :'as_a', array['order', '00000000-0000-7000-8000-00000000d201']) -> 0 ->> 'fulfilled_at',
  '2026-12-02T11:00:00+00:00', 'REF_SQL: the first fulfilment time stays');
select is(
  array[pg_temp.r($sql$select ref_type, ref_id, ref, user_id, vendor_id, fulfilled_at, completed_at, created_at from reviews.refs where ref_type = $1 and ref_id = $2$sql$, :'as_b', array['order', '00000000-0000-7000-8000-00000000d201']),
        pg_temp.r($sql$select ref_type, ref_id, ref, user_id, vendor_id, fulfilled_at, completed_at, created_at from reviews.refs where ref_type = $1 and ref_id = $2$sql$, :'nobody', array['order', '00000000-0000-7000-8000-00000000d201']),
        pg_temp.r($sql$select ref_type, ref_id, ref, user_id, vendor_id, fulfilled_at, completed_at, created_at from reviews.refs where ref_type = $1 and ref_id = $2$sql$, :'vendor_v', array['order', '00000000-0000-7000-8000-00000000d201'])],
  array['[]', '[]', '[]']::jsonb[], 'REF_SQL: another customer, no context and a vendor see nothing');

-- Reviews -----------------------------------------------------------------------------------------
select is(pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d309', 'order', '00000000-0000-7000-8000-00000000d201', 'D10001', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '5', NULL, NULL, 'published', NULL, NULL, '2026-12-02T12:00:00Z']),
  '"42501"'::jsonb, 'REVIEW_INSERT_SQL: no review in another customer''s name');
select is(
  array[pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d301', 'order', '00000000-0000-7000-8000-00000000d201', 'D10001', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '5', 'Good bread', 'en', 'published', NULL, NULL, '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d302', 'order', '00000000-0000-7000-8000-00000000d202', 'D10002', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '1', 'call me', 'en', 'hidden', 'moderation', 'personal_data', '2026-12-02T12:01:00Z'])],
  array['1', '1']::jsonb[], 'REVIEW_INSERT_SQL: the customer''s own reviews, one published, one held');
select is(
  array[pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d303', 'order', '00000000-0000-7000-8000-00000000d201', 'D10001', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', '4', NULL, NULL, 'published', NULL, NULL, '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'sys', array['00000000-0000-7000-8000-00000000d304', 'order', '00000000-0000-7000-8000-00000000d203', 'D10003', NULL, '00000000-0000-7000-8000-00000000d102', '6', NULL, NULL, 'published', NULL, NULL, '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'sys', array['00000000-0000-7000-8000-00000000d304', 'order', '00000000-0000-7000-8000-00000000d203', 'D10003', NULL, '00000000-0000-7000-8000-00000000d102', '3', NULL, NULL, 'hidden', NULL, NULL, '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.reviews (id, ref_type, ref_id, ref, user_id,
  vendor_id, rating, text, lang, status, hidden_by, hidden_reason, created_at)
  values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)$sql$, :'sys', array['00000000-0000-7000-8000-00000000d304', 'order', '00000000-0000-7000-8000-00000000d299', 'D10099', NULL, '00000000-0000-7000-8000-00000000d102', '3', NULL, NULL, 'published', NULL, NULL, '2026-12-02T12:00:00Z'])],
  array['"23505"', '"23514"', '"23514"', '"23503"']::jsonb[],
  'the table refuses a second review per ref, a rating of 6, hidden without why, an unknown ref');
select is(
  array[pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where ref_type = $1 and ref_id = $2$sql$, :'as_a', array['order', '00000000-0000-7000-8000-00000000d202']) -> 0 ->> 'id',
        pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d301']) -> 0 ->> 'id',
        pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d302']) -> 0 ->> 'id',
        pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'support', array['00000000-0000-7000-8000-00000000d302']) -> 0 ->> 'id'],
  array['00000000-0000-7000-8000-00000000d302', '00000000-0000-7000-8000-00000000d301',
        '00000000-0000-7000-8000-00000000d302', '00000000-0000-7000-8000-00000000d302'],
  'REVIEW_BY_REF_SQL, REVIEW_SQL: own, published to anyone, own vendor and support see the held one');
select is(
  array[pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d302']),
        pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d302']),
        pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'vendor_v_applied', array['00000000-0000-7000-8000-00000000d302']),
        pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1$sql$, :'nobody', array['00000000-0000-7000-8000-00000000d301'])],
  array['[]', '[]', '[]', '[]']::jsonb[],
  'a held review: not another customer, another vendor or an applicant; no context sees nothing');
select is(
  array[pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating, text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews where id = $1 for update$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d301']) -> 0 -> 'id',
        pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d301', 'published', NULL, NULL, 'Thank you', 'false', '2026-12-02T13:00:00Z', '00000000-0000-7000-8000-00000000d801'])],
  array['"00000000-0000-7000-8000-00000000d301"', '1']::jsonb[],
  'REVIEW_LOCK_SQL, REVIEW_SAVE_SQL: the vendor''s owner replies');
select is(
  array[pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'vendor_v_staff', array['00000000-0000-7000-8000-00000000d302', 'published', NULL, NULL, 'x', 'false', '2026-12-02T13:00:00Z', NULL]),
        pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d301', 'hidden', 'staff', 'x', NULL, 'false', NULL, NULL]),
        pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'ops', array['00000000-0000-7000-8000-00000000d301', 'hidden', 'staff', 'x', NULL, 'false', NULL, NULL]),
        pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d301', 'hidden', 'staff', 'x', NULL, 'false', NULL, NULL])],
  array['0', '0', '0', '0']::jsonb[],
  'REVIEW_SAVE_SQL: vendor staff, another vendor, ops and the author change nothing');
select is(pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'support', array['00000000-0000-7000-8000-00000000d302', 'hidden', 'moderation', 'personal_data', NULL, 'false', NULL, NULL]),
  '1'::jsonb, 'REVIEW_SAVE_SQL: support writes the hide');
select is(pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d301', 'published', NULL, NULL, 'x', 'true', NULL, NULL]),
  '"23514"'::jsonb, 'a reply without its time is refused');
select is(
  array[pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d301', 'hidden', 'staff', 'x', 'Thank you', 'false', '2026-12-02T13:00:00Z', '00000000-0000-7000-8000-00000000d801']),
        pg_temp.r($$update reviews.reviews set rating = 5 where id = '00000000-0000-7000-8000-00000000d302'$$, :'vendor_v'),
        pg_temp.r($sql$update reviews.reviews set status = $2, hidden_by = $3,
  hidden_reason = $4, vendor_reply = $5, vendor_reply_held = $6, vendor_replied_at = $7,
  replied_by = $8 where id = $1$sql$, :'support', array['00000000-0000-7000-8000-00000000d301', 'published', NULL, NULL, 'Changed', 'false', '2026-12-02T13:00:00Z', '00000000-0000-7000-8000-00000000d801'])],
  array['"42501"', '"42501"', '"42501"']::jsonb[],
  'reviews_actor_update: a vendor writes its reply only, staff the hide only');
select is(
  array[jsonb_array_length(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d101', NULL, NULL, NULL, NULL, NULL, '10'])),
        jsonb_array_length(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d101', '{hidden}', NULL, NULL, NULL, NULL, '10'])),
        jsonb_array_length(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d101', NULL, '2026-12-02T12:00:30Z', '2026-12-03T00:00:00Z', NULL, NULL, '10'])),
        jsonb_array_length(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d101', NULL, NULL, NULL, '2026-12-02T12:01:00Z', '00000000-0000-7000-8000-00000000d302', '10'])),
        jsonb_array_length(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d101', '{hidden}', NULL, NULL, NULL, NULL, '10']))],
  array[2, 1, 1, 1, 0],
  'VENDOR_REVIEWS_SQL: all, by status, by period, after a cursor; another vendor sees no held one');
select is(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d101', NULL, NULL, NULL, NULL, NULL, '1']) -> 0 ->> 'ref',
  'D10002', 'VENDOR_REVIEWS_SQL: newest first, with the short ref');
select is(
  (select jsonb_agg(e -> 'text') from jsonb_array_elements(pg_temp.r($sql$select id, ref_type, ref_id, ref, user_id, vendor_id, rating,
  case when status = 'hidden' then null else text end as text, lang, status,
  hidden_by, hidden_reason, vendor_reply, vendor_reply_held, vendor_replied_at, replied_by, created_at from reviews.reviews
  where vendor_id = $1 and ($2::text[] is null or status = any($2::text[]))
    and ($3::timestamptz is null or created_at >= $3)
    and ($4::timestamptz is null or created_at < $4)
    and ($5::timestamptz is null or (created_at, id) < ($5, $6::uuid))
  order by created_at desc, id desc limit $7$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d101', NULL, NULL, NULL, NULL, NULL, '10'])) e),
  '[null, "Good bread"]'::jsonb,
  'VENDOR_REVIEWS_SQL: a held review''s text never reaches the vendor (it may hold a phone number)');

-- Disputes ----------------------------------------------------------------------------------------
select is(pg_temp.r($sql$insert into reviews.disputes (id, ref_type, ref_id, user_id,
  vendor_id, reason, description, evidence_keys, status, vendor_due_at, sla_due_at, created_at,
  updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $12)$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d409', 'order', '00000000-0000-7000-8000-00000000d201', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', 'missing', 'x', '{}', 'awaiting_vendor', '2026-12-04T12:00:00Z', '2026-12-07T12:00:00Z', '2026-12-02T12:00:00Z']),
  '"42501"'::jsonb, 'DISPUTE_INSERT_SQL: no dispute in another customer''s name');
select is(
  array[pg_temp.r($sql$insert into reviews.disputes (id, ref_type, ref_id, user_id,
  vendor_id, reason, description, evidence_keys, status, vendor_due_at, sla_due_at, created_at,
  updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $12)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d401', 'order', '00000000-0000-7000-8000-00000000d201', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', 'missing', 'Bread missing', '{ev/a.jpg}', 'awaiting_vendor', '2026-12-04T12:00:00Z', '2026-12-07T12:00:00Z', '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.disputes (id, ref_type, ref_id, user_id,
  vendor_id, reason, description, evidence_keys, status, vendor_due_at, sla_due_at, created_at,
  updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $12)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d402', 'order', '00000000-0000-7000-8000-00000000d202', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', 'damaged', 'Crushed', '{ev/c.jpg}', 'awaiting_vendor', '2026-12-04T12:00:00Z', '2026-12-07T12:00:00Z', '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.disputes (id, ref_type, ref_id, user_id,
  vendor_id, reason, description, evidence_keys, status, vendor_due_at, sla_due_at, created_at,
  updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $12)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d403', 'order', '00000000-0000-7000-8000-00000000d201', '00000000-0000-7000-8000-00000000d001', '00000000-0000-7000-8000-00000000d101', 'missing', 'again', '{}', 'awaiting_vendor', '2026-12-04T12:00:00Z', '2026-12-07T12:00:00Z', '2026-12-02T12:00:00Z']),
        pg_temp.r($sql$insert into reviews.disputes (id, ref_type, ref_id, user_id,
  vendor_id, reason, description, evidence_keys, status, vendor_due_at, sla_due_at, created_at,
  updated_at) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $12)$sql$, :'sys', array['00000000-0000-7000-8000-00000000d404', 'order', '00000000-0000-7000-8000-00000000d203', NULL, '00000000-0000-7000-8000-00000000d102', 'missing', NULL, '{}', 'resolved', '2026-12-04T12:00:00Z', '2026-12-07T12:00:00Z', '2026-12-02T12:00:00Z'])],
  array['1', '1', '"23505"', '"23514"']::jsonb[],
  'DISPUTE_INSERT_SQL: the customer''s own; one per ref; never closed without an outcome');
select is(
  array[pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes
  where ref_type = $1 and ref_id = $2$sql$, :'as_a', array['order', '00000000-0000-7000-8000-00000000d201']) -> 0 ->> 'id',
        pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d401']) -> 0 ->> 'id',
        pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1$sql$, :'finance', array['00000000-0000-7000-8000-00000000d401']) -> 0 ->> 'id',
        pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1 for update$sql$, :'support', array['00000000-0000-7000-8000-00000000d401']) -> 0 ->> 'id'],
  array['00000000-0000-7000-8000-00000000d401', '00000000-0000-7000-8000-00000000d401',
        '00000000-0000-7000-8000-00000000d401', '00000000-0000-7000-8000-00000000d401'],
  'DISPUTE_BY_REF_SQL, DISPUTE_SQL, DISPUTE_LOCK_SQL: own customer, own vendor, staff');
select is(
  array[pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d401']),
        pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d401']),
        pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1$sql$, :'vendor_v_applied', array['00000000-0000-7000-8000-00000000d401']),
        pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes where id = $1$sql$, :'nobody', array['00000000-0000-7000-8000-00000000d401'])],
  array['[]', '[]', '[]', '[]']::jsonb[],
  'DISPUTE_SQL: another customer, another vendor, an applicant and no context see nothing');

select is(
  array[pg_temp.r($sql$insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d501', '00000000-0000-7000-8000-00000000d401', 'vendor', '00000000-0000-7000-8000-00000000d801', 'We packed it', '{ev/b.jpg}', '2026-12-02T13:00:00Z']),
        pg_temp.r($sql$insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d502', '00000000-0000-7000-8000-00000000d401', 'customer', '00000000-0000-7000-8000-00000000d001', 'It was not', '{}', '2026-12-02T13:05:00Z'])],
  array['1', '1']::jsonb[], 'MESSAGE_INSERT_SQL: the vendor and the customer in their thread');
select is(
  array[pg_temp.r($sql$insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d509', '00000000-0000-7000-8000-00000000d401', 'customer', '00000000-0000-7000-8000-00000000d002', 'x', '{}', '2026-12-02T13:00:00Z']),
        pg_temp.r($sql$insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d509', '00000000-0000-7000-8000-00000000d401', 'staff', '00000000-0000-7000-8000-00000000d001', 'x', '{}', '2026-12-02T13:00:00Z']),
        pg_temp.r($sql$insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d509', '00000000-0000-7000-8000-00000000d401', 'vendor', '00000000-0000-7000-8000-00000000d801', 'x', '{}', '2026-12-02T13:00:00Z'])],
  array['"42501"', '"42501"', '"42501"']::jsonb[],
  'MESSAGE_INSERT_SQL: not another customer, not as staff, not another vendor');
select is(
  array[jsonb_array_length(pg_temp.r($sql$select id, dispute_id, author_type, author_id, text, evidence_keys, at
  from reviews.dispute_messages where dispute_id = $1 order by at, id$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d401'])),
        jsonb_array_length(pg_temp.r($sql$select id, dispute_id, author_type, author_id, text, evidence_keys, at
  from reviews.dispute_messages where dispute_id = $1 order by at, id$sql$, :'as_b', array['00000000-0000-7000-8000-00000000d401'])),
        jsonb_array_length(pg_temp.r($sql$select id, dispute_id, author_type, author_id, text, evidence_keys, at
  from reviews.dispute_messages where dispute_id = $1 order by at, id$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d401']))],
  array[2, 0, 0], 'MESSAGES_SQL: as their dispute');
select is(
  array[pg_temp.r($$update reviews.dispute_messages set text = 'changed' where id = '00000000-0000-7000-8000-00000000d501'$$, :'sys'),
        pg_temp.r($$delete from reviews.dispute_messages where id = '00000000-0000-7000-8000-00000000d501'$$, :'as_a')],
  array['"42501"', '0']::jsonb[], 'a message''s text never changes; only system deletes');

select is(
  array[pg_temp.r($sql$update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1$sql$, :'support', array['00000000-0000-7000-8000-00000000d401', 'resolved', 'partial_refund', '500', 'vendor', '00000000-0000-7000-8000-00000000d701', 'Bread', '0', NULL, NULL, '2026-12-03T12:00:00Z', '2026-12-03T12:00:00Z']),
        pg_temp.r($sql$update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1$sql$, :'support', array['00000000-0000-7000-8000-00000000d401', 'resolved', 'none', '0', 'vendor', '00000000-0000-7000-8000-00000000d701', 'x', '0', NULL, NULL, '2026-12-03T12:00:00Z', '2026-12-03T12:00:00Z']),
        pg_temp.r($sql$update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1$sql$, :'vendor_w', array['00000000-0000-7000-8000-00000000d401', 'open', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-03T12:00:00Z', NULL]),
        pg_temp.r($sql$update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1$sql$, :'support', array['00000000-0000-7000-8000-00000000d401', 'resolved', 'partial_refund', '500', 'vendor', '00000000-0000-7000-8000-00000000d701', 'Bread', '1', NULL, NULL, '2026-12-03T12:00:00Z', '2026-12-03T12:00:00Z'])],
  array['"23514"', '"23514"', '0', '1']::jsonb[],
  'DISPUTE_SAVE_SQL: a refund without approvals and none-but-resolved refused; another vendor changes nothing; staff resolve');
select is(
  array[pg_temp.r($sql$update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d402', 'awaiting_vendor', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '2026-12-02T13:00:00Z', NULL]),
        pg_temp.r($sql$update reviews.disputes set status = $2, outcome = $3,
  refund_cents = $4, liable = $5, resolved_by = $6, resolution_note = $7, approval_count = $8,
  vendor_lapsed_at = $9, sla_flagged_at = $10, updated_at = $11, resolved_at = $12 where id = $1$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d402', 'resolved', 'none', '0', 'platform', '00000000-0000-7000-8000-00000000d801', 'x', '0', NULL, NULL, '2026-12-02T13:00:00Z', '2026-12-02T13:00:00Z']),
        pg_temp.r($$update reviews.disputes set refund_cents = 1 where id = '00000000-0000-7000-8000-00000000d402'$$, :'as_a'),
        pg_temp.r($$update reviews.disputes set sla_flagged_at = now() where id = '00000000-0000-7000-8000-00000000d402'$$, :'ops'),
        pg_temp.r($$update reviews.disputes set status = 'open' where id = '00000000-0000-7000-8000-00000000d401'$$, :'as_a')],
  array['1', '"42501"', '"42501"', '"42501"', '"42501"']::jsonb[],
  'disputes_party_update: a party moves an open dispute''s status only; never decides, never reopens');

select ok(
  pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes
  where status = 'awaiting_vendor' and vendor_lapsed_at is null and vendor_due_at <= $1
  order by vendor_due_at limit 100 for update skip locked$sql$, :'sys', array['2026-12-05T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d402"}]'
  and not pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes
  where status = 'awaiting_vendor' and vendor_lapsed_at is null and vendor_due_at <= $1
  order by vendor_due_at limit 100 for update skip locked$sql$, :'sys', array['2026-12-05T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d401"}]'
  and not pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes
  where status = 'awaiting_vendor' and vendor_lapsed_at is null and vendor_due_at <= $1
  order by vendor_due_at limit 100 for update skip locked$sql$, :'sys', array['2026-12-04T11:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d402"}]',
  'VENDOR_LAPSED_SQL: awaiting the vendor past 48 hours, never a closed one');
select ok(
  pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes
  where status in ('open', 'awaiting_vendor', 'awaiting_customer') and sla_flagged_at is null
    and sla_due_at <= $1
  order by sla_due_at limit 100 for update skip locked$sql$, :'sys', array['2026-12-08T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d402"}]'
  and not pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes
  where status in ('open', 'awaiting_vendor', 'awaiting_customer') and sla_flagged_at is null
    and sla_due_at <= $1
  order by sla_due_at limit 100 for update skip locked$sql$, :'sys', array['2026-12-08T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d401"}]',
  'SLA_OVERDUE_SQL: open past its SLA, never a closed one');

-- Chargebacks, holds, evidence ---------------------------------------------------------------------
select is(
  array[pg_temp.r($sql$insert into reviews.chargebacks (case_id, user_id, ref_type,
  ref_id, amount_cents, evidence_due_at, opened_at) values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (case_id) do nothing$sql$, :'sys', array['00000000-0000-7000-8000-00000000d601', '00000000-0000-7000-8000-00000000d001', 'order', '00000000-0000-7000-8000-00000000d201', '2750', '2026-12-12T00:00:00Z', '2026-12-03T00:00:00Z']),
        pg_temp.r($sql$insert into reviews.chargebacks (case_id, user_id, ref_type,
  ref_id, amount_cents, evidence_due_at, opened_at) values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (case_id) do nothing$sql$, :'sys', array['00000000-0000-7000-8000-00000000d601', '00000000-0000-7000-8000-00000000d001', 'order', '00000000-0000-7000-8000-00000000d201', '2750', '2026-12-12T00:00:00Z', '2026-12-03T00:00:00Z']),
        pg_temp.r($sql$insert into reviews.chargebacks (case_id, user_id, ref_type,
  ref_id, amount_cents, evidence_due_at, opened_at) values ($1, $2, $3, $4, $5, $6, $7)
  on conflict (case_id) do nothing$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d609', '00000000-0000-7000-8000-00000000d001', 'order', '00000000-0000-7000-8000-00000000d201', '2750', '2026-12-12T00:00:00Z', '2026-12-03T00:00:00Z'])],
  array['1', '0', '"42501"']::jsonb[], 'CHARGEBACK_INSERT_SQL: once per case, system only');
select is(
  array[jsonb_array_length(pg_temp.r($sql$select case_id, user_id, ref_type, ref_id, amount_cents, evidence_due_at,
  opened_at, closed_at, outcome from reviews.chargebacks where case_id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d601'])),
        jsonb_array_length(pg_temp.r($sql$select case_id, user_id, ref_type, ref_id, amount_cents, evidence_due_at,
  opened_at, closed_at, outcome from reviews.chargebacks where case_id = $1$sql$, :'finance', array['00000000-0000-7000-8000-00000000d601']))],
  array[1, 0], 'CHARGEBACK_SQL: system only');
select ok(
  not pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes d
  where d.resolved_at is not null and d.evidence_erased_at is null
    and (d.resolved_at < $1 or (d.user_id is null and d.resolved_at < $2))
    and not exists (select 1 from reviews.chargebacks c where c.closed_at is null
      and c.ref_type = d.ref_type and c.ref_id = d.ref_id)
  order by d.resolved_at limit 100$sql$, :'sys', array['2030-01-01T00:00:00Z', '2000-01-01T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d401"}]',
  'EVIDENCE_DUE_SQL: an open chargeback on the order keeps its evidence');
select is((pg_temp.r($sql$select (exists (select 1 from reviews.disputes where user_id = $1
    and status in ('open', 'awaiting_vendor', 'awaiting_customer'))
  or exists (select 1 from reviews.chargebacks where user_id = $1 and closed_at is null)) as held$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']) -> 0 ->> 'held')::boolean,
  true, 'USER_HELD_SQL: an open dispute or chargeback holds the customer');
select is(
  array[pg_temp.r($sql$update reviews.chargebacks set closed_at = $3, outcome = $2
  where case_id = $1 and closed_at is null$sql$, :'sys', array['00000000-0000-7000-8000-00000000d601', 'won', '2026-12-20T00:00:00Z']),
        pg_temp.r($sql$update reviews.chargebacks set closed_at = $3, outcome = $2
  where case_id = $1 and closed_at is null$sql$, :'sys', array['00000000-0000-7000-8000-00000000d601', 'lost', '2026-12-21T00:00:00Z'])],
  array['1', '0']::jsonb[], 'CHARGEBACK_CLOSE_SQL: closed once');
select ok(
  pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes d
  where d.resolved_at is not null and d.evidence_erased_at is null
    and (d.resolved_at < $1 or (d.user_id is null and d.resolved_at < $2))
    and not exists (select 1 from reviews.chargebacks c where c.closed_at is null
      and c.ref_type = d.ref_type and c.ref_id = d.ref_id)
  order by d.resolved_at limit 100$sql$, :'sys', array['2030-01-01T00:00:00Z', '2000-01-01T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d401"}]'
  and not pg_temp.r($sql$select id, ref_type, ref_id, user_id, vendor_id, reason, description,
  evidence_keys, status, outcome, refund_cents, liable, resolved_by, resolution_note,
  approval_count, vendor_due_at, sla_due_at, vendor_lapsed_at, sla_flagged_at, created_at,
  updated_at, resolved_at, evidence_erased_at from reviews.disputes d
  where d.resolved_at is not null and d.evidence_erased_at is null
    and (d.resolved_at < $1 or (d.user_id is null and d.resolved_at < $2))
    and not exists (select 1 from reviews.chargebacks c where c.closed_at is null
      and c.ref_type = d.ref_type and c.ref_id = d.ref_id)
  order by d.resolved_at limit 100$sql$, :'sys', array['2026-12-01T00:00:00Z', '2000-01-01T00:00:00Z']) @> '[{"id": "00000000-0000-7000-8000-00000000d401"}]',
  'EVIDENCE_DUE_SQL: closed before the cutoff, chargeback closed');
select is(
  pg_temp.r($sql$select d.id, d.evidence_keys || coalesce((select array_agg(k)
    from reviews.dispute_messages m, unnest(m.evidence_keys) k where m.dispute_id = d.id),
    '{}') as keys
  from reviews.disputes d where d.user_id = $1 and d.evidence_erased_at is null
    and d.resolved_at < $2 order by d.id$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2030-01-01T00:00:00Z']),
  '[{"id": "00000000-0000-7000-8000-00000000d401", "keys": ["ev/a.jpg", "ev/b.jpg"]}]'::jsonb,
  'USER_EVIDENCE_SQL: each closed dispute''s keys and its messages'' keys, never an open one''s');
select is(
  pg_temp.r($sql$select d.id, d.evidence_keys || coalesce((select array_agg(k)
    from reviews.dispute_messages m, unnest(m.evidence_keys) k where m.dispute_id = d.id),
    '{}') as keys
  from reviews.disputes d where d.user_id = $1 and d.evidence_erased_at is null
    and d.resolved_at < $2 order by d.id$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2026-12-03T00:00:00Z']),
  '[]'::jsonb, 'USER_EVIDENCE_SQL: a dispute closed after the cutoff (in its chargeback window) waits');
select is(
  array[pg_temp.r($sql$update reviews.disputes set evidence_keys = '{}',
  evidence_erased_at = $2 where id = any($1::uuid[])$sql$, :'sys', array['{00000000-0000-7000-8000-00000000d401}', '2026-12-22T00:00:00Z']),
        pg_temp.r($sql$update reviews.dispute_messages set evidence_keys = '{}'
  where dispute_id = any($1::uuid[]) and cardinality(evidence_keys) > 0$sql$, :'sys', array['{00000000-0000-7000-8000-00000000d401}']),
        pg_temp.r($sql$update reviews.dispute_messages set evidence_keys = '{}'
  where dispute_id = any($1::uuid[]) and cardinality(evidence_keys) > 0$sql$, :'as_a', array['{00000000-0000-7000-8000-00000000d401}'])],
  array['1', '1', '0']::jsonb[], 'EVIDENCE_ERASED_SQL, MESSAGE_EVIDENCE_CLEAR_SQL: system clears the keys');
select is(
  pg_temp.r($sql$select d.id, d.evidence_keys || coalesce((select array_agg(k)
    from reviews.dispute_messages m, unnest(m.evidence_keys) k where m.dispute_id = d.id),
    '{}') as keys
  from reviews.disputes d where d.user_id = $1 and d.evidence_erased_at is null
    and d.resolved_at < $2 order by d.id$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2030-01-01T00:00:00Z']),
  '[]'::jsonb,
  'USER_EVIDENCE_SQL: an erased dispute is not listed again');

-- Erasure ------------------------------------------------------------------------------------------
select is(
  array[pg_temp.r($sql$insert into reviews.erasures (user_id, requested_at)
  values ($1, $2) on conflict (user_id) do nothing$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2026-12-22T00:00:00Z']),
        pg_temp.r($sql$insert into reviews.erasures (user_id, requested_at)
  values ($1, $2) on conflict (user_id) do nothing$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2026-12-23T00:00:00Z']),
        pg_temp.r($sql$insert into reviews.erasures (user_id, requested_at)
  values ($1, $2) on conflict (user_id) do nothing$sql$, :'as_a', array['00000000-0000-7000-8000-00000000d001', '2026-12-23T00:00:00Z'])],
  array['1', '0', '"42501"']::jsonb[], 'ERASURE_REQUEST_SQL: once, system only');
select ok(pg_temp.r($sql$select user_id from reviews.erasures
  where completed_at is null order by requested_at limit 100$sql$, :'sys') @> '[{"user_id": "00000000-0000-7000-8000-00000000d001"}]',
  'ERASURES_PENDING_SQL: the request is pending');
select is(pg_temp.r($sql$select exists (select 1 from reviews.erasures
  where user_id = $1 and completed_at is not null) as erased$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']) -> 0 ->> 'erased',
  'false', 'USER_ERASED_SQL: not while the erasure is pending (a late chargeback still holds it)');
-- A message with a photo on the dispute still in its chargeback window (d402).
select is(pg_temp.r($sql$insert into reviews.dispute_messages (id, dispute_id,
  author_type, author_id, text, evidence_keys, at) values ($1, $2, $3, $4, $5, $6::text[], $7)$sql$, :'vendor_v', array['00000000-0000-7000-8000-00000000d503', '00000000-0000-7000-8000-00000000d402', 'vendor', '00000000-0000-7000-8000-00000000d801', 'Photo of the box', '{ev/d.jpg}', '2026-12-02T14:00:00Z']),
  '1'::jsonb, 'a vendor''s photo on the open dispute');
select is(
  array[pg_temp.r($sql$update reviews.reviews set user_id = null,
  text = case when status = 'hidden' then null else text end where user_id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']),
        pg_temp.r($sql$update reviews.refs set user_id = null where user_id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']),
        pg_temp.r($sql$insert into reviews.evidence_retained (key, dispute_id)
  select k, m.dispute_id from reviews.dispute_messages m
    join reviews.disputes d on d.id = m.dispute_id, unnest(m.evidence_keys) k
  where d.user_id = $1 and d.evidence_erased_at is null
  on conflict (key) do nothing$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']),
        pg_temp.r($sql$delete from reviews.dispute_messages
  where dispute_id in (select id from reviews.disputes where user_id = $1)$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']),
        pg_temp.r($sql$update reviews.disputes set user_id = null, description = null,
  resolution_note = null where user_id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']),
        pg_temp.r($sql$update reviews.chargebacks set user_id = null where user_id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001'])],
  array['2', '2', '1', '3', '2', '1']::jsonb[],
  'ERASE_*, RETAIN_EVIDENCE_SQL: the customer''s part goes; a photo still in its window is kept first');
select is(
  array[pg_temp.r($sql$select key from reviews.evidence_retained
  where dispute_id = any($1::uuid[]) order by key$sql$, :'sys', array['{00000000-0000-7000-8000-00000000d402}']),
        pg_temp.r($sql$select key from reviews.evidence_retained
  where dispute_id = any($1::uuid[]) order by key$sql$, :'support', array['{00000000-0000-7000-8000-00000000d402}']),
        pg_temp.r($$insert into reviews.evidence_retained (key, dispute_id) values ('ev/x.jpg', '00000000-0000-7000-8000-00000000d402')$$, :'as_a'),
        pg_temp.r($$update reviews.evidence_retained set key = 'ev/y.jpg'$$, :'sys')],
  array['[{"key": "ev/d.jpg"}]', '[]', '"42501"', '"42501"']::jsonb[],
  'RETAINED_KEYS_SQL: the kept photo, system only; nobody else writes it, nobody updates it');
select is(
  array[pg_temp.r($sql$delete from reviews.evidence_retained where dispute_id = any($1::uuid[])$sql$, :'as_a', array['{00000000-0000-7000-8000-00000000d402}']),
        pg_temp.r($sql$delete from reviews.evidence_retained where dispute_id = any($1::uuid[])$sql$, :'sys', array['{00000000-0000-7000-8000-00000000d402}'])],
  array['0', '1']::jsonb[], 'RETAINED_DROP_SQL: system drops it once deleted');
select is(
  pg_temp.r($$select text, user_id from reviews.reviews where id in ('00000000-0000-7000-8000-00000000d301', '00000000-0000-7000-8000-00000000d302') order by id$$, :'sys'),
  '[{"text": "Good bread", "user_id": null}, {"text": null, "user_id": null}]'::jsonb,
  'a published review keeps its text as from a former customer; a held one loses it');
-- Unpublished events: one by the customer, one about them, one by someone else.
select is(pg_temp.r($$insert into reviews.outbox (id, type, envelope) values
  ('00000000-0000-7000-8000-00000000d901', 'review.created',
   '{"actor": {"kind": "user", "id": "00000000-0000-7000-8000-00000000d001"}, "data": {}}'),
  ('00000000-0000-7000-8000-00000000d902', 'dispute.opened',
   '{"actor": {"kind": "system"}, "data": {"userId": "00000000-0000-7000-8000-00000000d001"}}'),
  ('00000000-0000-7000-8000-00000000d903', 'review.created',
   '{"actor": {"kind": "user", "id": "00000000-0000-7000-8000-00000000d002"}, "data": {}}')$$, :'sys'),
  '3'::jsonb, 'three unpublished events');
select is(
  array[pg_temp.r($sql$delete from reviews.outbox
  where (envelope -> 'actor' ->> 'kind' = 'user' and envelope -> 'actor' ->> 'id' = $1)
    or envelope -> 'data' ->> 'userId' = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']),
        pg_temp.r($$select id from reviews.outbox where id::text like '00000000-0000-7000-8000-00000000d90_'$$, :'sys')],
  array['2', '[{"id": "00000000-0000-7000-8000-00000000d903"}]']::jsonb[],
  'ERASE_OUTBOX_SQL: the unpublished events by or about the customer go, no one else''s');
select is(
  pg_temp.r($$select outcome, refund_cents, description, resolution_note, user_id from reviews.disputes where id = '00000000-0000-7000-8000-00000000d401'$$, :'sys'),
  '[{"outcome": "partial_refund", "refund_cents": 500, "description": null, "resolution_note": null, "user_id": null}]'::jsonb,
  'the dispute''s outcome stays; its words and its link to the customer go');
select is(
  array[pg_temp.r($sql$update reviews.erasures set completed_at = $2
  where user_id = $1 and completed_at is null$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2026-12-22T00:00:00Z']),
        pg_temp.r($sql$update reviews.erasures set completed_at = $2
  where user_id = $1 and completed_at is null$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001', '2026-12-23T00:00:00Z'])],
  array['1', '0']::jsonb[], 'ERASURE_COMPLETE_SQL: completed once');
select ok(not pg_temp.r($sql$select user_id from reviews.erasures
  where completed_at is null order by requested_at limit 100$sql$, :'sys') @> '[{"user_id": "00000000-0000-7000-8000-00000000d001"}]',
  'ERASURES_PENDING_SQL: no longer pending');
select is(pg_temp.r($sql$select exists (select 1 from reviews.erasures
  where user_id = $1 and completed_at is not null) as erased$sql$, :'sys', array['00000000-0000-7000-8000-00000000d001']) -> 0 ->> 'erased',
  'true', 'USER_ERASED_SQL: once complete');

-- Keyed answers -------------------------------------------------------------------------------------
select is(
  array[jsonb_array_length(pg_temp.r($sql$insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'vendor_v', array['replyToReview', 'probe-key-r1', NULL, '00000000-0000-7000-8000-00000000d101', repeat('a', 64), '{}'])),
        jsonb_array_length(pg_temp.r($sql$insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_b', array['createReview', 'probe-key-r2', '00000000-0000-7000-8000-00000000d002', NULL, repeat('b', 64), '{}'])),
        jsonb_array_length(pg_temp.r($sql$insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'support', array['hideReview', 'probe-key-r3', NULL, NULL, repeat('c', 64), '{}'])),
        jsonb_array_length(pg_temp.r($sql$insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'vendor_w', array['replyToReview', 'probe-key-r1', NULL, '00000000-0000-7000-8000-00000000d102', repeat('d', 64), '{}']))],
  array[1, 1, 1, 0], 'KEYED_INSERT_SQL: each actor''s own; a taken key inserts nothing');
select is(
  array[pg_temp.r($sql$insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'vendor_w', array['replyToReview', 'probe-key-r4', NULL, '00000000-0000-7000-8000-00000000d101', repeat('a', 64), '{}']),
        pg_temp.r($sql$insert into reviews.idempotency (method, idempotency_key,
  user_id, vendor_id, request_hash, response) values ($1, $2, $3, $4, $5, $6::jsonb)
  on conflict (method, idempotency_key) do nothing returning method$sql$, :'as_b', array['createReview', 'probe-key-r5', '00000000-0000-7000-8000-00000000d001', NULL, repeat('a', 64), '{}'])],
  array['"42501"', '"42501"']::jsonb[], 'KEYED_INSERT_SQL: never under another vendor or customer');
select is(
  array[jsonb_array_length(pg_temp.r($sql$select request_hash, response from reviews.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'vendor_v', array['replyToReview', 'probe-key-r1'])),
        jsonb_array_length(pg_temp.r($sql$select request_hash, response from reviews.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'vendor_w', array['replyToReview', 'probe-key-r1'])),
        jsonb_array_length(pg_temp.r($sql$select request_hash, response from reviews.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'as_a', array['createReview', 'probe-key-r2'])),
        jsonb_array_length(pg_temp.r($sql$select request_hash, response from reviews.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'support', array['replyToReview', 'probe-key-r1'])),
        jsonb_array_length(pg_temp.r($sql$select request_hash, response from reviews.idempotency
  where method = $1 and idempotency_key = $2$sql$, :'support', array['hideReview', 'probe-key-r3']))],
  array[1, 0, 0, 0, 1], 'KEYED_SQL: each actor reads only its own answers');
select is(
  array[pg_temp.r($sql$delete from reviews.idempotency where user_id = $1$sql$, :'sys', array['00000000-0000-7000-8000-00000000d002']),
        pg_temp.r($sql$delete from reviews.idempotency where created_at < $1 returning method$sql$, :'sys', array['1970-01-02T00:00:00Z'])],
  array['1', '[]']::jsonb[], 'ERASE_KEYED_SQL, KEYED_PURGE_SQL: by person, and by age');
select is(jsonb_array_length(pg_temp.r($sql$select pg_advisory_xact_lock(hashtextextended($1, 0))$sql$, :'sys', array['replyToReview:probe-key-r1'])), 1,
  'KEY_LOCK_SQL: a transaction lock on the key');
select is(jsonb_typeof(pg_temp.r($sql$select set_config('app.actor_kind', $1, true),
  set_config('app.user_id', $2, true), set_config('app.vendor_id', $3, true),
  set_config('app.vendor_role', $4, true), set_config('app.vendor_status', $5, true),
  set_config('app.staff_role', $6, true)$sql$, :'nobody', array['vendor', '', '00000000-0000-7000-8000-00000000d101', 'owner', 'approved', ''])),
  'array', 'SET_ACTOR_SQL: sets the six context values');

select * from finish();
rollback;
