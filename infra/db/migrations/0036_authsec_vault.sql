-- authsec: the Vault (D-156 items 3, 6, 9 to 13; D-091 item 2; docs/RLS_POLICIES.md "authsec";
-- services/auth-security-service/CLAUDE.md "D-156").
--   secure_links   gains the purpose `vault` (the Vault page, asked for by wallet-payments-service),
--                  15 minutes at most, and `wrong_pins`: the wrong PINs typed on a `vault` link,
--                  which stay in §7's count after a right PIN until the link expires (item 10) and
--                  which a PIN reset sets back to 0 (item 13). Only a `vault` link counts any.
--   pin_approvals  gains `points_used` (0 to 3, D-089 item 5) and `saved_card_id` (the Vault's card
--                  id, never Stripe's; null: the default card), bound with the approval (D-156
--                  item 1); `amount_cents` is then the card amount, the link's less the points.
--                  The runtime role now updates only an approval's redemption and voiding, so what
--                  it binds (the points and the card included) never changes after the PIN.
--   vault_passes   one row per right Vault PIN: a one-time pass for one action (and, to remove a
--                  card or make it the default, one card), 5 minutes at most, only its SHA-256 kept;
--                  redeemed once by the wallet, voided by a PIN reset while within its 5 minutes,
--                  redeemed or not (item 11). Several may be live. A redemption and a voiding are
--                  final for every role (trigger).
-- System-only, like the rest of authsec.
set local role svc_auth_owner;

alter table authsec.secure_links drop constraint secure_links_purpose_check;
alter table authsec.secure_links add constraint secure_links_purpose_check
  check (purpose in ('setup', 'pin_approve', 'pin_reset', 'topup', 'pay_link', 'track', 'privacy',
    'not_me', 'muse_link', 'clients', 'unfreeze', 'email_confirm', 'factor', 'factor_cancel',
    'factor_undo', 'vault'));
alter table authsec.secure_links add constraint secure_links_vault_lifetime
  check (purpose <> 'vault' or expires_at <= created_at + interval '15 minutes');
alter table authsec.secure_links add column wrong_pins smallint not null default 0;
alter table authsec.secure_links add constraint secure_links_wrong_pins
  check (wrong_pins between 0 and 5 and (purpose = 'vault' or wrong_pins = 0));

alter table authsec.pin_approvals add column points_used smallint not null default 0;
alter table authsec.pin_approvals add constraint pin_approvals_points
  check (points_used between 0 and 3);
alter table authsec.pin_approvals add column saved_card_id uuid;

create table authsec.vault_passes (
  id uuid primary key,
  pass_hash text not null unique check (pass_hash ~ '^[0-9a-f]{64}$'),
  -- The `vault` link the PIN was typed on; a link gives any number of passes.
  link_id uuid not null,
  user_id uuid not null,
  action text not null check (action in ('open', 'add_card', 'set_default', 'remove_card')),
  card_id uuid,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  redeemed_at timestamptz,
  redeem_key text check (redeem_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  -- Set when a PIN reset voids a pass within its 5 minutes, redeemed or not (D-156 item 11).
  voided_at timestamptz,
  constraint vault_passes_card check ((action in ('set_default', 'remove_card')) = (card_id is not null)),
  constraint vault_passes_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '5 minutes'),
  constraint vault_passes_redeemed check ((redeemed_at is null) = (redeem_key is null))
);
-- A reset voids a user's passes not yet voided (src/db.ts VAULT_PASSES_VOID_SQL).
create index vault_passes_user_live on authsec.vault_passes (user_id) where voided_at is null;
-- A right PIN sums the tries kept on the user's live vault links (src/db.ts PIN_VERIFIED_SQL), and
-- a reset clears them.
create index secure_links_vault_user on authsec.secure_links (user_id, expires_at)
  where purpose = 'vault';
alter table authsec.vault_passes enable row level security;
alter table authsec.vault_passes force row level security;

-- The service never deletes a pass (retention and erasure are later jobs, §22), and updates only
-- its redemption and its voiding: what a pass is bound to never changes.
revoke update, delete on authsec.vault_passes from svc_auth_app;
grant update (redeemed_at, redeem_key, voided_at) on authsec.vault_passes to svc_auth_app;

-- A redemption stays as it was made and a voided pass is final, for every role (grants alone
-- cannot say so; as 0010's staff approvals): a pass is never redeemed again after a reset voided
-- it, nor its redemption undone to redeem it twice. The service's statements set each only once.
create function authsec.vault_passes_final() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.voided_at is not null
     or (old.redeemed_at is not null and (new.redeemed_at is distinct from old.redeemed_at
         or new.redeem_key is distinct from old.redeem_key)) then
    raise exception using errcode = 'P0001', message = 'authsec.vault_passes: a voided pass and a redemption are final';
  end if;
  return new;
end
$$;
create trigger vault_passes_final
  before update on authsec.vault_passes
  for each row execute function authsec.vault_passes_final();

-- An approval's binding never changes after the PIN (0008 gave table-wide UPDATE): the service
-- updates only its redemption and its voiding (src/db.ts APPROVAL_REDEEM_SQL, APPROVALS_VOID_SQL).
revoke update on authsec.pin_approvals from svc_auth_app;
grant update (redeemed_at, redeem_key, voided_at) on authsec.pin_approvals to svc_auth_app;

create policy vault_passes_system on authsec.vault_passes for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
