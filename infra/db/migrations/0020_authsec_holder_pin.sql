-- authsec: a number another account holds needs that account's PIN (D-106;
-- services/auth-security-service/CLAUDE.md, "A number another account holds").
--   otp_challenges  `holder_pin_failures`: wrong holder PINs typed with this code. They never touch
--                   the holder's own PIN lock (whoever read one texted code could lock it); summed
--                   over a number's codes of the last 24 hours, 5 end that path for the day.
-- No new grant or policy: svc_auth_app already updates otp_challenges as system (0009).
set local role svc_auth_owner;

alter table authsec.otp_challenges
  add column holder_pin_failures integer not null default 0
    check (holder_pin_failures between 0 and 10);

reset role;
