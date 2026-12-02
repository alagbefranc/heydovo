-- auth-security-service, step 6 slice 5: vendor action links, action records and the step-up hour
-- (docs/ALGORITHMS.md §8, §14, §17, §18; D-074, D-081 A1, A2, C7, C10, C11, D-082 3.9;
-- services/auth-security-service/CLAUDE.md, "Built (step 6, slice 5)").
--   vendor_action_links  the vendor's one-tap action link: only the SHA-256 of its token; bound to
--                        one staff member and phone, one vendor and location, and one action
--                        (ready on an order, or a store's pause, which names no order); one use;
--                        voided (`used_at` and `voided_at` together, so every single-use check
--                        refuses it) by a fresh link for the same step, the order's events, the
--                        staff member's removal and a step-up hour starting on that number.
--   action_records       one per recipient phone of a message that invites a vendor action: only
--                        the SHA-256 of its button token (the code is gone, D-081 A2); the staff
--                        member it was sent to; the actions it answers; one use; voided as the
--                        links are (any staff change for that member voids both).
--   command_signals      each plain decline and each command for a ref that is not pending, per
--                        number, with the caller's key (a retry adds nothing): what starts a step-up
--                        hour (three declines in 30 minutes, five such commands in an hour). The
--                        hour itself is a `step_up` row in `blocks` (§18's one place), so there is
--                        no `command_guards` table; `coded_lock_until` and `wrong_codes` are gone
--                        with the codes (D-081 C7). A row can be deleted only once past the
--                        longest window that counts it (60 minutes): the retention job
--                        (removeOldCommandSignals) can never erase a live signal.
--   blocks               the `coded_lock` kind goes (D-081 C7): nothing ever wrote it.
-- RLS (docs/RLS_POLICIES.md): authsec.* is system only, forced; for svc_auth_app as actor kind
-- `system`, one policy for each of the links and records, and on command_signals one for reading,
-- one for adding and one for deleting only rows past the window. Created as svc_auth_owner, so
-- svc_auth_app gets the default privileges (0002), less DELETE on the links and records, less
-- UPDATE on command_signals, and UPDATE on the links and records only of the token hash (a retry's
-- re-key) and the use and voiding; a trigger keeps a used link or record final for every role.
set local role svc_auth_owner;

create table authsec.vendor_action_links (
  id uuid primary key,
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  action text not null check (action in ('ready', 'pause')),
  staff_id uuid not null,
  vendor_id uuid not null,
  location_id uuid not null,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  order_id uuid,
  issued_by text not null check (issued_by in ('order-booking-service', 'vendor-service')),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  voided_at timestamptz,
  -- A ready link names its order and comes from order-booking; a pause names none and comes from
  -- vendor-service (D-081 C10). A pause lives 10 minutes (§8), a ready link at most 12 hours.
  constraint vendor_action_links_bound check (
    (action = 'ready' and order_id is not null and issued_by = 'order-booking-service'
      and expires_at <= created_at + interval '12 hours')
    or (action = 'pause' and order_id is null and issued_by = 'vendor-service'
      and expires_at <= created_at + interval '10 minutes')),
  constraint vendor_action_links_expiry check (expires_at > created_at),
  constraint vendor_action_links_voided check (voided_at is null or used_at is not null),
  constraint vendor_action_links_hash unique (token_hash),
  constraint vendor_action_links_key unique (issued_by, idempotency_key)
);
-- A step-up hour voids a number's links; a fresh link voids the same phone's earlier ones.
create index vendor_action_links_phone on authsec.vendor_action_links (phone_e164, created_at);
-- An order's events void its links.
create index vendor_action_links_order on authsec.vendor_action_links (order_id)
  where order_id is not null;
-- Removing a staff member voids their links.
create index vendor_action_links_staff on authsec.vendor_action_links (vendor_id, staff_id);
alter table authsec.vendor_action_links enable row level security;
alter table authsec.vendor_action_links force row level security;

create table authsec.action_records (
  id uuid primary key,
  button_token_hash text not null check (button_token_hash ~ '^[0-9a-f]{64}$'),
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  staff_id uuid not null,
  actions text[] not null check (cardinality(actions) between 1 and 2
    and array_position(actions, null) is null
    and actions <@ array['accept', 'decline', 'ready', 'picked', 'pause', 'resume',
      'customer_cancel', 'not_me']::text[]),
  ref_type text check (ref_type in ('order', 'booking', 'location')),
  ref_id uuid,
  issued_by text not null check (issued_by in ('agent-orchestrator', 'notification-service')),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  voided_at timestamptz,
  constraint action_records_ref check ((ref_type is null) = (ref_id is null)),
  constraint action_records_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '12 hours'),
  constraint action_records_voided check (voided_at is null or used_at is not null),
  constraint action_records_hash unique (button_token_hash),
  constraint action_records_key unique (issued_by, idempotency_key)
);
create index action_records_phone on authsec.action_records (phone_e164, created_at);
-- An order's or booking's events void its records.
create index action_records_ref on authsec.action_records (ref_type, ref_id)
  where ref_id is not null;
-- Any staff change for a member voids their records.
create index action_records_staff on authsec.action_records (staff_id);
alter table authsec.action_records enable row level security;
alter table authsec.action_records force row level security;

create table authsec.command_signals (
  id uuid primary key,
  phone_e164 text not null check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  kind text not null check (kind in ('plain_decline', 'unknown_ref')),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  at timestamptz not null default now(),
  constraint command_signals_key unique (phone_e164, idempotency_key)
);
-- The thresholds count one number's signals of one kind over the last 30 or 60 minutes.
create index command_signals_phone on authsec.command_signals (phone_e164, kind, at);
alter table authsec.command_signals enable row level security;
alter table authsec.command_signals force row level security;

-- A used (or voided) link or record is final, for every role: grants alone cannot say so. The
-- service's statements only ever update an open row.
create function authsec.vendor_actions_used_final() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.used_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a used vendor link or action record is final';
  end if;
  return new;
end
$$;
create trigger vendor_action_links_used_final
  before update on authsec.vendor_action_links
  for each row execute function authsec.vendor_actions_used_final();
create trigger action_records_used_final
  before update on authsec.action_records
  for each row execute function authsec.vendor_actions_used_final();

revoke update, delete on authsec.vendor_action_links from svc_auth_app;
grant update (token_hash, used_at, voided_at) on authsec.vendor_action_links to svc_auth_app;
revoke update, delete on authsec.action_records from svc_auth_app;
grant update (button_token_hash, used_at, voided_at) on authsec.action_records to svc_auth_app;
-- Signals are added and counted, never changed, and deleted only past the window (the delete
-- policy below).
revoke update on authsec.command_signals from svc_auth_app;

create policy vendor_action_links_system on authsec.vendor_action_links for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy action_records_system on authsec.action_records for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy command_signals_system_read on authsec.command_signals for select to svc_auth_app
  using ((select ctx.actor_kind()) = 'system');
create policy command_signals_system_add on authsec.command_signals for insert to svc_auth_app
  with check ((select ctx.actor_kind()) = 'system');
-- Retention: only rows older than the longest window that counts them (src/vendor-actions.ts
-- SIGNAL_RETENTION_MINUTES); a younger row is invisible to the delete.
create policy command_signals_system_retention on authsec.command_signals for delete
  to svc_auth_app
  using ((select ctx.actor_kind()) = 'system' and at < now() - interval '60 minutes');

-- D-081 C7: the typed-code lock goes, and its block kind with it. Nothing ever set it, so no row
-- holds it; if one did, this fails rather than drop it silently.
alter table authsec.blocks drop constraint blocks_kind_check;
alter table authsec.blocks add constraint blocks_kind_check check (kind in ('locked',
  'reset_required', 'post_reset_cap', 'sim_change', 'frozen', 'inactive_reset', 'step_up',
  'staff_phone_frozen'));

reset role;
