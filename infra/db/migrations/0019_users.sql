-- user-service, step 7 (docs/BUILD_PLAN.md; services/user-service/CLAUDE.md; docs/ALGORITHMS.md §10,
-- §22; D-079, D-094 to D-100, D-103). The schema `users` and its runtime role exist since 0002.
--   users              one row per customer, kept as a tombstone after closing (§22: the id and
--                      the closing date). Onboarding progress (§10) and the preferences are columns
--                      here, not tables of their own: one row per user either way.
--                      `pending_bsuid` is a WhatsApp BSUID not linked yet (linked only after the
--                      phone's one-time code, moving it to whatsapp_identities).
--   addresses          geocoded addresses (Mapbox, permanent mode, D-103), one default at most.
--   consents           append-only proof of consent, each with its document version.
--   whatsapp_identities  linked BSUIDs (system only).
--   privacy_requests   access, portability and delete requests with their 30-day deadline (§22).
--   erasure_answers    which service answered `privacy.erasure_completed` for a delete request.
--   legal_holds        an open dispute, chargeback or fraud review pausing erasure (§22, D-059).
--   security_emails    the person's email addresses for security mail (D-094 item 1, D-096
--                      item 7, D-099, D-100): pending, confirmed, previous; a dropped one kept 72
--                      hours for the "removed" alert only. Never in a profile, never logged.
--   waitlist           a user whose address is outside the served area (§10), by postal prefix.
--   idempotency        the answer to each keyed write, so a retry answers the same (rule 9).
-- RLS (docs/RLS_POLICIES.md): forced everywhere, one policy per command. Customer tables follow
-- the table summary (own user, system, support/owner staff); the rest are system only. Created as
-- svc_user_owner, so svc_user_app gets only the default privileges (0002), narrowed below.
set local role svc_user_owner;

create table users.users (
  id uuid primary key,
  phone_e164 text unique check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  pending_bsuid text unique check (pending_bsuid ~ '^[A-Za-z0-9._:-]{1,128}$'),
  first_name text check (char_length(first_name) between 1 and 60),
  language text not null default 'en' check (language in ('en', 'fr')),
  status text not null default 'pending'
    check (status in ('pending', 'active', 'suspended', 'closed')),
  onboarding_step text not null default 'NEW' check (onboarding_step in ('NEW', 'LANGUAGE',
    'NAME', 'ADDRESS', 'SETUP_LINK_SENT', 'VERIFIED', 'WALLET_OFFERED', 'ACTIVE')),
  onboarding_data jsonb not null default '{}' check (jsonb_typeof(onboarding_data) = 'object'),
  onboarding_updated_at timestamptz not null default now(),
  reminder_sent_at timestamptz,
  fulfilment_default text check (fulfilment_default in ('delivery', 'pickup')),
  phone_verified_at timestamptz,
  pin_set_at timestamptz,
  -- Set while a security email is held before verification (D-105: required to verify, confirmed
  -- or not; cleared if every one is removed first); kept once verified.
  email_saved_at timestamptz,
  verified_at timestamptz,
  -- Frozen blocks set minus lifted (security.block_set / block_lifted), never below 0; frozen while
  -- above 0.
  frozen_count integer not null default 0 check (frozen_count >= 0),
  closed_at timestamptz,
  close_mode text check (close_mode in ('delete', 'anonymise')),
  created_at timestamptz not null default now(),
  constraint users_one_identity check (phone_e164 is null or pending_bsuid is null),
  -- Never verified without the phone's code, a PIN (D-079) and an email saved (D-105).
  constraint users_verified check (verified_at is null
    or (phone_verified_at is not null and pin_set_at is not null and email_saved_at is not null)),
  constraint users_closed check ((status = 'closed') = (closed_at is not null)
    and (closed_at is null) = (close_mode is null))
);
alter table users.users enable row level security;
alter table users.users force row level security;

create table users.addresses (
  id uuid primary key,
  user_id uuid not null references users.users (id),
  label text check (char_length(label) between 1 and 40),
  line1 text not null check (char_length(line1) between 1 and 120),
  line2 text check (char_length(line2) between 1 and 120),
  city text not null check (char_length(city) between 1 and 80),
  province text not null check (province in ('AB', 'BC', 'MB', 'NB', 'NL', 'NS', 'NT', 'NU',
    'ON', 'PE', 'QC', 'SK', 'YT')),
  postal_code text not null
    check (postal_code ~ '^[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z] [0-9][ABCEGHJ-NPRSTV-Z][0-9]$'),
  country text not null default 'CA' check (country = 'CA'),
  geom extensions.geography(Point, 4326) not null,
  provider_place_id text check (char_length(provider_place_id) between 1 and 200),
  delivery_notes text check (char_length(delivery_notes) between 1 and 200),
  is_default boolean not null default false,
  created_at timestamptz not null default now()
);
create index addresses_user on users.addresses (user_id, created_at, id);
create unique index addresses_one_default on users.addresses (user_id) where is_default;
alter table users.addresses enable row level security;
alter table users.addresses force row level security;

