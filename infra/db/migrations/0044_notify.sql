-- notification-service, step 17 (docs/BUILD_PLAN.md; services/notification-service/CLAUDE.md;
-- docs/ALGORITHMS.md §17, §22; D-076, D-094 item 4, D-096 item 1). The schema `notify` and its
-- runtime role exist since 0002, its outbox and processed_events since 0004.
--   notification_log    one row per message sent or queued: who (by id), which channel and
--                       template, its status and the provider's id (Email Service's message id,
--                       or the message.send event id). Never an address, a phone number, a code,
--                       a link or a message's text (D-094 item 1: this service keeps no address).
--                       A direct send (the emailed code, the confirm link) carries its key and a
--                       hash of its non-secret fields: one send per key.
--   vendor_alerts       a new-order alert waiting for its reminder at half the accept time
--                       (§17), until the order is accepted, declined or cancelled; its vendor and
--                       fulfilment, so the "accepted, tell me when it's ready" text can follow.
--   marketing_consents  the latest CASL marketing choice per person (from consent.changed), so a
--                       marketing message is sent only with express consent.
--   tombstones          an order settled (accepted, declined, cancelled) or a person erased
--                       (user.closed), by id only, so an event delivered late cannot raise an
--                       alert for a settled order or bring an erased person's consent back.
--                       Purged after 12 months with the log.
--   push_subscriptions  a vendor staff member's browser push subscriptions (the portal's new-order
--                       push): the push service's endpoint and the browser's keys, nothing else.
--   preferences         a staff member's choices per channel and kind (push only for now).
--   email_suppressions  an address Email Service reported as a hard bounce or a complaint, by its
--                       keyed hash only (EMAIL_HASH_KEY, with the version that made it): no email
--                       goes to it again.
-- RLS (docs/RLS_POLICIES.md, "notify tables"): forced everywhere, system only, one policy per
-- command. Created as svc_notify_owner, so svc_notify_app gets only the default privileges (0002).
set local role svc_notify_owner;

