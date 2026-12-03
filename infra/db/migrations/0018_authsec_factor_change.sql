-- authsec: changing and removing a factor (step 6 slice 6 part 3c; D-079, D-081 A3, C9, D-082 3.7,
-- D-094 item 6, D-096 items 6 and 7; docs/RLS_POLICIES.md "authsec passkey tables";
-- services/auth-security-service/CLAUDE.md).
--   secure_links   gains the purpose `factor_undo` ("Not you?" after a factor change, 72 hours at
--                  most), asked for by notification-service.
--   blocks         a freeze's cause may be `factor_undo`: the undo page's freeze, which only staff
--                  lift (D-094 item 6; the customer's unfreeze takes `not_me` only).
--   email_factors  a confirmed email and its replacement may live side by side (D-096 item 7,
--                  D-099 item 1: the old one keeps counting until the new one counts, the
--                  service's "superseded" rule): at most one unconfirmed not removed per person,
--                  in place of 0014's one not removed.
--   pins           `reset_required_at`, once set, only clears, never moves: the service's
--                  counting rule measures a waiting factor's 72 hours at it (D-099 items 1 and 2).
-- All system-only, like the rest of authsec; the policies and grants are unchanged.
set local role svc_auth_owner;

alter table authsec.secure_links drop constraint secure_links_purpose_check;
alter table authsec.secure_links add constraint secure_links_purpose_check
  check (purpose in ('setup', 'pin_approve', 'pin_reset', 'topup', 'pay_link', 'track', 'privacy',
    'not_me', 'muse_link', 'clients', 'unfreeze', 'email_confirm', 'factor', 'factor_cancel',
    'factor_undo'));
alter table authsec.secure_links add constraint secure_links_undo_lifetime
  check (purpose <> 'factor_undo' or expires_at <= created_at + interval '72 hours');

alter table authsec.blocks drop constraint blocks_cause_check;
alter table authsec.blocks add constraint blocks_cause_check
  check (cause in ('not_me', 'factor_cancel', 'factor_undo'));

drop index authsec.email_factors_one_live;
create unique index email_factors_one_waiting on authsec.email_factors (user_id)
  where removed_at is null and confirmed_at is null;

create function authsec.pins_reset_required_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.reset_required_at is not null and new.reset_required_at is not null
      and new.reset_required_at <> old.reset_required_at then
    raise exception using errcode = 'P0001', message = 'authsec: reset_required_at only clears';
  end if;
  return new;
end
$$;
create trigger pins_reset_required_rules before update of reset_required_at on authsec.pins
  for each row execute function authsec.pins_reset_required_rules();

reset role;
