-- catalogue-quotes-service, step 11 (docs/BUILD_PLAN.md; services/catalogue-quotes-service/CLAUDE.md;
-- docs/ALGORITHMS.md §1, §2, §22). The schema `catalogue` and its runtime role exist since 0002, its
-- outbox and processed_events since 0004.
--   products              what product vendors sell, per location; `search_tsv` is generated from
--                         the listing's words in English, French and `simple` (no stemming, so
--                         specialty words such as garri match as typed).
--   services_offered      what trades offer, with their pricing.
--   embeddings            one search embedding per product or service (§2). The vector has no
--                         fixed size until the embedding model is chosen ([CONFIRM model dims]):
--                         a query compares only vectors of the same model and size, and the
--                         approximate index waits for that choice.
--   embedding_jobs        a product or service whose embedding must be made again, written in the
--                         transaction of the write; the daily-minute job makes it, so a write never
--                         waits on the embedding call (§2).
--   quote_requests        a customer's request to one vendor, and the vendor's quote. The
--                         description and photo keys are the customer's words and pictures: erased
--                         for a closed account and after 12 months (`erased_at`, §22).
--   synonyms              search terms expanded before full-text search (§2), per language.
--   ranking_weights       the six weights per category, versioned (§1); the code holds §1's
--                         defaults for a category with no row.
--   vendor_signals_cache  each vendor's status from vendor-service's events, so RLS and search
--                         hide a vendor that is not approved (D-040).
--   idempotency           the answer to each keyed write, so a retry answers the same (rule 9).
-- RLS (docs/RLS_POLICIES.md, "catalogue tables"): forced everywhere, one policy per command.
-- Created as svc_catalogue_owner, so svc_catalogue_app gets only the default privileges (0002).
set local role svc_catalogue_owner;

create table catalogue.vendor_signals_cache (
  vendor_id uuid primary key,
  kind text not null check (kind in ('product', 'service')),
  status text not null check (status in ('applied', 'under_review', 'approved', 'paused',
    'rejected', 'closed')),
  -- The event's occurredAt: an older event never moves the status back.
  status_at timestamptz not null,
  updated_at timestamptz not null default now()
);
alter table catalogue.vendor_signals_cache enable row level security;
alter table catalogue.vendor_signals_cache force row level security;

