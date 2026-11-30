-- One schema per service, two roles per schema (docs/RLS_POLICIES.md, "Global rules"):
--   svc_<name>_owner  owns the schema and its tables. No login: the migration runner reaches it
--                     with SET ROLE, so it has no password to leak (anyone working as `postgres`,
--                     such as the dashboard SQL editor, can switch to it too).
--   svc_<name>_app    the service's runtime role, used through Hyperdrive. It can log in, but has
--                     no password until the role-password job sets one (D-054). NOBYPASSRLS, owns
--                     nothing, and can use only its own schema.
-- The runner (Supabase's `postgres` role) may switch to either role but does not inherit their
-- rights (INHERIT FALSE). auth-security's schema is `authsec`: Supabase owns `auth` (D-056).
-- Each service adds its own tables later, as its owner role; the default privileges below give
-- the runtime role DML on them (never TRUNCATE, REFERENCES or TRIGGER) and its sequences. Functions
-- get no default EXECUTE for anyone, PUBLIC included: each is granted by name, so a later SECURITY
-- DEFINER function is never callable before someone decides it should be.
do $migration$
declare
  svc record;
  owner_role text;
  app_role text;
begin
  for svc in
    select schema_name, role_stem from (values
      ('users', 'user'),
      ('authsec', 'auth'),
      ('vendors', 'vendor'),
      ('catalogue', 'catalogue'),
      ('orders', 'orders'),
      ('wallet', 'wallet'),
      ('delivery', 'delivery'),
      ('notify', 'notify'),
      ('reviews', 'reviews'),
      ('admin', 'admin'),
      ('messaging', 'messaging'),
      ('agent', 'agent'),
      ('analytics', 'analytics')
    ) as s(schema_name, role_stem)
  loop
    owner_role := 'svc_' || svc.role_stem || '_owner';
    app_role := 'svc_' || svc.role_stem || '_app';

    execute format(
      'create role %I nologin nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls',
      owner_role);
    execute format(
      'create role %I login nosuperuser nocreatedb nocreaterole noinherit noreplication nobypassrls',
      app_role);
    execute format('grant %I to current_user with inherit false, set true', owner_role);
    execute format('grant %I to current_user with inherit false, set true', app_role);

    execute format('create schema %I authorization %I', svc.schema_name, owner_role);
    -- Extension types and functions (geography, vector, similarity) for tables and queries.
    execute format('grant usage on schema extensions to %I, %I', owner_role, app_role);

    -- Grants on the schema and default privileges must come from the owner itself (the runner
    -- does not inherit it; a grant from a non-owner grants nothing, with only a warning).
    execute format('set local role %I', owner_role);
    execute format('revoke all on schema %I from public', svc.schema_name);
    execute format('grant usage on schema %I to %I', svc.schema_name, app_role);
    execute format(
      'alter default privileges in schema %I grant select, insert, update, delete on tables to %I',
      svc.schema_name, app_role);
    execute format(
      'alter default privileges in schema %I grant usage, select on sequences to %I',
      svc.schema_name, app_role);
    execute 'alter default privileges revoke execute on functions from public';
    reset role;
  end loop;
end
$migration$;
