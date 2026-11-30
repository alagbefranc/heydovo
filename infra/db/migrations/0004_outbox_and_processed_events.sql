-- The outbox and consumer-dedupe tables in every service schema, with their policies
-- (docs/RLS_POLICIES.md, "Outbox and consumer dedupe"; docs/SYSTEM_DESIGN.md point 18).
-- The tables match outboxMigrationSql() in packages/sdk (src/events/outbox.ts), which the outbox
-- and consumer helpers query: change both together.
--   outbox            INSERT from any actor of the owning service (in the request's own
--                     transaction); SELECT, UPDATE and DELETE only for actor kind `system` (the
--                     publisher and the sweeper), because some rows carry a pickup code until sent.
--   processed_events  consumers run as `system`: SELECT, INSERT and DELETE (retention) for
--                     `system` only; never updated.
-- Created as each schema's owner role, so the runtime role gets only the default privileges.
do $migration$
declare
  svc record;
begin
  for svc in
    select n.nspname as schema_name, r.rolname as owner_role,
           replace(r.rolname, '_owner', '_app') as app_role
    from pg_namespace n
    join pg_roles r on r.oid = n.nspowner
    where r.rolname like 'svc\_%\_owner'
    order by n.nspname
  loop
    execute format('set local role %I', svc.owner_role);

    execute format($ddl$
      create table %1$I.outbox (
        id uuid primary key,
        type text not null,
        envelope jsonb not null,
        created_at timestamptz not null default now(),
        available_at timestamptz not null default now(),
        claimed_until timestamptz,
        attempts integer not null default 0,
        last_error text
      );
      create index outbox_due on %1$I.outbox (available_at);
      alter table %1$I.outbox enable row level security;
      alter table %1$I.outbox force row level security;

      create table %1$I.processed_events (
        event_id uuid primary key,
        processed_at timestamptz not null default now()
      );
      create index processed_events_age on %1$I.processed_events (processed_at);
      alter table %1$I.processed_events enable row level security;
      alter table %1$I.processed_events force row level security;
      revoke update on %1$I.processed_events from %2$I;

      create policy outbox_insert on %1$I.outbox for insert to %2$I
        with check ((select ctx.actor_kind()) in ('user', 'vendor', 'staff', 'system'));
      create policy outbox_select on %1$I.outbox for select to %2$I
        using ((select ctx.actor_kind()) = 'system');
      create policy outbox_update on %1$I.outbox for update to %2$I
        using ((select ctx.actor_kind()) = 'system')
        with check ((select ctx.actor_kind()) = 'system');
      create policy outbox_delete on %1$I.outbox for delete to %2$I
        using ((select ctx.actor_kind()) = 'system');

      create policy processed_select on %1$I.processed_events for select to %2$I
        using ((select ctx.actor_kind()) = 'system');
      create policy processed_insert on %1$I.processed_events for insert to %2$I
        with check ((select ctx.actor_kind()) = 'system');
      create policy processed_delete on %1$I.processed_events for delete to %2$I
        using ((select ctx.actor_kind()) = 'system');
    $ddl$, svc.schema_name, svc.app_role);

    reset role;
  end loop;
end
$migration$;
