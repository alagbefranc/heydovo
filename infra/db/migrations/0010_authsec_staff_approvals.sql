-- auth-security-service, step 6 slice 4: staff approvals (docs/ALGORITHMS.md §20; D-026, D-087;
-- services/auth-security-service/CLAUDE.md, "Built (step 6, slice 4)").
--   staff_approvals  one staff member's approval of one action on one ref (and amount): only the
--                    SHA-256 of the approval id is kept; 24 hours, single use; redeemed by the
--                    wallet (`redeemStaffApprovals`) or by a staff lift (`liftBlock`), all the ids
--                    of one redemption together, with the redemption's key and how many approvals
--                    it used (`redeemed_with`: 1 is "approved alone", which the per-staff daily
--                    cap counts, D-026). Each action names its own kind of ref. The approver's
--                    role is read from staff_roles at redemption, never stored here. A lift
--                    approval still open when its block's account is frozen again is voided
--                    (`voided_at`: a new incident needs a new approval). The redemption key is
--                    indexed so a key is bound to one set of ids. No re-key: a same-key repeat
--                    of an approval is refused and the first id stays valid (D-088 item 3).
-- RLS (docs/RLS_POLICIES.md): authsec.* is system only, forced; one policy, for svc_auth_app as
-- actor kind `system`. Created as svc_auth_owner, so svc_auth_app gets the default privileges
-- (0002), less DELETE, and UPDATE only on the three redemption columns and `voided_at`; a
-- trigger keeps a redeemed or voided approval final for every role.
set local role svc_auth_owner;

create table authsec.staff_approvals (
  id uuid primary key,
  approval_hash text not null check (approval_hash ~ '^[0-9a-f]{64}$'),
  staff_id uuid not null,
  action text not null check (action in ('refund', 'lift_block', 'chargeback_evidence',
    'close_wallet')),
  ref_type text not null check (ref_type in ('order', 'booking', 'block', 'chargeback', 'user')),
  ref_id uuid not null,
  amount_cents integer check (amount_cents between 0 and 1000000000),
  idempotency_key text not null check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  redeem_key text check (redeem_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  redeemed_with integer check (redeemed_with between 1 and 2),
  voided_at timestamptz,
  constraint staff_approvals_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '24 hours'),
  constraint staff_approvals_redeemed check ((redeemed_at is null) = (redeem_key is null)
    and (redeemed_at is null) = (redeemed_with is null)),
  constraint staff_approvals_voided check (voided_at is null or redeemed_at is null),
  -- Each action is bound to its own kind of ref; a refund always to an amount, a lift never.
  constraint staff_approvals_bound check (
    (action = 'refund' and ref_type in ('order', 'booking') and amount_cents is not null)
    or (action = 'lift_block' and ref_type = 'block' and amount_cents is null)
    or (action = 'close_wallet' and ref_type = 'user')
    or (action = 'chargeback_evidence' and ref_type = 'chargeback')),
  constraint staff_approvals_hash unique (approval_hash),
  constraint staff_approvals_key unique (staff_id, idempotency_key)
);
-- The per-staff daily cap counts one staff member's redemptions over the last 24 hours.
create index staff_approvals_staff_redeemed on authsec.staff_approvals (staff_id, redeemed_at);
-- A redemption key is looked up to bind it to its ids.
create index staff_approvals_redeem_key on authsec.staff_approvals (redeem_key)
  where redeem_key is not null;
-- A re-freeze voids the open lift approvals of a block.
create index staff_approvals_ref on authsec.staff_approvals (ref_id) where action = 'lift_block';
alter table authsec.staff_approvals enable row level security;
alter table authsec.staff_approvals force row level security;

-- A redeemed or voided approval is final (as 0009's consumed code): grants alone cannot say so, a
-- trigger holds for every role. The service's statements only ever update an open row.
create function authsec.staff_approvals_redeemed_final() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.redeemed_at is not null or old.voided_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec.staff_approvals: a redeemed or voided approval is final';
  end if;
  return new;
end
$$;
create trigger staff_approvals_redeemed_final
  before update on authsec.staff_approvals
  for each row execute function authsec.staff_approvals_redeemed_final();

-- Approvals are never deleted by the service (retention is a later job, §22), and it changes only
-- the redemption and the voiding.
revoke update, delete on authsec.staff_approvals from svc_auth_app;
grant update (redeemed_at, redeem_key, redeemed_with, voided_at) on authsec.staff_approvals to svc_auth_app;

create policy staff_approvals_system on authsec.staff_approvals for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
