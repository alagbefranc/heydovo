-- authsec: one emailed code per tap of "Email me a code" (the owner, 2026-12-24, item 31 (d); D-241,
-- D-251; docs/CONTRACTS.md "Changes for D-241").
--   email_challenges  gains
--     idempotency_key  the key of the tap that started the code, kept as every other authsec key;
--                      empty for a code started without one (pages already open send none). Bound to
--                      the code's link, and so to its person: at most one open code per link and key.
--     handovers        how many times the code was taken to be given to notification-service: 0 to 5
--                      (the service allows fewer), so a sender that keeps failing is never asked
--                      without end. Counted before each try.
--     handed_over_at   when notification-service said it had sent it: a repeated tap then sends
--                      nothing. Empty while it never said so.
-- The service that is live when this is applied names none of the three: its statements work
-- unchanged, and its codes keep an empty key, 0 and an empty time. The code itself is still never
-- kept (0014: only its HMAC). RLS and policies unchanged (system only, forced).

-- A table in use makes this fail within seconds, to run again, rather than hold up sign-ins.
set local lock_timeout = '5s';
set local role svc_auth_owner;

alter table authsec.email_challenges
  add column idempotency_key text check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  add column handovers smallint not null default 0 check (handovers between 0 and 5),
  add column handed_over_at timestamptz,
  add constraint email_challenges_handover check (
    (handovers = 0 or idempotency_key is not null)
    and (handed_over_at is null or handovers > 0));

-- The service makes two taps at once take turns (a per-person lock); this holds without it.
create unique index email_challenges_open_key
  on authsec.email_challenges (link_id, idempotency_key)
  where idempotency_key is not null and ended_at is null;

-- What grants alone cannot say, for every role (0014's rules stay as they are: a voided code is
-- final, these columns included).
create function authsec.email_challenges_key_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if new.idempotency_key is distinct from old.idempotency_key then
    raise exception using errcode = 'P0001', message = 'authsec: a code''s key is final';
  end if;
  if new.handovers < old.handovers then
    raise exception using errcode = 'P0001', message = 'authsec: handovers never go back';
  end if;
  if old.handed_over_at is not null and new.handed_over_at is distinct from old.handed_over_at then
    raise exception using errcode = 'P0001', message = 'authsec: a handover is final';
  end if;
  return new;
end
$$;
create trigger email_challenges_key_rules before update on authsec.email_challenges
  for each row execute function authsec.email_challenges_key_rules();

grant update (handovers, handed_over_at) on authsec.email_challenges to svc_auth_app;

reset role;