create table users.consents (
  id uuid primary key,
  user_id uuid not null references users.users (id),
  kind text not null check (kind in ('terms', 'privacy', 'marketing_casl')),
  version text not null check (char_length(version) between 1 and 20),
  granted boolean not null,
  method text not null check (method in ('chat', 'web')),
  source text check (char_length(source) between 1 and 60),
  at timestamptz not null default now()
);
create index consents_user on users.consents (user_id, kind, at desc);
alter table users.consents enable row level security;
alter table users.consents force row level security;

create table users.whatsapp_identities (
  bsuid text primary key check (bsuid ~ '^[A-Za-z0-9._:-]{1,128}$'),
  user_id uuid not null references users.users (id),
  -- Linked to an account that already held the number, with its PIN (D-106): removed by "That
  -- wasn't me" (a not_me freeze); a first link (the code alone) is not.
  pin_linked boolean not null default false,
  linked_at timestamptz not null default now()
);
create index whatsapp_identities_user on users.whatsapp_identities (user_id);
alter table users.whatsapp_identities enable row level security;
alter table users.whatsapp_identities force row level security;

create table users.privacy_requests (
  id uuid primary key,
  user_id uuid not null references users.users (id),
  kind text not null check (kind in ('access', 'correct', 'delete', 'portability')),
  status text not null default 'open' check (status in ('open', 'in_progress', 'completed',
    'rejected')),
  mode text check (mode in ('delete', 'anonymise')),
  created_at timestamptz not null default now(),
  -- Answered within 30 days (§22).
  due_at timestamptz not null,
  overdue_flagged_at timestamptz,
  completed_at timestamptz,
  constraint privacy_requests_due check (due_at > created_at
    and due_at <= created_at + interval '30 days'),
  constraint privacy_requests_mode check ((kind = 'delete') = (mode is not null)),
  constraint privacy_requests_completed check ((status = 'completed') = (completed_at is not null))
);
-- One open request per kind, until it is answered or flagged overdue to staff.
create unique index privacy_requests_one_open on users.privacy_requests (user_id, kind)
  where status in ('open', 'in_progress') and overdue_flagged_at is null;
create index privacy_requests_due on users.privacy_requests (created_at) where status = 'open';
alter table users.privacy_requests enable row level security;
alter table users.privacy_requests force row level security;

create table users.erasure_answers (
  request_id uuid not null references users.privacy_requests (id),
  service text not null check (service ~ '^[a-z][a-z0-9-]{1,59}$'),
  answered_at timestamptz not null default now(),
  primary key (request_id, service)
);
alter table users.erasure_answers enable row level security;
alter table users.erasure_answers force row level security;

create table users.legal_holds (
  id uuid primary key,
  user_id uuid not null references users.users (id),
  reason text not null check (reason in ('dispute', 'chargeback', 'fraud')),
  set_at timestamptz not null default now(),
  released_at timestamptz,
  constraint legal_holds_released check (released_at is null or released_at >= set_at)
);
create index legal_holds_user on users.legal_holds (user_id) where released_at is null;
alter table users.legal_holds enable row level security;
alter table users.legal_holds force row level security;

create table users.security_emails (
  -- auth-security's email factor id (`pendingId`, D-096 item 7).
  id uuid primary key,
  user_id uuid not null references users.users (id),
  email text not null check (char_length(email) between 3 and 254 and email ~ '^[^[:space:]@]+@[^[:space:]@]+$'),
  role text not null check (role in ('pending', 'confirmed', 'previous')),
  created_at timestamptz not null default now(),
  -- Dropped (removeEmailAddress): readable 72 hours for the "removed" alert only, then erased.
  removed_at timestamptz
);
create unique index security_emails_one_per_role on users.security_emails (user_id, role)
  where removed_at is null;
alter table users.security_emails enable row level security;
alter table users.security_emails force row level security;

