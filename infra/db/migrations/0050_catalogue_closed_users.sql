-- catalogue-quotes-service (D-212; docs/ALGORITHMS.md §22; services/catalogue-quotes-service/CLAUDE.md):
--   closed_users   the accounts `user.closed` told this service about. A closed account's quote
--                  requests are erased at once; without this row a request that commits just after
--                  the erasure, or an old one tried again once its keyed answer is gone, would put
--                  the customer's words and photo keys back after we said they were erased.
-- The user id and the time, nothing else; ids are never used again, so a row is kept for good.
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, for svc_catalogue_app alone. Added by
-- the system (the event consumer), never changed or removed (no grant). Read by the system and by
-- the account's own actor, whose quote request asks "is mine closed?": nobody else learns it.
set local role svc_catalogue_owner;

create table catalogue.closed_users (
  user_id uuid primary key,
  closed_at timestamptz not null
);
alter table catalogue.closed_users enable row level security;
alter table catalogue.closed_users force row level security;
revoke update, delete on catalogue.closed_users from svc_catalogue_app;

create policy closed_users_select on catalogue.closed_users for select to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id())));
create policy closed_users_insert on catalogue.closed_users for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'system');

reset role;
