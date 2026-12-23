-- admin-service, step 19 (docs/BUILD_PLAN.md; services/admin-service/CLAUDE.md; docs/ALGORITHMS.md
-- §18, §20; D-026, D-036, D-038, D-057, D-059). The schema `admin` and its runtime role exist since
-- 0002, its outbox and processed_events since 0004.
--   settings           one row per setting changed from its default (a leaf of the contract's
--                      `Settings`), versioned. The whole value is published to the KV cache.
--   feature_flags      flags with their rules (cities, percentage, providers), versioned.
--   launch_regions     the areas served.
--   takeover_sessions  a conversation handed to a person: asked for, taken, ended.
--   audit_log          who did what to what, append-only.
--   review_items       the review queue (§18), with deadlines and assignment.
--   endings            what the events said has ended, remembered for 30 days: queues do not keep
--                      order, so an ending can arrive before what it ends.
--   idempotency        the answer to each keyed write (golden rule 9), per staff member.
-- No `refund_approvals`: staff approve from their own session against auth-security, which alone
-- records and redeems approvals (§20, D-026, D-088).
-- RLS (docs/RLS_POLICIES.md, "admin.*" and "admin.audit_log"): forced everywhere, one policy per
-- command, each for svc_admin_app alone. Created as svc_admin_owner, so svc_admin_app gets only the
-- default privileges (0002), narrowed below.
set local role svc_admin_owner;

create table admin.settings (
  -- The path in `Settings` (packages/contracts settings.changed: SettingKey).
  key text primary key
    check (key ~ '^[a-z][A-Za-z0-9]*(\.[a-z][A-Za-z0-9]*)*$' and char_length(key) <= 100),
  value jsonb not null,
  version integer not null check (version > 0),
  updated_by uuid not null,
  updated_at timestamptz not null
);

create table admin.feature_flags (
  key text primary key check (key ~ '^[a-z][a-z0-9_.:-]*$' and char_length(key) <= 100),
  enabled boolean not null,
  rules jsonb not null check (jsonb_typeof(rules) = 'object'),
  version integer not null check (version > 0),
  updated_by uuid not null,
  updated_at timestamptz not null
);

create table admin.launch_regions (
  id uuid primary key,
  name text not null unique check (char_length(name) between 1 and 100),
  polygon extensions.geography(Polygon, 4326) not null,
  active boolean not null default false,
  updated_by uuid not null,
  updated_at timestamptz not null default now()
);
create index launch_regions_polygon on admin.launch_regions using gist (polygon) where active;

create table admin.takeover_sessions (
  id uuid primary key,
  conversation_id uuid not null,
  user_id uuid not null,
  -- Why it went to a person (handoff.requested), and how it ended (handoff.ended).
  reason text not null check (reason ~ '^[a-z_]{1,40}$'),
  requested_at timestamptz not null,
  -- The staff member who took it, once one does.
  staff_id uuid,
  started_at timestamptz,
  ended_at timestamptz,
  end_reason text check (end_reason ~ '^[a-z_]{1,40}$'),
  constraint takeover_sessions_taken check ((staff_id is null) = (started_at is null)),
  constraint takeover_sessions_ended check ((ended_at is null) = (end_reason is null))
);
create index takeover_sessions_open on admin.takeover_sessions (conversation_id, requested_at)
  where ended_at is null;
create index takeover_sessions_user on admin.takeover_sessions (user_id);

create table admin.audit_log (
  id uuid primary key,
  actor_kind text not null check (actor_kind in ('user', 'vendor', 'staff', 'system', 'agent')),
  actor_id uuid,
  action text not null check (action ~ '^[a-z][a-z_.]{1,79}$'),
  target_type text not null check (target_type ~ '^[a-z][a-z_]{1,39}$'),
  target_id text not null check (char_length(target_id) between 1 and 200),
  before jsonb,
  after jsonb,
  -- The staff member's address. Null until the gateway passes it on (a contract change).
  ip inet,
  correlation_id uuid not null,
  at timestamptz not null
);
create index audit_log_at on admin.audit_log (at, id);
create index audit_log_target on admin.audit_log (target_type, target_id, at);
create index audit_log_actor on admin.audit_log (actor_id, at);

