-- authsec: a first factor added later (step 6 slice 6 part 3b-2; D-079, D-081 C16, C19, D-094
-- item 5, D-096 items 3 to 5; docs/RLS_POLICIES.md "authsec passkey tables";
-- services/auth-security-service/CLAUDE.md).
--   secure_links  gains the purposes `factor` (the factor page, 15 minutes at most) and
--                 `factor_cancel` (72 hours at most). The factor page's registration ticket names
--                 its `factor` link in `passkey_tickets.setup_link_id`.
--   factor_state  gains `waits_from`: a factor added later waits from then, never with
--                 `counts_from`, and counts once 72 hours have passed outside a SIM-change block,
--                 PIN lock or reset-required (the rule is in the service's SQL, D-096 item 5). Not
--                 updatable (0013's column grants), so a waiting factor can never be made to count.
--   blocks        a freeze's cause may be `factor_cancel`: the factor-cancel page's freeze, which only
--                 staff lift (D-097 item 5; the customer's unfreeze takes `not_me` only).
-- All system-only, like the rest of authsec; the policies are unchanged.
set local role svc_auth_owner;

alter table authsec.secure_links drop constraint secure_links_purpose_check;
alter table authsec.secure_links add constraint secure_links_purpose_check
  check (purpose in ('setup', 'pin_approve', 'pin_reset', 'topup', 'pay_link', 'track', 'privacy',
    'not_me', 'muse_link', 'clients', 'unfreeze', 'email_confirm', 'factor', 'factor_cancel'));
alter table authsec.secure_links add constraint secure_links_factor_lifetime
  check ((purpose <> 'factor' or expires_at <= created_at + interval '15 minutes')
    and (purpose <> 'factor_cancel' or expires_at <= created_at + interval '72 hours'));

alter table authsec.factor_state add column waits_from timestamptz;
-- `replaced`: an unconfirmed email replaced by a later one (a typo), which is not a cancel for the
-- 3 factor pages per 7 days (D-081 C16).
alter table authsec.factor_state drop constraint factor_state_cancelled_by_check;
alter table authsec.factor_state add constraint factor_state_cancelled_by_check
  check (cancelled_by in ('customer', 'staff', 'freeze', 'replaced'));
alter table authsec.factor_state add constraint factor_state_waits
  check (waits_from is null or (counts_from is null and waits_from >= created_at));

alter table authsec.blocks drop constraint blocks_cause_check;
alter table authsec.blocks add constraint blocks_cause_check
  check (cause in ('not_me', 'factor_cancel'));

reset role;
