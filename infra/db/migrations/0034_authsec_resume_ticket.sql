-- authsec: a resumed setup's ticket (D-147, the owner's "email only, with wait", 2026-12-05;
-- services/auth-security-service/CLAUDE.md).
--   passkey_tickets  gains `email_only`: a ticket `setPin` answers on a setup link whose person
--                    already has a PIN while a factor already counts. It registers no passkey, and
--                    the email it gives waits 72 hours as one from the factor page. Set only when
--                    the ticket is made (svc_auth_app has no update right on it); false otherwise.
-- System-only, like the rest of authsec: the policies are unchanged.
set local role svc_auth_owner;

alter table authsec.passkey_tickets add column email_only boolean not null default false;

reset role;