create table catalogue.products (
  id uuid primary key,
  vendor_id uuid not null,
  location_id uuid not null,
  name text not null check (char_length(name) between 1 and 120),
  description text check (char_length(description) between 1 and 1000),
  category text not null check (category ~ '^[a-z][a-z0-9_]{1,39}$'),
  brand text check (char_length(brand) between 1 and 80),
  size_label text check (char_length(size_label) between 1 and 40),
  unit text check (char_length(unit) between 1 and 20),
  price_cents integer not null check (price_cents > 0),
  sale_price_cents integer check (sale_price_cents > 0),
  sale_starts_at timestamptz,
  sale_ends_at timestamptz,
  tax_category text not null check (tax_category ~ '^[a-z][a-z0-9_]{1,39}$'),
  in_stock boolean not null,
  stock_qty integer check (stock_qty between 0 and 100000),
  image_keys text[] not null default '{}' check (cardinality(image_keys) <= 10),
  active boolean not null default true,
  search_tsv tsvector generated always as (
    setweight(to_tsvector('english'::regconfig, name), 'A')
    || setweight(to_tsvector('french'::regconfig, name), 'A')
    || setweight(to_tsvector('simple'::regconfig, name), 'A')
    || setweight(to_tsvector('simple'::regconfig, coalesce(brand, '') || ' '
      || replace(category, '_', ' ')), 'B')
    || setweight(to_tsvector('english'::regconfig, coalesce(description, '')), 'C')
    || setweight(to_tsvector('french'::regconfig, coalesce(description, '')), 'C')) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- A sale price is below the price (the contract's note).
  constraint products_sale check (sale_price_cents is null or sale_price_cents < price_cents),
  constraint products_sale_window check (sale_starts_at is null or sale_ends_at is null
    or sale_starts_at < sale_ends_at)
);
create index products_vendor on catalogue.products (vendor_id, updated_at, id);
create index products_location on catalogue.products (location_id) where active;
create index products_search on catalogue.products using gin (search_tsv);
alter table catalogue.products enable row level security;
alter table catalogue.products force row level security;

create table catalogue.services_offered (
  id uuid primary key,
  vendor_id uuid not null,
  category text not null check (category ~ '^[a-z][a-z0-9_]{1,39}$'),
  name text not null check (char_length(name) between 1 and 120),
  description text check (char_length(description) between 1 and 1000),
  pricing_type text not null check (pricing_type in ('fixed', 'hourly', 'quote')),
  price_cents integer check (price_cents > 0),
  hourly_rate_cents integer check (hourly_rate_cents > 0),
  min_hours numeric(4, 2) check (min_hours between 0 and 24),
  callout_fee_cents integer not null check (callout_fee_cents >= 0),
  emergency_callout_fee_cents integer check (emergency_callout_fee_cents >= 0),
  after_hours_multiplier_bps integer check (after_hours_multiplier_bps between 10000 and 30000),
  active boolean not null default true,
  search_tsv tsvector generated always as (
    setweight(to_tsvector('english'::regconfig, name), 'A')
    || setweight(to_tsvector('french'::regconfig, name), 'A')
    || setweight(to_tsvector('simple'::regconfig, name || ' ' || replace(category, '_', ' ')), 'A')
    || setweight(to_tsvector('english'::regconfig, coalesce(description, '')), 'C')
    || setweight(to_tsvector('french'::regconfig, coalesce(description, '')), 'C')) stored,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint services_pricing check (
    (pricing_type <> 'fixed' or price_cents is not null)
    and (pricing_type <> 'hourly' or hourly_rate_cents is not null))
);
create index services_vendor on catalogue.services_offered (vendor_id, updated_at, id);
create index services_search on catalogue.services_offered using gin (search_tsv);
alter table catalogue.services_offered enable row level security;
alter table catalogue.services_offered force row level security;

create table catalogue.embeddings (
  entity text not null check (entity in ('product', 'service')),
  entity_id uuid not null,
  model text not null check (char_length(model) between 1 and 100),
  embedding extensions.vector not null,
  embedded_at timestamptz not null default now(),
  primary key (entity, entity_id)
);
alter table catalogue.embeddings enable row level security;
alter table catalogue.embeddings force row level security;

create table catalogue.embedding_jobs (
  id uuid primary key,
  entity text not null check (entity in ('product', 'service')),
  entity_id uuid not null,
  vendor_id uuid not null,
  requested_at timestamptz not null default now(),
  next_at timestamptz not null default now(),
  attempts integer not null default 0 check (attempts >= 0)
);
create index embedding_jobs_due on catalogue.embedding_jobs (next_at);
create index embedding_jobs_entity on catalogue.embedding_jobs (entity, entity_id, requested_at);
alter table catalogue.embedding_jobs enable row level security;
alter table catalogue.embedding_jobs force row level security;

create table catalogue.quote_requests (
  id uuid primary key,
  user_id uuid not null,
  vendor_id uuid not null,
  service_id uuid references catalogue.services_offered (id),
  description text check (char_length(description) between 1 and 1000),
  photo_keys text[] not null default '{}' check (cardinality(photo_keys) <= 5),
  status text not null default 'requested'
    check (status in ('requested', 'quoted', 'accepted', 'declined', 'expired')),
  amount_cents integer check (amount_cents > 0),
  valid_until timestamptz,
  -- The vendor's note with the quote: vendor-written text, untrusted.
  vendor_note text check (char_length(vendor_note) between 1 and 500),
  created_at timestamptz not null default now(),
  quoted_at timestamptz,
  decided_at timestamptz,
  -- The customer's words and photos erased (§22); the quote itself is kept under the user id.
  erased_at timestamptz,
  constraint quote_requests_erased check ((erased_at is null) = (description is not null)
    and (erased_at is null or cardinality(photo_keys) = 0)),
  -- Quoted and accepted quotes carry the quote; a request not quoted yet carries none.
  constraint quote_requests_quoted check ((status not in ('quoted', 'accepted')
    or quoted_at is not null) and (status <> 'requested' or quoted_at is null)),
  constraint quote_requests_amount check ((quoted_at is null) = (amount_cents is null)
    and (amount_cents is null) = (valid_until is null))
);
create index quote_requests_user on catalogue.quote_requests (user_id);
create index quote_requests_vendor on catalogue.quote_requests (vendor_id, created_at);
create index quote_requests_open on catalogue.quote_requests (valid_until) where status = 'quoted';
create index quote_requests_unerased on catalogue.quote_requests (created_at) where erased_at is null;
alter table catalogue.quote_requests enable row level security;
alter table catalogue.quote_requests force row level security;

create table catalogue.synonyms (
  term text not null check (term ~ '^[[:alnum:]]+( [[:alnum:]]+){0,3}$' and term = lower(term)),
  lang text not null check (lang in ('en', 'fr')),
  equivalents text[] not null check (cardinality(equivalents) between 1 and 20),
  primary key (term, lang)
);
-- Seeded before RLS is turned on (the owner has no policy of its own): the two pairs
-- docs/ALGORITHMS.md §2 names (garri/gari, yam flour/elubo).
insert into catalogue.synonyms (term, lang, equivalents) values
  ('garri', 'en', '{gari}'), ('gari', 'en', '{garri}'),
  ('yam flour', 'en', '{elubo}'), ('elubo', 'en', '{yam flour}');
alter table catalogue.synonyms enable row level security;
alter table catalogue.synonyms force row level security;

create table catalogue.ranking_weights (
  category text not null check (category ~ '^[a-z][a-z0-9_]{1,39}$'),
  version integer not null check (version >= 1),
  weights jsonb not null check (jsonb_typeof(weights) = 'object'),
  emergency_weights jsonb check (jsonb_typeof(emergency_weights) = 'object'),
  updated_by text check (char_length(updated_by) between 1 and 100),
  updated_at timestamptz not null default now(),
  primary key (category, version)
);
alter table catalogue.ranking_weights enable row level security;
alter table catalogue.ranking_weights force row level security;

create table catalogue.idempotency (
  method text not null check (method ~ '^[a-zA-Z]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  user_id uuid,
  vendor_id uuid,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key)
);
create index idempotency_user on catalogue.idempotency (user_id);
create index idempotency_age on catalogue.idempotency (created_at);
alter table catalogue.idempotency enable row level security;
alter table catalogue.idempotency force row level security;

-- Rights beyond 0002's defaults: nothing here is deleted by the service but jobs, embeddings,
-- keyed answers and the cache's own rows; quotes and listings are kept (closed or inactive).
revoke delete on catalogue.quote_requests, catalogue.synonyms, catalogue.ranking_weights,
  catalogue.vendor_signals_cache from svc_catalogue_app;
revoke update on catalogue.idempotency, catalogue.synonyms, catalogue.ranking_weights
  from svc_catalogue_app;

-- The vendor status cache: read by every actor (the listing policies below look in it, and RLS
-- applies inside them too); written by the event consumers (system).
create policy signals_select on catalogue.vendor_signals_cache for select to svc_catalogue_app
  using ((select ctx.actor_kind()) in ('user', 'vendor', 'staff', 'system'));
create policy signals_insert on catalogue.vendor_signals_cache for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'system');
create policy signals_update on catalogue.vendor_signals_cache for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