create table admin.review_items (
  id uuid primary key,
  kind text not null check (kind in ('sim_change', 'not_me', 'vendor_command_lock',
    'exposure_limit', 'chargeback', 'inactive_reset', 'photo_refund_review',
    'wallet_close_remainder', 'erasure_overdue')),
  subject_type text not null check (subject_type in ('user', 'staff_phone', 'vendor', 'order',
    'booking', 'chargeback_case')),
  -- An id, or the phone number when the subject is a staff phone (the contract's ReviewItem).
  subject_id text not null,
  opened_by jsonb not null check (jsonb_typeof(opened_by) = 'object'),
  -- What set it off (src/events.ts, for example "frozen:not_me"): while an item is unresolved the
  -- same alarm about the same subject opens no second one.
  alarm text not null check (alarm ~ '^[a-z0-9_:-]{1,100}$'),
  reason text not null check (char_length(reason) between 1 and 500),
  status text not null default 'open' check (status in ('open', 'in_review', 'resolved')),
  assignee_id uuid,
  sla_due_at timestamptz not null,
  -- When the sweep last reported it past its deadline.
  sla_reported_at timestamptz,
  -- A chargeback's own deadline: Stripe's, for the evidence.
  evidence_due_at timestamptz,
  resolution text check (char_length(resolution) between 1 and 1000),
  -- The staff member; null on a chargeback that closed by itself, when Stripe closed the case.
  resolved_by uuid,
  created_at timestamptz not null,
  resolved_at timestamptz,
  constraint review_items_subject check (
    case when subject_type = 'staff_phone' then subject_id ~ '^\+[1-9][0-9]{6,14}$'
      else subject_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' end),
  constraint review_items_evidence check ((kind = 'chargeback') = (evidence_due_at is not null)),
  constraint review_items_assigned check (
    status = 'resolved' or (status = 'open') = (assignee_id is null)),
  constraint review_items_resolved check (
    (status = 'resolved') = (resolved_at is not null)
    and (resolved_at is null) = (resolution is null)
    and case when resolved_at is null then resolved_by is null
      else kind = 'chargeback' or resolved_by is not null end)
);
create index review_items_queue on admin.review_items (sla_due_at, id);
create index review_items_overdue on admin.review_items (sla_due_at)
  where status <> 'resolved';
create index review_items_subject on admin.review_items (subject_type, subject_id);
create index review_items_assignee on admin.review_items (assignee_id, sla_due_at);

create table admin.endings (
  -- 'handoff', 'chargeback', or the kind of a block that was lifted.
  topic text not null check (topic ~ '^[a-z_]{1,40}$'),
  -- The conversation, the case, or the block's subject (a staff phone's number for its blocks).
  subject_id text not null check (char_length(subject_id) between 1 and 60),
  ended_at timestamptz not null,
  outcome text not null check (outcome ~ '^[a-z_]{1,40}$'),
  created_at timestamptz not null default now(),
  primary key (topic, subject_id, ended_at)
);
create index endings_created on admin.endings (created_at);

create table admin.idempotency (
  -- Whose key it is: two staff members' equal keys are two requests.
  staff_id uuid not null,
  method text not null check (method ~ '^[a-zA-Z]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (staff_id, method, idempotency_key)
);
create index idempotency_created on admin.idempotency (created_at);

alter table admin.settings enable row level security;
alter table admin.settings force row level security;
alter table admin.feature_flags enable row level security;
alter table admin.feature_flags force row level security;
alter table admin.launch_regions enable row level security;
alter table admin.launch_regions force row level security;
alter table admin.takeover_sessions enable row level security;
alter table admin.takeover_sessions force row level security;
alter table admin.audit_log enable row level security;
alter table admin.audit_log force row level security;
alter table admin.review_items enable row level security;
alter table admin.review_items force row level security;
alter table admin.endings enable row level security;
alter table admin.endings force row level security;
alter table admin.idempotency enable row level security;
alter table admin.idempotency force row level security;

-- Rights beyond 0002's defaults: the audit log is append-only (Global rules, 6); nothing here is
-- deleted but keyed answers and endings past their 30 days, which are never changed.
revoke update, delete on admin.audit_log from svc_admin_app;
revoke update on admin.idempotency, admin.endings from svc_admin_app;
revoke delete on admin.settings, admin.feature_flags, admin.launch_regions,
  admin.takeover_sessions, admin.review_items from svc_admin_app;

-- `app.user_id` is the signed-in staff member's own id in every staff transaction (src/db.ts), so
-- a row that says who changed it can only say the caller.

-- settings and feature_flags: the owner role alone (docs/AUTH.md §7); system reads them to publish.
create policy settings_select on admin.settings for select to svc_admin_app using (
  ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner')
  or (select ctx.actor_kind()) = 'system');
create policy settings_insert on admin.settings for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner'
    and updated_by = (select ctx.user_id()));
create policy settings_update on admin.settings for update to svc_admin_app
  using ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner')
  with check ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner'
    and updated_by = (select ctx.user_id()));

