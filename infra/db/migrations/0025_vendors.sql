-- vendor-service, step 9 (docs/BUILD_PLAN.md; services/vendor-service/CLAUDE.md; docs/ALGORITHMS.md
-- §1, §17, §22; D-023, D-054, D-059, D-061, D-074). The schema `vendors` and its runtime role exist
-- since 0002.
--   vendors             one row per vendor business; never deleted (closed status instead).
--   vendor_categories   what the vendor sells or does; a category is paused when a document it
--                       needs expires (§1 "docs valid").
--   required_documents  which document kinds a vendor kind (and a category) needs to be listed
--                       (seeded below; [CONFIRM] the trade categories, docs/PENDING.md).
--   vendor_locations    stores and trade bases: the point, fulfilment switches, the delivery radius
--                       and the trade service area (PostGIS, GiST indexes), the PAUSE switch.
--   vendor_hours, vendor_closures  opening hours in the location's own timezone, and closures.
--   vendor_documents    uploaded verification documents (the file is in R2 `docs`, never here).
--   vendor_staff        a vendor's people: role, locations, verified phone, pending OTP challenge.
--   staff_phones        which person a verified staff number belongs to (§17: one person per
--                       number, the same person may work at two vendors, D-059). System only.
--   calendar_slots      a trade's bookable slots: free, held (holdSlot) or booked.
--   review_ratings      the published ratings counted in a vendor's rating (review.created/hidden).
--   idempotency         the answer to each keyed write, so a retry answers the same (rule 9).
-- RLS (docs/RLS_POLICIES.md, "vendors tables"): forced everywhere, one policy per command, every
-- vendor clause on `ctx.vendor_id()`, so nothing set means no rows and no error. Onboarding rows
-- (vendors, categories, locations, documents) take the vendor clause at any status (D-023);
-- hours, closures and staff need an approved vendor, except the owner's own staff row before
-- approval (to verify the owner's phone, D-023). Created as svc_vendor_owner, so svc_vendor_app
-- gets only the default privileges (0002), narrowed below.
set local role svc_vendor_owner;

create table vendors.vendors (
  id uuid primary key,
  kind text not null check (kind in ('product', 'service')),
  legal_name text not null check (char_length(legal_name) between 1 and 160),
  display_name text not null check (char_length(display_name) between 1 and 80),
  business_number text check (char_length(business_number) between 1 and 30),
  gst_hst_number text check (char_length(gst_hst_number) between 1 and 30),
  status text not null default 'applied' check (status in ('applied', 'under_review',
    'approved', 'paused', 'rejected', 'closed')),
  status_reason text check (char_length(status_reason) between 1 and 300),
  commission_bps_override integer check (commission_bps_override between 0 and 10000),
  stripe_connect_account_id text check (stripe_connect_account_id ~ '^acct_[A-Za-z0-9]{1,64}$'),
  rating_avg numeric(3, 2) check (rating_avg between 1 and 5),
  rating_count integer not null default 0 check (rating_count >= 0),
  accept_rate numeric(4, 3) check (accept_rate between 0 and 1),
  on_time_rate numeric(4, 3) check (on_time_rate between 0 and 1),
  -- Set by staff (admin-service, later): pauses the retention delete of this vendor's documents (§22).
  legal_hold boolean not null default false,
  closed_at timestamptz,
  created_at timestamptz not null default now(),
  constraint vendors_closed check ((status = 'closed') = (closed_at is not null))
);
create index vendors_closed_at on vendors.vendors (closed_at) where status = 'closed';
alter table vendors.vendors enable row level security;
alter table vendors.vendors force row level security;

create table vendors.vendor_categories (
  vendor_id uuid not null references vendors.vendors (id),
  category text not null check (category ~ '^[a-z][a-z0-9_]{1,39}$'),
  -- Paused because a document it needs expired (the expiry job); cleared by a new approved document.
  paused_at timestamptz,
  primary key (vendor_id, category)
);
alter table vendors.vendor_categories enable row level security;
alter table vendors.vendor_categories force row level security;

create table vendors.required_documents (
  vendor_kind text not null check (vendor_kind in ('product', 'service')),
  -- Null: every category of that kind needs it.
  category text check (category ~ '^[a-z][a-z0-9_]{1,39}$'),
  doc_kind text not null check (doc_kind in ('id', 'business_reg', 'licence_electrical',
    'licence_gas', 'licence_plumbing', 'insurance_liability', 'other')),
  unique nulls not distinct (vendor_kind, category, doc_kind)
);
-- Trades need liability insurance and the licence of their trade (services/vendor-service/CLAUDE.md);
-- which category slugs need which licence is [CONFIRM] (docs/PENDING.md).
insert into vendors.required_documents (vendor_kind, category, doc_kind) values
  ('service', null, 'insurance_liability'),
  ('service', 'plumbing', 'licence_plumbing'),
  ('service', 'electrical', 'licence_electrical'),
  ('service', 'gas', 'licence_gas');
-- Seeded before RLS is forced (the owner role is subject to it too).
alter table vendors.required_documents enable row level security;
alter table vendors.required_documents force row level security;

create table vendors.vendor_locations (
  id uuid primary key,
  vendor_id uuid not null references vendors.vendors (id),
  line1 text not null check (char_length(line1) between 1 and 120),
  line2 text check (char_length(line2) between 1 and 120),
  city text not null check (char_length(city) between 1 and 80),
  province text not null check (province in ('AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU',
    'ON', 'PE', 'QC', 'SK', 'YT')),
  postal_code text not null
    check (postal_code ~ '^[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z] [0-9][ABCEGHJ-NPRSTV-Z][0-9]$'),
  country text not null default 'CA' check (country = 'CA'),
  -- Null until the location has a point (the application may not carry one; docs/PENDING.md).
  geom extensions.geography(Point, 4326),
  -- An IANA name Postgres knows (checked once here; the service checks it too).
  timezone text not null check (char_length(timezone) between 1 and 64
    and (timestamptz '2000-01-01 00:00:00+00' at time zone timezone) is not null),
  pickup_enabled boolean not null default false,
  delivery_enabled boolean not null default false,
  self_delivery_enabled boolean not null default false,
  delivery_radius_m integer not null default 0 check (delivery_radius_m between 0 and 100000),
  service_area extensions.geography(MultiPolygon, 4326)
    check (service_area is null or extensions.st_isvalid(service_area::extensions.geometry)),
  pickup_hold_minutes integer not null default 120 check (pickup_hold_minutes between 0 and 10080),
  paused boolean not null default false,
  paused_at timestamptz,
  created_at timestamptz not null default now(),
  constraint vendor_locations_paused check (paused = (paused_at is not null))
);
create index vendor_locations_vendor on vendors.vendor_locations (vendor_id, created_at, id);
create index vendor_locations_geom on vendors.vendor_locations using gist (geom);
create index vendor_locations_area on vendors.vendor_locations using gist (service_area);
alter table vendors.vendor_locations enable row level security;
alter table vendors.vendor_locations force row level security;

create table vendors.vendor_hours (
  location_id uuid not null references vendors.vendor_locations (id),
  -- 0 = Sunday … 6 = Saturday, in the location's timezone.
  weekday smallint not null check (weekday between 0 and 6),
  opens time not null,
  closes time not null,
  primary key (location_id, weekday, opens),
  -- Same-day ranges only: a store open past midnight lists the next day's part as its own range.
  constraint vendor_hours_range check (opens < closes)
);
alter table vendors.vendor_hours enable row level security;
alter table vendors.vendor_hours force row level security;

create table vendors.vendor_closures (
  id uuid primary key,
  location_id uuid not null references vendors.vendor_locations (id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  reason text check (char_length(reason) between 1 and 200),
  constraint vendor_closures_range check (starts_at < ends_at)
);
create index vendor_closures_location on vendors.vendor_closures (location_id, starts_at);
alter table vendors.vendor_closures enable row level security;
alter table vendors.vendor_closures force row level security;

create table vendors.vendor_documents (
  id uuid primary key,
  vendor_id uuid not null references vendors.vendors (id),
  kind text not null check (kind in ('id', 'business_reg', 'licence_electrical', 'licence_gas',
    'licence_plumbing', 'insurance_liability', 'other')),
  -- The object's key in the private R2 `docs` bucket; never served without a short-lived URL.
  r2_key text not null unique check (r2_key ~ '^vendors/[0-9a-f-]{36}/documents/[0-9a-f-]{36}$'),
  content_type text not null check (content_type in ('application/pdf', 'image/jpeg',
    'image/png', 'image/webp')),
  size_bytes integer not null check (size_bytes between 1 and 10000000),
  expires_at date,
  status text not null default 'pending'
    check (status in ('pending', 'approved', 'rejected', 'expired')),
  reason text check (char_length(reason) between 1 and 300),
  reviewed_by uuid,
  reviewed_at timestamptz,
  -- The last expiry reminder sent (30, 7 or 1 days before), so each goes once.
  reminded_days smallint check (reminded_days in (30, 7, 1)),
  created_at timestamptz not null default now(),
  constraint vendor_documents_reviewed check ((reviewed_by is null) = (reviewed_at is null))
);
create index vendor_documents_vendor on vendors.vendor_documents (vendor_id, created_at, id);
create index vendor_documents_expiry on vendors.vendor_documents (expires_at)
  where status = 'approved';
alter table vendors.vendor_documents enable row level security;
alter table vendors.vendor_documents force row level security;

create table vendors.vendor_staff (
  id uuid primary key,
  vendor_id uuid not null references vendors.vendors (id),
  auth_user_id uuid not null,
  role text not null check (role in ('owner', 'manager', 'staff')),
  location_ids uuid[] not null default '{}' check (cardinality(location_ids) <= 50),
  phone_e164 text check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  phone_verified_at timestamptz,
  -- A number being verified: auth-security's challenge, until its code is confirmed.
  pending_phone_e164 text check (pending_phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  pending_challenge_id uuid,
  pending_expires_at timestamptz,
  created_at timestamptz not null default now(),
  unique (vendor_id, auth_user_id),
  constraint vendor_staff_phone check ((phone_e164 is null) = (phone_verified_at is null)),
  constraint vendor_staff_pending check ((pending_phone_e164 is null) = (pending_challenge_id is null)
    and (pending_challenge_id is null) = (pending_expires_at is null))
);
create unique index vendor_staff_one_owner on vendors.vendor_staff (vendor_id) where role = 'owner';
create index vendor_staff_auth_user on vendors.vendor_staff (auth_user_id);
create index vendor_staff_phone on vendors.vendor_staff (phone_e164) where phone_e164 is not null;
alter table vendors.vendor_staff enable row level security;
alter table vendors.vendor_staff force row level security;

create table vendors.staff_phones (
  phone_e164 text primary key check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  auth_user_id uuid not null,
  claimed_at timestamptz not null default now()
);
alter table vendors.staff_phones enable row level security;
alter table vendors.staff_phones force row level security;

create table vendors.calendar_slots (
  id uuid primary key,
  vendor_id uuid not null references vendors.vendors (id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  status text not null default 'free' check (status in ('free', 'held', 'booked')),
  booking_id uuid,
  hold_expires_at timestamptz,
  unique (vendor_id, starts_at, ends_at),
  constraint calendar_slots_range check (starts_at < ends_at),
  constraint calendar_slots_hold check ((status = 'held') = (hold_expires_at is not null)
    and (status = 'free') = (booking_id is null))
);
create index calendar_slots_vendor on vendors.calendar_slots (vendor_id, starts_at);
alter table vendors.calendar_slots enable row level security;
alter table vendors.calendar_slots force row level security;

create table vendors.review_ratings (
  review_id uuid primary key,
  vendor_id uuid not null references vendors.vendors (id),
  rating smallint not null check (rating between 1 and 5)
);
create index review_ratings_vendor on vendors.review_ratings (vendor_id);
alter table vendors.review_ratings enable row level security;
alter table vendors.review_ratings force row level security;

create table vendors.idempotency (
  method text not null check (method ~ '^[a-zA-Z]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  vendor_id uuid,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key)
);
create index idempotency_vendor on vendors.idempotency (vendor_id);
alter table vendors.idempotency enable row level security;
alter table vendors.idempotency force row level security;

-- Rights beyond 0002's defaults: nothing is deleted that has no reason to be, and the seeded
-- requirements are read only.
revoke insert, update, delete on vendors.required_documents from svc_vendor_app;
revoke delete on vendors.vendors, vendors.vendor_categories, vendors.vendor_locations
  from svc_vendor_app;
revoke update on vendors.staff_phones, vendors.idempotency, vendors.review_ratings
  from svc_vendor_app;

-- Onboarding rows (any status): vendors, categories, locations, documents --------------------------
create policy vendors_select on vendors.vendors for select to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor' and id = (select ctx.vendor_id()))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendors_insert on vendors.vendors for insert to svc_vendor_app with check (
  ((select ctx.actor_kind()) = 'vendor' and id = (select ctx.vendor_id())
    and (select ctx.vendor_role()) = 'owner' and status = 'applied')
  or (select ctx.actor_kind()) = 'system');
create policy vendors_update on vendors.vendors for update to svc_vendor_app
  using (((select ctx.actor_kind()) = 'vendor' and id = (select ctx.vendor_id())
      and (select ctx.vendor_role()) in ('owner', 'manager'))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'))
  -- A vendor's own person never changes its review status (it stays the one in the context).
  with check (((select ctx.actor_kind()) = 'vendor' and id = (select ctx.vendor_id())
      and (select ctx.vendor_role()) in ('owner', 'manager')
      and status = (select ctx.vendor_status()))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'));

create policy vendor_categories_select on vendors.vendor_categories for select to svc_vendor_app
  using (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_categories_insert on vendors.vendor_categories for insert to svc_vendor_app
  with check (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_role()) = 'owner')
    or (select ctx.actor_kind()) = 'system');
-- Paused by the expiry job (system); lifted when staff approve the document that was missing.
create policy vendor_categories_update on vendors.vendor_categories for update to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system' or (select ctx.staff_role()) in ('ops', 'owner'))
  with check ((select ctx.actor_kind()) = 'system' or (select ctx.staff_role()) in ('ops', 'owner'));

create policy required_documents_select on vendors.required_documents for select
  to svc_vendor_app using ((select ctx.actor_kind()) in ('vendor', 'staff', 'system'));

create policy vendor_locations_select on vendors.vendor_locations for select to svc_vendor_app
  using (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_locations_insert on vendors.vendor_locations for insert to svc_vendor_app
  with check (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_role()) = 'owner')
    or (select ctx.actor_kind()) = 'system');
create policy vendor_locations_update on vendors.vendor_locations for update to svc_vendor_app
  using (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_role()) in ('owner', 'manager'))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'))
  with check (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_role()) in ('owner', 'manager'))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'));

create policy vendor_documents_select on vendors.vendor_documents for select to svc_vendor_app
  using (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
    or (select ctx.actor_kind()) = 'system'
    or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_documents_insert on vendors.vendor_documents for insert to svc_vendor_app
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_role()) in ('owner', 'manager') and status = 'pending');
create policy vendor_documents_update on vendors.vendor_documents for update to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system' or (select ctx.staff_role()) in ('ops', 'owner'))
  with check ((select ctx.actor_kind()) = 'system' or (select ctx.staff_role()) in ('ops', 'owner'));
-- The retention job only (§22: 12 months after the vendor closes).
create policy vendor_documents_delete on vendors.vendor_documents for delete to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');

-- Hours and closures: approved vendors (owner and manager write), system, ops/owner staff -----------
create policy vendor_hours_select on vendors.vendor_hours for select to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_status()) = 'approved'
    and location_id in (select l.id from vendors.vendor_locations l
      where l.vendor_id = (select ctx.vendor_id())))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_hours_insert on vendors.vendor_hours for insert to svc_vendor_app with check (
  (select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager')
  and location_id in (select l.id from vendors.vendor_locations l
    where l.vendor_id = (select ctx.vendor_id())));
create policy vendor_hours_delete on vendors.vendor_hours for delete to svc_vendor_app using (
  (select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager')
  and location_id in (select l.id from vendors.vendor_locations l
    where l.vendor_id = (select ctx.vendor_id())));

create policy vendor_closures_select on vendors.vendor_closures for select to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_status()) = 'approved'
    and location_id in (select l.id from vendors.vendor_locations l
      where l.vendor_id = (select ctx.vendor_id())))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_closures_insert on vendors.vendor_closures for insert to svc_vendor_app
  with check ((select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager')
    and location_id in (select l.id from vendors.vendor_locations l
      where l.vendor_id = (select ctx.vendor_id())));
create policy vendor_closures_delete on vendors.vendor_closures for delete to svc_vendor_app using (
  (select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager')
  and location_id in (select l.id from vendors.vendor_locations l
    where l.vendor_id = (select ctx.vendor_id())));
revoke update on vendors.vendor_hours, vendors.vendor_closures from svc_vendor_app;

-- Staff: approved vendor; before approval only the owner's own row (D-023) ------------------------
create policy vendor_staff_select on vendors.vendor_staff for select to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and ((select ctx.vendor_status()) = 'approved'
      or ((select ctx.vendor_role()) = 'owner' and role = 'owner')))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_staff_insert on vendors.vendor_staff for insert to svc_vendor_app with check (
  ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_role()) = 'owner'
    and ((select ctx.vendor_status()) = 'approved' or role = 'owner'))
  or (select ctx.actor_kind()) = 'system');
