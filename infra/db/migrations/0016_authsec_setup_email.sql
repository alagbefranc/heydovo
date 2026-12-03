-- authsec: the email given on the setup page and its confirm link (step 6 slice 6 part 3b-1;
-- D-079, D-081 C8, C15, D-094 item 3, D-096 items 1, 2 and 7; docs/RLS_POLICIES.md "authsec
-- emailed-code tables"; services/auth-security-service/CLAUDE.md).
--   secure_links     gains the purpose `email_confirm`: made only by auth-security itself (no issuer,
--                    no idempotency key), bound to nothing but its person, 24 hours at most.
--                    (id, user_id) is unique, so an email factor's confirm link is its own person's.
--   passkey_tickets  gains `email_used_at`: the setup page's ticket (D-093 item 1) also gives one
--                    email (D-096 item 2). Each use is final once made; a freeze sets both.
--   email_factors    gains `confirm_link_id`: the email_confirm link sent to that address, its
--                    person's, one email per link, never changed. A confirmation needs that link
--                    used first, in the same transaction (trigger).
-- All system-only, like the rest of authsec: svc_auth_app as actor kind `system`, RLS forced; the
-- policies are unchanged.
set local role svc_auth_owner;

alter table authsec.secure_links drop constraint secure_links_purpose_check;
alter table authsec.secure_links add constraint secure_links_purpose_check
  check (purpose in ('setup', 'pin_approve', 'pin_reset', 'topup', 'pay_link', 'track', 'privacy',
    'not_me', 'muse_link', 'clients', 'unfreeze', 'email_confirm'));
alter table authsec.secure_links add constraint secure_links_email_confirm
  check (purpose <> 'email_confirm' or (issued_by is null and ref_type is null
    and amount_cents is null and summary_hash is null and not otp_required
    and expires_at <= created_at + interval '24 hours'));
alter table authsec.secure_links add constraint secure_links_owner unique (id, user_id);

alter table authsec.passkey_tickets add column email_used_at timestamptz;
alter table authsec.passkey_tickets add constraint passkey_tickets_email_used
  check (email_used_at is null or email_used_at >= created_at);

alter table authsec.email_factors
  add column confirm_link_id uuid,
  add constraint email_factors_confirm_link_owner foreign key (confirm_link_id, user_id)
    references authsec.secure_links (id, user_id),
  add constraint email_factors_confirm_link_one unique (confirm_link_id);

-- Each use of a ticket is final: a passkey use or an email use, once made, never changes.
create or replace function authsec.passkey_tickets_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.used_at is not null and new.used_at is distinct from old.used_at then
    raise exception using errcode = 'P0001', message = 'authsec: a used ticket is final';
  end if;
  if old.email_used_at is not null and new.email_used_at is distinct from old.email_used_at then
    raise exception using errcode = 'P0001', message = 'authsec: a ticket''s email use is final';
  end if;
  return new;
end
$$;

-- 0014's rules, plus: an email with a confirm link is confirmed by an update only once that link is
-- used (and not voided). Not covered, and not done by the service: an insert already confirmed, or
-- confirming a row with no confirm link (rows from before 0016 and the earlier tests' fixtures).
create or replace function authsec.email_factors_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.removed_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a removed email is final';
  end if;
  if old.confirmed_at is not null and new.confirmed_at is distinct from old.confirmed_at then
    raise exception using errcode = 'P0001', message = 'authsec: a confirmation is final';
  end if;
  if old.confirmed_at is null and new.confirmed_at is not null and new.confirm_link_id is not null
    and not exists (select 1 from authsec.secure_links l
      where l.id = new.confirm_link_id and l.used_at is not null and l.voided_at is null) then
    raise exception using errcode = 'P0001', message = 'authsec: confirmed only through its link';
  end if;
  return new;
end
$$;

grant update (email_used_at) on authsec.passkey_tickets to svc_auth_app;

reset role;