create table notify.notification_log (
  id uuid primary key,
  recipient_type text not null check (recipient_type in ('user', 'vendor_staff')),
  recipient_id uuid not null,
  channel text not null check (channel in ('text', 'email', 'push')),
  template_key text not null check (template_key ~ '^[a-z][a-z_]*(\.[a-z][a-z_]*)+$'
    and char_length(template_key) <= 80),
  status text not null check (status in ('sending', 'sent', 'queued')),
  provider_id text check (char_length(provider_id) between 1 and 200),
  idempotency_key text unique check (char_length(idempotency_key) between 1 and 300),
  request_hash text check (request_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  constraint notification_log_keyed check ((idempotency_key is null) = (request_hash is null))
);
create index notification_log_recipient on notify.notification_log (recipient_type, recipient_id);
create index notification_log_age on notify.notification_log (created_at);
alter table notify.notification_log enable row level security;
alter table notify.notification_log force row level security;

create table notify.vendor_alerts (
  order_id uuid primary key,
  ref text not null check (ref ~ '^[A-Z0-9]{2,12}$'),
  location_id uuid not null,
  event_id uuid not null,
  vendor_id uuid not null,
  fulfilment text not null check (fulfilment in ('delivery', 'pickup')),
  ready_prompted_at timestamptz,
  accept_deadline timestamptz not null,
  remind_at timestamptz not null,
  reminded_at timestamptz,
  settled_at timestamptz,
  constraint vendor_alerts_order check (remind_at <= accept_deadline)
);
create index vendor_alerts_due on notify.vendor_alerts (remind_at)
  where settled_at is null and reminded_at is null;
create index vendor_alerts_age on notify.vendor_alerts (accept_deadline);
alter table notify.vendor_alerts enable row level security;
alter table notify.vendor_alerts force row level security;

create table notify.marketing_consents (
  user_id uuid primary key,
  granted boolean not null,
  changed_at timestamptz not null
);
alter table notify.marketing_consents enable row level security;
alter table notify.marketing_consents force row level security;

create table notify.tombstones (
  kind text not null check (kind in ('order', 'user')),
  ref_id uuid not null,
  closed_at timestamptz not null,
  primary key (kind, ref_id)
);
create index tombstones_age on notify.tombstones (closed_at);
alter table notify.tombstones enable row level security;
alter table notify.tombstones force row level security;

create table notify.push_subscriptions (
  id uuid primary key,
  vendor_id uuid not null,
  staff_id uuid not null,
  endpoint text not null unique check (endpoint ~ '^https://' and char_length(endpoint) <= 2048),
  p256dh text not null check (p256dh ~ '^[A-Za-z0-9_-]{87}$'),
  auth text not null check (auth ~ '^[A-Za-z0-9_-]{22}$'),
  created_at timestamptz not null
);
create index push_subscriptions_staff on notify.push_subscriptions (staff_id, created_at);
alter table notify.push_subscriptions enable row level security;
alter table notify.push_subscriptions force row level security;

create table notify.preferences (
  vendor_id uuid not null,
  staff_id uuid not null,
  channel text not null check (channel in ('push')),
  kind text not null check (kind in ('new_order', 'security', 'payout', 'document')),
  enabled boolean not null,
  changed_at timestamptz not null,
  primary key (staff_id, channel, kind),
  constraint preferences_security_stays check (kind <> 'security' or enabled)
);
alter table notify.preferences enable row level security;
alter table notify.preferences force row level security;

create table notify.email_suppressions (
  key_version smallint not null check (key_version between 1 and 9),
  address_hash text not null check (address_hash ~ '^[0-9a-f]{64}$'),
  reason text not null check (reason in ('hard_bounce', 'complaint')),
  reported_at timestamptz not null,
  primary key (key_version, address_hash)
);
alter table notify.email_suppressions enable row level security;
alter table notify.email_suppressions force row level security;

-- System only: notification-service acts for nobody (no web door), so every row is reached by the
-- service itself (actor kind `system`).
do $policies$
declare
  t text;
begin
  foreach t in array array['notification_log', 'vendor_alerts', 'marketing_consents', 'tombstones',
    'email_suppressions'] loop
    execute format('create policy %1$s_select on notify.%1$I for select to svc_notify_app
      using ((select ctx.actor_kind()) = ''system'')', t);
    execute format('create policy %1$s_insert on notify.%1$I for insert to svc_notify_app
      with check ((select ctx.actor_kind()) = ''system'')', t);
    execute format('create policy %1$s_update on notify.%1$I for update to svc_notify_app
      using ((select ctx.actor_kind()) = ''system'')
      with check ((select ctx.actor_kind()) = ''system'')', t);
    execute format('create policy %1$s_delete on notify.%1$I for delete to svc_notify_app
      using ((select ctx.actor_kind()) = ''system'')', t);
  end loop;
end
$policies$;

-- The portal's own rows: the vendor portal (api-gateway, a vendor session) reaches only its own
-- vendor's subscriptions and choices (the service narrows further to the staff member); the system
-- reads them to send and forgets a subscription the push service says is gone.
do $policies$
declare
  t text;
  mine text := '(select ctx.actor_kind()) = ''system'' or ((select ctx.actor_kind()) = ''vendor''
      and vendor_id = (select ctx.vendor_id()))';
begin
  foreach t in array array['push_subscriptions', 'preferences'] loop
    execute format('create policy %1$s_select on notify.%1$I for select to svc_notify_app
      using (%2$s)', t, mine);
    execute format('create policy %1$s_insert on notify.%1$I for insert to svc_notify_app
      with check (%2$s)', t, mine);
    execute format('create policy %1$s_update on notify.%1$I for update to svc_notify_app
      using (%2$s) with check (%2$s)', t, mine);
    execute format('create policy %1$s_delete on notify.%1$I for delete to svc_notify_app
      using (%2$s)', t, mine);
  end loop;
end
$policies$;

reset role;