create policy feature_flags_select on admin.feature_flags for select to svc_admin_app using (
  ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner')
  or (select ctx.actor_kind()) = 'system');
create policy feature_flags_insert on admin.feature_flags for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner'
    and updated_by = (select ctx.user_id()));
create policy feature_flags_update on admin.feature_flags for update to svc_admin_app
  using ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner')
  with check ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner'
    and updated_by = (select ctx.user_id()));

-- launch_regions: every staff role reads; the owner changes them.
create policy launch_regions_select on admin.launch_regions for select to svc_admin_app
  using ((select ctx.actor_kind()) in ('staff', 'system'));
create policy launch_regions_insert on admin.launch_regions for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner'
    and updated_by = (select ctx.user_id()));
create policy launch_regions_update on admin.launch_regions for update to svc_admin_app
  using ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner')
  with check ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) = 'owner'
    and updated_by = (select ctx.user_id()));

-- takeover_sessions: opened and ended by system (the handoff events); the roles that work in
-- conversations read them and take them, each in their own name (docs/AUTH.md §7).
create policy takeover_sessions_select on admin.takeover_sessions for select to svc_admin_app using (
  ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'ops', 'owner'))
  or (select ctx.actor_kind()) = 'system');
create policy takeover_sessions_insert on admin.takeover_sessions for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'system');
create policy takeover_sessions_update on admin.takeover_sessions for update to svc_admin_app
  using (((select ctx.actor_kind()) = 'staff'
      and (select ctx.staff_role()) in ('support', 'ops', 'owner'))
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'staff'
      and (select ctx.staff_role()) in ('support', 'ops', 'owner')
      and staff_id = (select ctx.user_id()))
    or (select ctx.actor_kind()) = 'system');

-- audit_log: finance, ops and owner read; system alone writes (docs/RLS_POLICIES.md). A staff
-- member's own request writes its one line as system inside a savepoint of the same transaction
-- (src/db.ts), so the line commits with the change it records or not at all: a second use of
-- D-127's exception, for admin.audit_log only (owner, 2026-12-23). `app.user_id` stays theirs
-- there, and a line written for a staff member must name them.
create policy audit_log_select on admin.audit_log for select to svc_admin_app using (
  (select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('finance', 'ops', 'owner'));
create policy audit_log_insert on admin.audit_log for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'system' and ((select ctx.user_id()) is null
    or (actor_kind = 'staff' and actor_id = (select ctx.user_id()))));

