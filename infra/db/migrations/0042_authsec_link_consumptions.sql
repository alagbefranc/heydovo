-- authsec: `consumeSecureLinks`' answers, kept by key (D-170 item 4, the PR 3b review's M3; D-172).
--   link_consumptions  one row per consume, keyed by order-booking's idempotency key per user (as
--                      every authsec key is scoped to its owner), holding the first answer
--                      (`consumed`, how many links it used up; 0 when none was open). Written in
--                      the consume's own transaction, so a retry finds the row and answers with it
--                      instead of using up a `final_price` link minted since (a revised price).
--                      Purpose and ref are exactly the contract's input: `final_price` on a booking.
-- RLS (docs/RLS_POLICIES.md): authsec.* is system only, forced; for svc_auth_app as actor kind
-- `system`, one policy for reading and one for adding. Created as svc_auth_owner, so svc_auth_app
-- gets the default privileges (0002), less UPDATE and DELETE: an answer, once kept, never changes.
-- The service never deletes a row (retention is a later job, §22).
set local role svc_auth_owner;

create table authsec.link_consumptions (
  user_id uuid not null,
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  purpose text not null check (purpose = 'final_price'),
  ref_type text not null check (ref_type = 'booking'),
  ref_id uuid not null,
  consumed integer not null check (consumed >= 0),
  created_at timestamptz not null default now(),
  constraint link_consumptions_key primary key (user_id, idempotency_key)
);
alter table authsec.link_consumptions enable row level security;
alter table authsec.link_consumptions force row level security;

revoke update, delete on authsec.link_consumptions from svc_auth_app;

create policy link_consumptions_system_read on authsec.link_consumptions for select
  to svc_auth_app
  using ((select ctx.actor_kind()) = 'system');
create policy link_consumptions_system_add on authsec.link_consumptions for insert
  to svc_auth_app
  with check ((select ctx.actor_kind()) = 'system');

reset role;
