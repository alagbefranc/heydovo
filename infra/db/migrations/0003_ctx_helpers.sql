-- The shared context helpers (docs/RLS_POLICIES.md, "Context helpers"): functions only, no data.
-- Each reads a transaction-local setting that the service's `withActor` sets; nothing set (or an
-- empty string) reads as NULL, so a policy comparison fails closed. Plain SQL functions, not
-- SECURITY DEFINER; names schema-qualified so nothing on a search path can stand in for them.
create schema if not exists ctx;

create function ctx.actor_kind() returns text language sql stable
  as $$ select nullif(pg_catalog.current_setting('app.actor_kind', true), '') $$;
create function ctx.user_id() returns uuid language sql stable
  as $$ select nullif(pg_catalog.current_setting('app.user_id', true), '')::uuid $$;
create function ctx.vendor_id() returns uuid language sql stable
  as $$ select nullif(pg_catalog.current_setting('app.vendor_id', true), '')::uuid $$;
create function ctx.vendor_role() returns text language sql stable
  as $$ select nullif(pg_catalog.current_setting('app.vendor_role', true), '') $$;
create function ctx.vendor_status() returns text language sql stable
  as $$ select nullif(pg_catalog.current_setting('app.vendor_status', true), '') $$;
create function ctx.staff_role() returns text language sql stable
  as $$ select nullif(pg_catalog.current_setting('app.staff_role', true), '') $$;

-- Only the services' roles use them: runtime roles call them, owner roles name them in policies.
revoke all on schema ctx from public;
revoke all on all functions in schema ctx from public;

grant usage on schema ctx to svc_user_app, svc_vendor_app, svc_catalogue_app, svc_orders_app,
  svc_wallet_app, svc_delivery_app, svc_notify_app, svc_reviews_app, svc_admin_app, svc_auth_app,
  svc_messaging_app, svc_agent_app, svc_analytics_app;
grant execute on all functions in schema ctx to svc_user_app, svc_vendor_app, svc_catalogue_app,
  svc_orders_app, svc_wallet_app, svc_delivery_app, svc_notify_app, svc_reviews_app,
  svc_admin_app, svc_auth_app, svc_messaging_app, svc_agent_app, svc_analytics_app;

grant usage on schema ctx to svc_user_owner, svc_vendor_owner, svc_catalogue_owner,
  svc_orders_owner, svc_wallet_owner, svc_delivery_owner, svc_notify_owner, svc_reviews_owner,
  svc_admin_owner, svc_auth_owner, svc_messaging_owner, svc_agent_owner, svc_analytics_owner;
