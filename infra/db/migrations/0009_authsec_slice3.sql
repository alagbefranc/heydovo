-- auth-security-service, step 6 slice 3: link creation, one-time codes, freezes and lifts
-- (services/auth-security-service/CLAUDE.md, "Owns" and "Built (step 6, slice 3)").
--   secure_links     gains issued_by (the service that asked for the link: the link cap counts per
--                    issuer, and a resent `not_me` voids only resent ones, D-081 C12, C13), the
--                    issuer's idempotency_key (a retried create re-keys the same link), and
--                    voided_at (a freeze or a resend voided it; voiding also sets used_at, so every
--                    single-use check already refuses it).
--   blocks           gains cause (why a freeze was set: only the owner's own `not_me` so far; the
--                    owner may lift only that one) and lift_key (a staff lift's idempotency key).
--                    lifted_by and reason (0006) now hold the staff member and the lift's reason.
--   otp_challenges   one-time codes (docs/ALGORITHMS.md §9): only HMAC-SHA256(OTP_PEPPER, id:code),
--                    5 minutes (15 at most, the setting's ceiling), 5 tries (10 at most), single
--                    use, bound to the link it was started on (none only for vendor-service's
--                    `vendor_staff_phone`), the send limit counted per number.
--   security_events  an append-only record of each freeze and lift (§18): no code, PIN, token,
--                    hash or approval id in `detail`. A trigger refuses update, delete and truncate
--                    for every role; another makes a consumed code final.
-- RLS (docs/RLS_POLICIES.md): authsec.* is system only, forced; one policy per new table, for
-- svc_auth_app as actor kind `system`. Created as svc_auth_owner, so svc_auth_app gets the default
-- privileges (0002), less DELETE on otp_challenges and less UPDATE and DELETE on security_events.
set local role svc_auth_owner;

alter table authsec.secure_links
  add column issued_by text check (issued_by in ('order-booking-service',
    'wallet-payments-service', 'agent-orchestrator', 'notification-service',
    'mcp-connector-service', 'vendor-service')),
  add column idempotency_key text check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  add column voided_at timestamptz,
  add constraint secure_links_issued check ((issued_by is null) = (idempotency_key is null)),
  add constraint secure_links_voided check (voided_at is null or used_at is not null);
create unique index secure_links_issued_key on authsec.secure_links (issued_by, idempotency_key)
  where idempotency_key is not null;
-- The link cap counts by user, purpose and issuer over the last hour or day.
create index secure_links_user_purpose on authsec.secure_links (user_id, purpose, created_at);

alter table authsec.blocks
  add column cause text check (cause in ('not_me')),
  add column lift_key text check (lift_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  add constraint blocks_cause check (cause is null or kind = 'frozen'),
  add constraint blocks_lift_key check (lift_key is null or lifted_by is not null);

create table authsec.otp_challenges (
  id uuid primary key,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  user_id uuid,
  link_id uuid references authsec.secure_links (id),
  purpose text not null check (purpose in ('setup', 'pin_reset', 'reverify', 'privacy',
    'vendor_staff_phone', 'muse_link', 'unfreeze')),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts integer not null default 0 check (attempts between 0 and 10),
  consumed_at timestamptz,
  constraint otp_challenges_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '15 minutes'),
  -- A secure page's code is bound to its link and its user; only vendor-service's has neither.
  constraint otp_challenges_link check (
    (purpose = 'vendor_staff_phone' and link_id is null and user_id is null)
    or (purpose <> 'vendor_staff_phone' and link_id is not null and user_id is not null)),
  constraint otp_challenges_key unique (phone_e164, idempotency_key)
);
-- The send limit counts a number's codes over the window.
create index otp_challenges_phone on authsec.otp_challenges (phone_e164, created_at);
alter table authsec.otp_challenges enable row level security;
alter table authsec.otp_challenges force row level security;

create table authsec.security_events (
  id uuid primary key,
  subject_type text not null check (subject_type in ('user', 'staff_phone')),
  subject_id text not null check (char_length(subject_id) between 1 and 64),
  kind text not null check (kind in ('frozen', 'unfrozen', 'block_lifted')),
  detail jsonb not null default '{}' check (jsonb_typeof(detail) = 'object'
    and octet_length(detail::text) <= 4096),
  at timestamptz not null default now()
);
create index security_events_subject on authsec.security_events (subject_type, subject_id, at);
alter table authsec.security_events enable row level security;
alter table authsec.security_events force row level security;

-- A consumed code is final (docs/RLS_POLICIES.md): grants alone cannot say so, a trigger holds for
-- every role. The service's statements only ever update a row whose consumed_at is null.
create function authsec.otp_challenges_consumed_final() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.consumed_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec.otp_challenges: a consumed code is final';
  end if;
  return new;
end
$$;
create trigger otp_challenges_consumed_final
  before update on authsec.otp_challenges
  for each row execute function authsec.otp_challenges_consumed_final();

-- security_events is append-only for every role, whatever the grants (as 0007's audit table).
-- Statement-level, so it fires even when no row matches. Trigger functions run without an EXECUTE
-- check, and new functions are executable by no one (0002).
create function authsec.security_events_append_only() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception using errcode = 'P0001', message = 'authsec.security_events is append-only';
end
$$;
create trigger security_events_append_only
  before update or delete or truncate on authsec.security_events
  for each statement execute function authsec.security_events_append_only();

-- Codes are never deleted by the service (retention is a later job, §22); the record of freezes
-- and lifts is never changed or deleted by it.
revoke delete on authsec.otp_challenges from svc_auth_app;
revoke update, delete on authsec.security_events from svc_auth_app;

create policy otp_challenges_system on authsec.otp_challenges for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy security_events_system on authsec.security_events for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