create table users.waitlist (
  user_id uuid primary key references users.users (id),
  -- The forward sortation area only (the first three characters of the postal code).
  postal_prefix text not null check (postal_prefix ~ '^[ABCEGHJ-NPRSTVXY][0-9][ABCEGHJ-NPRSTV-Z]$'),
  created_at timestamptz not null default now()
);
alter table users.waitlist enable row level security;
alter table users.waitlist force row level security;

create table users.idempotency (
  method text not null check (method ~ '^[a-zA-Z]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  user_id uuid,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key)
);
create index idempotency_user on users.idempotency (user_id);
alter table users.idempotency enable row level security;
alter table users.idempotency force row level security;

-- Rights beyond 0002's defaults: append-only tables lose update and delete (docs/RLS_POLICIES.md
-- rule 6), records that are kept lose delete, and nothing here is updated that has no reason to be.
revoke update, delete on users.consents from svc_user_app;
revoke update on users.whatsapp_identities, users.erasure_answers, users.waitlist,
  users.idempotency from svc_user_app;
revoke delete on users.erasure_answers, users.privacy_requests, users.legal_holds
  from svc_user_app;

-- Customer tables (table summary: own user, system, support/owner staff).
create policy users_select on users.users for select to svc_user_app using (
  ((select ctx.actor_kind()) = 'user' and id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'owner'));
create policy users_insert on users.users for insert to svc_user_app with check (
  ((select ctx.actor_kind()) = 'user' and id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy users_update on users.users for update to svc_user_app
  using (((select ctx.actor_kind()) = 'user' and id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'user' and id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system');
create policy users_delete on users.users for delete to svc_user_app
  using ((select ctx.actor_kind()) = 'system');

create policy addresses_select on users.addresses for select to svc_user_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'owner'));
create policy addresses_insert on users.addresses for insert to svc_user_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy addresses_update on users.addresses for update to svc_user_app
  using (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system');
create policy addresses_delete on users.addresses for delete to svc_user_app
  using (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system');

create policy consents_select on users.consents for select to svc_user_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('support', 'owner'));
create policy consents_insert on users.consents for insert to svc_user_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');

-- A customer's own requests (exportData, closeAccount); tracking them is the system's.
create policy privacy_requests_select on users.privacy_requests for select to svc_user_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy privacy_requests_insert on users.privacy_requests for insert to svc_user_app
  with check (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system');
create policy privacy_requests_update on users.privacy_requests for update to svc_user_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy waitlist_select on users.waitlist for select to svc_user_app
  using ((select ctx.actor_kind()) = 'system');
create policy waitlist_insert on users.waitlist for insert to svc_user_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy waitlist_delete on users.waitlist for delete to svc_user_app
  using ((select ctx.actor_kind()) = 'system');

create policy idempotency_select on users.idempotency for select to svc_user_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_insert on users.idempotency for insert to svc_user_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_delete on users.idempotency for delete to svc_user_app
  using ((select ctx.actor_kind()) = 'system');

-- System only.
create policy whatsapp_identities_select on users.whatsapp_identities for select to svc_user_app
  using ((select ctx.actor_kind()) = 'system');
create policy whatsapp_identities_insert on users.whatsapp_identities for insert to svc_user_app
  with check ((select ctx.actor_kind()) = 'system');
create policy whatsapp_identities_delete on users.whatsapp_identities for delete to svc_user_app
  using ((select ctx.actor_kind()) = 'system');

create policy erasure_answers_select on users.erasure_answers for select to svc_user_app
  using ((select ctx.actor_kind()) = 'system');
create policy erasure_answers_insert on users.erasure_answers for insert to svc_user_app
  with check ((select ctx.actor_kind()) = 'system');

create policy legal_holds_select on users.legal_holds for select to svc_user_app
  using ((select ctx.actor_kind()) = 'system');
create policy legal_holds_insert on users.legal_holds for insert to svc_user_app
  with check ((select ctx.actor_kind()) = 'system');
create policy legal_holds_update on users.legal_holds for update to svc_user_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

create policy security_emails_select on users.security_emails for select to svc_user_app
  using ((select ctx.actor_kind()) = 'system');
create policy security_emails_insert on users.security_emails for insert to svc_user_app
  with check ((select ctx.actor_kind()) = 'system');
create policy security_emails_update on users.security_emails for update to svc_user_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');
create policy security_emails_delete on users.security_emails for delete to svc_user_app
  using ((select ctx.actor_kind()) = 'system');

reset role;
