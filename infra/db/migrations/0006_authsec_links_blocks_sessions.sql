-- auth-security-service, step 6 slice 1 (D-082 item 4): the tables `resolveLink`, the three
-- session checks and `listBlocks` read (services/auth-security-service/CLAUDE.md, "Owns" and
-- "Added data and logic"). No PIN, OTP, factor or approval table yet.
--   secure_links        a secure link, found only by the SHA-256 of its token (hex); the raw
--                       token is never stored (docs/ALGORITHMS.md §8). otp_required and
--                       otp_verified_at serve resolveLink's `otpRequired` / `otpVerifiedAt`.
--   blocks              every block of §18 on a user or a staff phone.
--   staff_roles         Hey Dovo staff: the role, and the sign-in email the owner's invite wrote,
--                       which the gateway matches to the Access sign-in (D-080).
--   vendor_staff_index  vendor membership per sign-in (synced later from vendor-service events).
-- RLS (docs/RLS_POLICIES.md, table summary): authsec.* is system only. Forced, so the owner role
-- is held to it too; one policy per table, for the runtime role, as actor kind `system`. Created
-- as svc_auth_owner, so svc_auth_app gets only the default privileges (0002).
set local role svc_auth_owner;

create table authsec.secure_links (
  id uuid primary key,
  token_hash text not null unique check (token_hash ~ '^[0-9a-f]{64}$'),
  user_id uuid not null,
  purpose text not null check (purpose in ('setup', 'pin_approve', 'pin_reset', 'topup',
    'pay_link', 'track', 'privacy', 'not_me', 'muse_link', 'clients', 'unfreeze')),
  ref_type text check (ref_type in ('order', 'booking')),
  ref_id uuid,
  amount_cents integer check (amount_cents > 0),
  summary_hash text check (summary_hash ~ '^[a-f0-9]{64}$'),
  otp_required boolean not null default false,
  otp_verified_at timestamptz,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint secure_links_ref check ((ref_type is null) = (ref_id is null)),
  constraint secure_links_pin_approve_bound check (purpose <> 'pin_approve'
    or (ref_type is not null and amount_cents is not null and summary_hash is not null)),
  constraint secure_links_expiry check (expires_at > created_at)
);
create index secure_links_user on authsec.secure_links (user_id, created_at);
alter table authsec.secure_links enable row level security;
alter table authsec.secure_links force row level security;

create table authsec.blocks (
  id uuid primary key,
  subject_type text not null check (subject_type in ('user', 'staff_phone')),
  subject_id text not null,
  -- The contract's BlockKind. `coded_lock` goes with the D-081 contract change (C7), and this
  -- check with it, in a later migration.
  kind text not null check (kind in ('locked', 'reset_required', 'post_reset_cap', 'sim_change',
    'frozen', 'inactive_reset', 'step_up', 'coded_lock', 'staff_phone_frozen')),
  set_at timestamptz not null default now(),
  until timestamptz,
  lifted_at timestamptz,
  lifted_by uuid,
  reason text check (char_length(reason) between 1 and 500),
  constraint blocks_subject check (
    (subject_type = 'user'
      and subject_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
      and kind not in ('step_up', 'staff_phone_frozen'))
    or (subject_type = 'staff_phone' and subject_id ~ '^\+[1-9][0-9]{6,14}$'
      and kind in ('step_up', 'staff_phone_frozen'))),
  constraint blocks_until check (until is null or until > set_at),
  constraint blocks_lifted check (lifted_at is null or lifted_at >= set_at),
  constraint blocks_lifted_by check (lifted_by is null or lifted_at is not null)
);
create index blocks_subject on authsec.blocks (subject_type, subject_id, set_at desc);
alter table authsec.blocks enable row level security;
alter table authsec.blocks force row level security;

create table authsec.staff_roles (
  auth_user_id uuid primary key,
  role text not null check (role in ('owner', 'support', 'finance', 'ops')),
  email text not null check (char_length(email) <= 320 and email ~ '^[^@[:space:]]+@[^@[:space:]]+$'),
  created_at timestamptz not null default now()
);
-- One staff record per sign-in address, whatever its case: the gateway matches it to the Access
-- sign-in without case (D-080). The service also refuses a record whose address the contract would
-- not accept (src/sessions.ts), since a database check cannot match the contract's rule exactly.
create unique index staff_roles_email on authsec.staff_roles (lower(email));
alter table authsec.staff_roles enable row level security;
alter table authsec.staff_roles force row level security;

create table authsec.vendor_staff_index (
  auth_user_id uuid not null,
  vendor_id uuid not null,
  staff_id uuid not null,
  role text not null check (role in ('owner', 'manager', 'staff')),
  location_ids uuid[] not null default '{}'
    check (cardinality(location_ids) <= 50 and array_position(location_ids, null) is null),
  synced_at timestamptz not null default now(),
  primary key (auth_user_id, vendor_id),
  constraint vendor_staff_index_staff unique (vendor_id, staff_id)
);
alter table authsec.vendor_staff_index enable row level security;
alter table authsec.vendor_staff_index force row level security;

create policy secure_links_system on authsec.secure_links for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy blocks_system on authsec.blocks for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy staff_roles_system on authsec.staff_roles for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy vendor_staff_index_system on authsec.vendor_staff_index for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
