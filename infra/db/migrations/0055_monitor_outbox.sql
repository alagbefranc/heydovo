-- What waits in the services' outboxes, for the monitor (D-240; docs/RLS_POLICIES.md, "Outbox and
-- consumer dedupe"). An event that cannot be sent waits in its service's outbox for ever and nobody
-- is told, so ops-monitor asks one function, as svc_monitor_app:
--   monitor.outbox_waiting()   for each service: its name, how many events wait, and when the oldest
--                              was written. Never an id, a type or what an event says.
-- A sent row is deleted, so every row there is one that waits. `created_at` is set once, by its
-- default, when the event is written; a failed try only moves `available_at` (packages/sdk).
--
-- The first SECURITY DEFINER function (RLS_POLICIES global rule 7). It is unavoidable: the monitor's
-- login must not read a service's table, and RLS is forced, so not even a schema's own owner role
-- sees a row (a function of theirs would answer "nothing waits"). What keeps it safe is what its
-- owner can do, not only what it says:
--   * svc_monitor_owner cannot log in, bypasses no RLS and is a member of nothing. In the whole
--     database it can read one column, `created_at` of each outbox (the column grant), through one
--     SELECT policy on each. Even a mistake in the function could show no more than times.
--   * no argument, no dynamic SQL, every name with its schema and an empty search_path, so nothing a
--     caller makes (a temporary table, a function) can stand in for what it uses.
--   * only svc_monitor_app may call it: functions get no EXECUTE for PUBLIC, in one transaction.
-- A new service schema with an outbox is added here in its own migration; pgTAP 55 compares.
--
-- Each policy needs its outbox to itself for a moment, and keeps it until the end. A busy table then
-- makes this fail within seconds, to run again, rather than hold up the services behind it.
set local lock_timeout = '5s';
create role svc_monitor_owner nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
grant svc_monitor_owner to current_user with inherit false, set true;
create schema monitor authorization svc_monitor_owner;

-- Each outbox's owner gives the column, and the policy that shows its rows, to that role alone.
do $migration$
declare
  svc record;
begin
  for svc in
    select schema_name, owner_role from (values
      ('users', 'svc_user_owner'),
      ('authsec', 'svc_auth_owner'),
      ('vendors', 'svc_vendor_owner'),
      ('catalogue', 'svc_catalogue_owner'),
      ('orders', 'svc_orders_owner'),
      ('wallet', 'svc_wallet_owner'),
      ('delivery', 'svc_delivery_owner'),
      ('notify', 'svc_notify_owner'),
      ('reviews', 'svc_reviews_owner'),
      ('admin', 'svc_admin_owner'),
      ('messaging', 'svc_messaging_owner'),
      ('agent', 'svc_agent_owner'),
      ('analytics', 'svc_analytics_owner')
    ) as s(schema_name, owner_role)
  loop
    execute format('set local role %I', svc.owner_role);
    execute format('grant usage on schema %I to svc_monitor_owner', svc.schema_name);
    execute format('grant select (created_at) on %I.outbox to svc_monitor_owner', svc.schema_name);
    execute format(
      'create policy outbox_waiting on %I.outbox for select to svc_monitor_owner using (true)',
      svc.schema_name);
    reset role;
  end loop;
end
$migration$;

set local role svc_monitor_owner;
revoke all on schema monitor from public;
alter default privileges revoke execute on functions from public;

create function monitor.outbox_waiting()
returns table (service text, waiting integer, oldest timestamptz)
language sql stable security definer set search_path = ''
as $$
  select 'user-service', count(*)::integer, min(created_at) from users.outbox
  union all select 'auth-security-service', count(*)::integer, min(created_at) from authsec.outbox
  union all select 'vendor-service', count(*)::integer, min(created_at) from vendors.outbox
  union all select 'catalogue-quotes-service', count(*)::integer, min(created_at) from catalogue.outbox
  union all select 'order-booking-service', count(*)::integer, min(created_at) from orders.outbox
  union all select 'wallet-payments-service', count(*)::integer, min(created_at) from wallet.outbox
  union all select 'delivery-service', count(*)::integer, min(created_at) from delivery.outbox
  union all select 'notification-service', count(*)::integer, min(created_at) from notify.outbox
  union all select 'reviews-disputes-service', count(*)::integer, min(created_at) from reviews.outbox
  union all select 'admin-service', count(*)::integer, min(created_at) from admin.outbox
  union all select 'messaging-gateway', count(*)::integer, min(created_at) from messaging.outbox
  union all select 'agent-orchestrator', count(*)::integer, min(created_at) from agent.outbox
  union all select 'analytics-service', count(*)::integer, min(created_at) from analytics.outbox
$$;
revoke all on function monitor.outbox_waiting() from public;

grant usage on schema monitor to svc_monitor_app;
grant execute on function monitor.outbox_waiting() to svc_monitor_app;
reset role;