-- Listings (docs/RLS_POLICIES.md "Vendor-owned table"): active rows of approved vendors to all,
-- the approved vendor's own rows, system, ops/owner staff; writes by the approved vendor.
create policy products_select on catalogue.products for select to svc_catalogue_app using (
  (active and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = products.vendor_id and v.status = 'approved'))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved')
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy products_insert on catalogue.products for insert to svc_catalogue_app with check (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager'));
create policy products_update on catalogue.products for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved')
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved');
create policy products_delete on catalogue.products for delete to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved' and (select ctx.vendor_role()) = 'owner');

create policy services_select on catalogue.services_offered for select to svc_catalogue_app using (
  (active and exists (select 1 from catalogue.vendor_signals_cache v
    where v.vendor_id = services_offered.vendor_id and v.status = 'approved'))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved')
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy services_insert on catalogue.services_offered for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'));
create policy services_update on catalogue.services_offered for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved')
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved');
create policy services_delete on catalogue.services_offered for delete to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved' and (select ctx.vendor_role()) = 'owner');

-- An embedding is readable exactly when its listing is (the listings' own policies decide);
-- only the embedding job (system) writes them.
create policy embeddings_select on catalogue.embeddings for select to svc_catalogue_app using (
  (entity = 'product' and exists (select 1 from catalogue.products p
    where p.id = embeddings.entity_id))
  or (entity = 'service' and exists (select 1 from catalogue.services_offered s
    where s.id = embeddings.entity_id)));
create policy embeddings_insert on catalogue.embeddings for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'system');
create policy embeddings_update on catalogue.embeddings for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');
create policy embeddings_delete on catalogue.embeddings for delete to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system');

-- A job is written with the listing (the approved vendor's own) and run by the system.
create policy jobs_select on catalogue.embedding_jobs for select to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system');
create policy jobs_insert on catalogue.embedding_jobs for insert to svc_catalogue_app with check (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'));
create policy jobs_update on catalogue.embedding_jobs for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');
create policy jobs_delete on catalogue.embedding_jobs for delete to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system');

-- Quotes (table summary): own user, own approved vendor, system; the user asks, the vendor
-- quotes, the user accepts, the system expires and erases. Never deleted.
create policy quotes_select on catalogue.quote_requests for select to svc_catalogue_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved')
  or (select ctx.actor_kind()) = 'system');
create policy quotes_insert on catalogue.quote_requests for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()));
create policy quotes_update on catalogue.quote_requests for update to svc_catalogue_app
  using (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) = 'approved')
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) = 'approved')
    or (select ctx.actor_kind()) = 'system');

-- Search settings: read by every actor (search runs as the asking customer); written by the
-- system only until admin-service has a way to edit them (step 19).
create policy synonyms_select on catalogue.synonyms for select to svc_catalogue_app
  using ((select ctx.actor_kind()) in ('user', 'vendor', 'staff', 'system'));
create policy synonyms_insert on catalogue.synonyms for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'system');
create policy weights_select on catalogue.ranking_weights for select to svc_catalogue_app
  using ((select ctx.actor_kind()) in ('user', 'vendor', 'staff', 'system'));
create policy weights_insert on catalogue.ranking_weights for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'system');

-- Keyed answers: the writer's own (a user's or a vendor's), and the system's.
create policy idempotency_select on catalogue.idempotency for select to svc_catalogue_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_insert on catalogue.idempotency for insert to svc_catalogue_app
  with check (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id())
      and vendor_id is null)
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and user_id is null)
    or (select ctx.actor_kind()) = 'system');
create policy idempotency_delete on catalogue.idempotency for delete to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'system');

reset role;