-- review_items: system opens them from events, reports them overdue, notes what became of their
-- cause and closes a chargeback with its case; each staff role sees and works on its own kinds
-- (src/reviews.ts KINDS_BY_ROLE, kept equal by test/integration).
create policy review_items_select on admin.review_items for select to svc_admin_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'staff' and case (select ctx.staff_role())
    when 'owner' then true
    when 'support' then kind in ('sim_change', 'not_me', 'vendor_command_lock', 'exposure_limit',
      'inactive_reset', 'photo_refund_review', 'erasure_overdue')
    when 'finance' then kind in ('chargeback', 'photo_refund_review', 'wallet_close_remainder')
    when 'ops' then kind = 'vendor_command_lock'
    else false end));
create policy review_items_insert on admin.review_items for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'system');
-- The kind never changes (the trigger below), so the row chosen decides; what staff resolve, they
-- resolve in their own name.
create policy review_items_update on admin.review_items for update to svc_admin_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'staff' and case (select ctx.staff_role())
    when 'owner' then true
    when 'support' then kind in ('sim_change', 'not_me', 'vendor_command_lock', 'exposure_limit',
      'inactive_reset', 'photo_refund_review', 'erasure_overdue')
    when 'finance' then kind in ('chargeback', 'photo_refund_review', 'wallet_close_remainder')
    when 'ops' then kind = 'vendor_command_lock'
    else false end))
  with check ((select ctx.actor_kind()) = 'system' or ((select ctx.actor_kind()) = 'staff'
    and (status <> 'resolved' or resolved_by = (select ctx.user_id()))));

-- endings: system only (the events write and read them, the daily job purges them).
create policy endings_select on admin.endings for select to svc_admin_app
  using ((select ctx.actor_kind()) = 'system');
create policy endings_insert on admin.endings for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'system');
create policy endings_delete on admin.endings for delete to svc_admin_app
  using ((select ctx.actor_kind()) = 'system');

-- idempotency: a staff member's own keyed answers; system purges them.
create policy idempotency_select on admin.idempotency for select to svc_admin_app using (
  ((select ctx.actor_kind()) = 'staff' and staff_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_insert on admin.idempotency for insert to svc_admin_app
  with check ((select ctx.actor_kind()) = 'staff' and staff_id = (select ctx.user_id()));
create policy idempotency_delete on admin.idempotency for delete to svc_admin_app
  using ((select ctx.actor_kind()) = 'system');

-- The audit log is never changed or emptied, by any role (as the wallet's ledgers, 0028). Per
-- statement, so it also refuses what RLS would quietly turn into no rows.
create function admin.append_only() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception using errcode = '42501',
    message = format('%I.%I is append-only', tg_table_schema, tg_table_name);
end
$$;
create trigger audit_log_append_only
  before update or delete or truncate on admin.audit_log
  for each statement execute function admin.append_only();

-- Which columns each actor may change on a review item: every actor runs as svc_admin_app and the
-- policies above choose rows only (as 0030's triggers). Staff change who has it and how it ended;
-- system the overdue mark and the reason (a note on it), and on a chargeback its deadlines and its
-- closing, never in a staff member's name. A resolved item never changes.
create function admin.review_items_actor_update() returns trigger
language plpgsql set search_path = pg_catalog as $$
declare
  allowed text[] := case ctx.actor_kind()
    when 'staff' then array['status', 'assignee_id', 'resolution', 'resolved_by', 'resolved_at']
    when 'system' then array['sla_reported_at', 'reason'] || case old.kind
      when 'chargeback' then array['status', 'resolution', 'resolved_at', 'sla_due_at', 'evidence_due_at']
      else array[]::text[] end
    else array[]::text[] end;
begin
  if old.status = 'resolved' or (to_jsonb(new) - allowed) <> (to_jsonb(old) - allowed) then
    raise exception using errcode = '42501',
      message = 'admin.review_items: this actor may not change that';
  end if;
  return new;
end
$$;
create trigger review_items_actor_update
  before update on admin.review_items
  for each row execute function admin.review_items_actor_update();

reset role;