create policy vendor_staff_update on vendors.vendor_staff for update to svc_vendor_app
  using (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and ((select ctx.vendor_status()) = 'approved'
        or ((select ctx.vendor_role()) = 'owner' and role = 'owner')))
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and ((select ctx.vendor_status()) = 'approved'
        or ((select ctx.vendor_role()) = 'owner' and role = 'owner')))
    or (select ctx.actor_kind()) = 'system');
create policy vendor_staff_delete on vendors.vendor_staff for delete to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved' and (select ctx.vendor_role()) = 'owner')
  or (select ctx.actor_kind()) = 'system');

-- System only ------------------------------------------------------------------------------------
create policy staff_phones_select on vendors.staff_phones for select to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');
create policy staff_phones_insert on vendors.staff_phones for insert to svc_vendor_app
  with check ((select ctx.actor_kind()) = 'system');
create policy staff_phones_delete on vendors.staff_phones for delete to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');

create policy calendar_slots_select on vendors.calendar_slots for select to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');
create policy calendar_slots_insert on vendors.calendar_slots for insert to svc_vendor_app
  with check ((select ctx.actor_kind()) = 'system');
create policy calendar_slots_update on vendors.calendar_slots for update to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy review_ratings_select on vendors.review_ratings for select to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');
create policy review_ratings_insert on vendors.review_ratings for insert to svc_vendor_app
  with check ((select ctx.actor_kind()) = 'system');
