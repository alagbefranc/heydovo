-- The monitoring role (D-061). svc_monitor_app is the login of the ops-monitor Worker, through its
-- own Hyperdrive config, for the daily check that the extension list and the `public` schema are
-- unchanged (D-059). It reads only the system catalogs (pg_extension, pg_class, pg_proc, ...),
-- which every role can read. It has no schema, owns nothing and is granted nothing: no service
-- schema, no ctx helper, no table. NOBYPASSRLS. It has no password until the role-password job
-- sets one (D-054). The runner may switch to it (for the tests) but does not inherit its rights.
create role svc_monitor_app login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls;
grant svc_monitor_app to current_user with inherit false, set true;
