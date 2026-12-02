-- auth-security-service, step 6 slice 1b (D-083, D-084): the tables the live-session work, the
-- vendor selector and the staff-records workflow need (services/auth-security-service/CLAUDE.md,
-- "Built (step 6, slice 1b)").
--   staff_session_seen   the last time each staff session (Supabase `session_id`) passed
--                        verifyStaffSession, for the 30-minute idle limit (D-084 item 3). Rows
--                        idle past the limit are removed by the service's retention function.
--   vendor_status_cache  each vendor's review status, fed by `vendor.applied` and
--                        `vendor.status_changed` (D-083 item 1, D-084 item 5; consumers at step 9).
--                        No row means the status is unknown: verifyVendorSession is UNAVAILABLE.
--   staff_roles_audit    one row per change the staff-records workflow makes to staff_roles
--                        (D-084 item 4b and readings): the kind, the roles, a SHA-256 of the user
--                        id (never the id or the email) and the run id. Append-only.
-- RLS (docs/RLS_POLICIES.md): authsec.* is system only, forced, as in 0006. Created as
-- svc_auth_owner, so svc_auth_app gets the default privileges (0002). The service only reads
-- staff_roles and the audit table and never writes them, so svc_auth_app keeps select there and
-- loses the rest (staff_roles' 0006 policy is narrowed to select); a trigger makes the audit table
-- refuse UPDATE, DELETE and TRUNCATE for every role, its owner included.
-- The staff-records workflow (D-083 item 4, D-084 item 4; scripts/staff-roles.py, infra/CLAUDE.md
-- "Staff records on staging") works as svc_auth_owner (the migration runner's SET LOCAL ROLE; the
-- owner role cannot log in) with actor kind `system`. RLS is forced and the owner role is
-- NOBYPASSRLS, so it gets its own policies, gated on the same system context: staff_roles in full,
-- staff_roles_audit select and insert only (update and delete revoked from it too: append-only),
-- vendor_staff_index select only. Nothing else is opened to it.

-- Policies are evaluated as the querying role, so the owner role needs EXECUTE on the one ctx
-- helper they name (0003 grants the helpers to the runtime roles only). Granted by the runner,
-- which owns the ctx functions.
grant execute on function ctx.actor_kind() to svc_auth_owner;

set local role svc_auth_owner;

create table authsec.staff_session_seen (
  session_id uuid primary key,
  auth_user_id uuid not null,
  last_seen_at timestamptz not null default now()
);
-- The retention function deletes by age.
create index staff_session_seen_last_seen on authsec.staff_session_seen (last_seen_at);
alter table authsec.staff_session_seen enable row level security;
alter table authsec.staff_session_seen force row level security;

create table authsec.vendor_status_cache (
  vendor_id uuid primary key,
  -- The contract's VendorStatus.
  status text not null check (status in ('applied', 'under_review', 'approved', 'paused',
    'rejected', 'closed')),
  -- The event's occurredAt: the cache's ordering (D-084 readings).
  status_at timestamptz not null,
  event_id uuid not null
);
alter table authsec.vendor_status_cache enable row level security;
alter table authsec.vendor_status_cache force row level security;

create table authsec.staff_roles_audit (
  id uuid primary key default gen_random_uuid(),
  at timestamptz not null default now(),
  change text not null check (change in ('add','role_change','remove')),
  role text check (role in ('owner','support','finance','ops')),
  previous_role text check (previous_role in ('owner','support','finance','ops')),
  user_id_hash text not null check (user_id_hash ~ '^[0-9a-f]{64}$'),
  run_id text not null
);
alter table authsec.staff_roles_audit enable row level security;
alter table authsec.staff_roles_audit force row level security;
-- The runtime role only reads the audit (the workflow writes it, as svc_auth_owner).
revoke insert, update, delete on authsec.staff_roles_audit from svc_auth_app;

-- Append-only for every role: privileges can be re-granted by the table's owner, a trigger holds
-- whatever the grants say. Statement-level, so it fires even when no row matches. Trigger functions
-- run without an EXECUTE check, and new functions are executable by no one (0002).
create function authsec.staff_roles_audit_append_only() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception using errcode = 'P0001', message = 'authsec.staff_roles_audit is append-only';
end
$$;
create trigger staff_roles_audit_append_only
  before update or delete or truncate on authsec.staff_roles_audit
  for each statement execute function authsec.staff_roles_audit_append_only();

-- The service never writes staff_roles (the staff-records workflow does, below): read only.
revoke insert, update, delete on authsec.staff_roles from svc_auth_app;
drop policy staff_roles_system on authsec.staff_roles;
create policy staff_roles_system_read on authsec.staff_roles for select to svc_auth_app
  using ((select ctx.actor_kind()) = 'system');

create policy staff_session_seen_system on authsec.staff_session_seen for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy vendor_status_cache_system on authsec.vendor_status_cache for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy staff_roles_audit_system_read on authsec.staff_roles_audit for select
  to svc_auth_app
  using ((select ctx.actor_kind()) = 'system');

-- The staff-records workflow, as svc_auth_owner (see the top of this file).
revoke update, delete, truncate on authsec.staff_roles_audit from svc_auth_owner;
create policy staff_roles_workflow on authsec.staff_roles for all to svc_auth_owner
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy staff_roles_audit_workflow_read on authsec.staff_roles_audit for select
  to svc_auth_owner
  using ((select ctx.actor_kind()) = 'system');
create policy staff_roles_audit_workflow_insert on authsec.staff_roles_audit for insert
  to svc_auth_owner
  with check ((select ctx.actor_kind()) = 'system');
create policy vendor_staff_index_workflow_read on authsec.vendor_staff_index for select
  to svc_auth_owner
  using ((select ctx.actor_kind()) = 'system');

reset role;
