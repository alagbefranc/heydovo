-- auth-security-service, step 6 slice 2 (D-082 items 2 and 4, D-004, D-005): the PIN
-- (services/auth-security-service/CLAUDE.md, "Owns" and "Built (step 6, slice 2)").
--   pins           one PIN per user: the argon2id PHC string and the version of the pepper it used
--                  (docs/ALGORITHMS.md §7, docs/ENV.md rotation), the consecutive wrong tries, LOCKED
--                  (locked_at) and RESET_REQUIRED (reset_required_at), when it was set and reset, and
--                  the last successful check and wallet spend (the first-spend and 90-day rules).
--                  Never the PIN, never the pepper. The post-reset cap and the SIM-change block live
--                  in authsec.blocks (§18: one place for every block), not in this table.
--   pin_approvals  a one-time approval recorded by a right PIN on a `pin_approve` link (§8, D-005):
--                  bound to the user, the ref, the amount and the summary hash, 10 minutes, redeemed
--                  once by the wallet, never once voided, and only while the user's PIN is usable
--                  and no freeze is active. Only the SHA-256 of the approval id is stored (the id
--                  travels in `pin.verified`), as a link keeps only its token's hash.
-- RLS (docs/RLS_POLICIES.md): authsec.* is system only, forced, as in 0006 and 0007; one policy per
-- table, for svc_auth_app as actor kind `system`. Created as svc_auth_owner, so svc_auth_app gets the
-- default privileges (0002), less DELETE on both tables.
set local role svc_auth_owner;

create table authsec.pins (
  user_id uuid primary key,
  -- A PHC string; the service checks the exact parameters (m=19456, t=2, p=1) before verifying.
  pin_hash text not null check (pin_hash ~
    '^\$argon2id\$v=19\$m=[0-9]{1,8},t=[0-9]{1,3},p=[0-9]{1,2}\$[A-Za-z0-9+/]{11,64}\$[A-Za-z0-9+/]{22,86}$'),
  pepper_version smallint not null check (pepper_version between 1 and 9),
  set_at timestamptz not null default now(),
  failed_attempts integer not null default 0 check (failed_attempts between 0 and 5),
  locked_at timestamptz,
  reset_required_at timestamptz,
  reset_at timestamptz,
  last_verified_at timestamptz,
  last_spend_at timestamptz,
  -- LOCKED is 5 wrong tries in a row, and only then (src/db.ts PIN_FAILED_SQL).
  constraint pins_locked check ((locked_at is null) = (failed_attempts < 5)),
  constraint pins_spend check (last_spend_at is null or last_verified_at is not null)
);
alter table authsec.pins enable row level security;
alter table authsec.pins force row level security;

create table authsec.pin_approvals (
  id uuid primary key,
  approval_hash text not null unique check (approval_hash ~ '^[0-9a-f]{64}$'),
  -- One approval per link: a link is used once.
  link_id uuid not null unique,
  user_id uuid not null,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  amount_cents integer not null check (amount_cents > 0),
  summary_hash text not null check (summary_hash ~ '^[a-f0-9]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  -- Set when the approval may no longer be redeemed (a freeze, an exposure: voiding comes with them).
  voided_at timestamptz,
  redeem_key text check (redeem_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  constraint pin_approvals_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '10 minutes'),
  constraint pin_approvals_redeemed check ((redeemed_at is null) = (redeem_key is null))
);
-- The post-reset cap sums a user's approvals since the cap began (src/db.ts APPROVAL_SPENT_SQL).
create index pin_approvals_user on authsec.pin_approvals (user_id, created_at);
alter table authsec.pin_approvals enable row level security;
alter table authsec.pin_approvals force row level security;

-- The service never deletes either table's rows (retention and erasure are later jobs, §22).
revoke delete on authsec.pins, authsec.pin_approvals from svc_auth_app;

create policy pins_system on authsec.pins for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy pin_approvals_system on authsec.pin_approvals for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