create policy review_ratings_delete on vendors.review_ratings for delete to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');

-- Keyed answers: the vendor's own, staff decisions (only those two methods: a vendor's answers,
-- such as an upload URL, are not staff's to read), and the system's.
create policy idempotency_select on vendors.idempotency for select to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
  or ((select ctx.actor_kind()) = 'staff' and method in ('reviewDocument', 'setStatus'))
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_insert on vendors.idempotency for insert to svc_vendor_app with check (
  ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
  or ((select ctx.actor_kind()) = 'staff' and method in ('reviewDocument', 'setStatus'))
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_delete on vendors.idempotency for delete to svc_vendor_app
  using ((select ctx.actor_kind()) = 'system');

-- Columns a vendor's own person may change (defence in depth: a policy cannot name columns, and
-- column grants are per role, while system and staff share svc_vendor_app). The portal writes only
-- the display name, the location's switches, pause and service area, and a staff row's phone.
create function vendors.vendor_columns_guard() returns trigger language plpgsql as $$
begin
  if (select ctx.actor_kind()) = 'vendor'
    and to_jsonb(new) - tg_argv::text[] is distinct from to_jsonb(old) - tg_argv::text[] then
    raise exception 'column not writable by a vendor' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger vendors_vendor_columns before update on vendors.vendors
  for each row execute function vendors.vendor_columns_guard('display_name');
create trigger vendor_locations_vendor_columns before update on vendors.vendor_locations
  for each row execute function vendors.vendor_columns_guard('pickup_enabled', 'delivery_enabled',
    'self_delivery_enabled', 'delivery_radius_m', 'pickup_hold_minutes', 'paused', 'paused_at',
    'service_area');
create trigger vendor_staff_vendor_columns before update on vendors.vendor_staff
  for each row execute function vendors.vendor_columns_guard('phone_e164', 'phone_verified_at',
    'pending_phone_e164', 'pending_challenge_id', 'pending_expires_at');

reset role;
