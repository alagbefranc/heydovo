-- authsec: the emailed code (step 6 slice 6 part 2; D-076, D-081 C3, C5, C8, D-082 3.6, D-094).
--   email_factors        a person's email as a reset factor: only a keyed hash of the address
--                        (HMAC with EMAIL_HASH_KEY, D-094 item 1; the address is user-service's),
--                        when it was confirmed from that mailbox, and when it was removed. At most
--                        one not removed per person. Rows are added with part 3 (adding or
--                        confirming an email); part 2 reads them.
--   factor_state         gains the kind `email`: one row per email factor, its person always the
--                        email's (composite reference), under 0013's rules (a cancel is final,
--                        `counts_from` never backdated).
--   email_challenges     an emailed code, bound to its secure link and person: only
--                        HMAC(OTP_PEPPER, `<id>:<code>`); 10 minutes (15 at most here), 5 tries.
--                        A right code ends it and records, in the same statement, the email factor
--                        that passed and the hash of the one-time pass that browser got (10 minutes
--                        at most here, the service uses 5), used once. A freeze voids live codes
--                        and unused passes (`voided_at`).
--   email_code_failures  one row per wrong code, per person, so the lock across challenges (10 wrong
--                        within 24 hours lock it for 24 hours, D-094 item 2) cannot be reset by
--                        starting a new code. Append-only for every role.
-- All system-only, like the rest of authsec: svc_auth_app as actor kind `system`, RLS forced; no
-- delete anywhere (retention is a later job, §22), and updates only of the columns named.
set local role svc_auth_owner;

create table authsec.email_factors (
  id uuid primary key,
  user_id uuid not null,
  address_hash text not null check (address_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz,
  removed_at timestamptz,
  constraint email_factors_confirmed check (confirmed_at is null or confirmed_at >= created_at),
  constraint email_factors_removed check (removed_at is null or removed_at >= created_at),
  -- For the composite references: a factor's and a challenge's person is the email's.
  constraint email_factors_owner unique (id, user_id)
);
create unique index email_factors_one_live on authsec.email_factors (user_id)
  where removed_at is null;
alter table authsec.email_factors enable row level security;
alter table authsec.email_factors force row level security;

alter table authsec.factor_state drop constraint factor_state_kind_check;
alter table authsec.factor_state add constraint factor_state_kind_check
  check (kind in ('passkey', 'email'));
alter table authsec.factor_state add column email_factor_id uuid;
alter table authsec.factor_state add constraint factor_state_email_owner
  foreign key (email_factor_id, user_id) references authsec.email_factors (id, user_id);
alter table authsec.factor_state add constraint factor_state_email
  check ((kind = 'email') = (email_factor_id is not null));
alter table authsec.factor_state add constraint factor_state_one_email unique (email_factor_id);

create table authsec.email_challenges (
  id uuid primary key,
  user_id uuid not null,
  link_id uuid not null references authsec.secure_links (id),
  code_hash text not null check (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  attempts int not null default 0 check (attempts between 0 and 5),
  ended_at timestamptz,
  passed_at timestamptz,
  email_factor_id uuid,
  pass_hash text check (pass_hash ~ '^[0-9a-f]{64}$'),
  pass_expires_at timestamptz,
  pass_used_at timestamptz,
  voided_at timestamptz,
  constraint email_challenges_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '15 minutes'),
  constraint email_challenges_factor_owner foreign key (email_factor_id, user_id)
    references authsec.email_factors (id, user_id),
  -- A pass only on an ended challenge, naming the email that passed, with its secret's hash and
  -- expiry (10 minutes at most); used only if it exists.
  constraint email_challenges_pass check (
    (passed_at is null) = (email_factor_id is null)
    and (passed_at is null) = (pass_hash is null)
    and (pass_hash is null) = (pass_expires_at is null)
    and (passed_at is null or ended_at is not null)
    and (pass_expires_at is null or pass_expires_at <= passed_at + interval '10 minutes')
    and (pass_used_at is null or pass_hash is not null)),
  constraint email_challenges_void check (voided_at is null or ended_at is not null),
  constraint email_challenges_pass_hash unique (pass_hash),
  -- For email_code_failures' composite reference: a failure's person is its code's.
  constraint email_challenges_owner unique (id, user_id)
);
create index email_challenges_link on authsec.email_challenges (link_id) where ended_at is null;
create index email_challenges_user on authsec.email_challenges (user_id, created_at);
alter table authsec.email_challenges enable row level security;
alter table authsec.email_challenges force row level security;

create table authsec.email_code_failures (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null,
  challenge_id uuid not null,
  at timestamptz not null default now(),
  constraint email_code_failures_owner foreign key (challenge_id, user_id)
    references authsec.email_challenges (id, user_id)
);
create index email_code_failures_user on authsec.email_code_failures (user_id, at);
alter table authsec.email_code_failures enable row level security;
alter table authsec.email_code_failures force row level security;

-- What grants alone cannot say, for every role.
-- A removed email stays removed; a confirmation is never moved or cleared.
create function authsec.email_factors_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.removed_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a removed email is final';
  end if;
  if old.confirmed_at is not null and new.confirmed_at is distinct from old.confirmed_at then
    raise exception using errcode = 'P0001', message = 'authsec: a confirmation is final';
  end if;
  return new;
end
$$;
create trigger email_factors_rules before update on authsec.email_factors
  for each row execute function authsec.email_factors_rules();

-- A live challenge may count a wrong try (never fewer), end, or pass before its expiry; once
-- ended, only its pass may be used (once, before the pass expires) or the whole row voided (once); a
-- voided row is final.
create function authsec.email_challenges_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.voided_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a voided code is final';
  end if;
  if new.attempts < old.attempts then
    raise exception using errcode = 'P0001', message = 'authsec: tries never go back';
  end if;
  if old.ended_at is not null then
    if new.ended_at is distinct from old.ended_at or new.attempts is distinct from old.attempts
      or new.passed_at is distinct from old.passed_at
      or new.email_factor_id is distinct from old.email_factor_id
      or new.pass_hash is distinct from old.pass_hash
      or new.pass_expires_at is distinct from old.pass_expires_at
      or (old.pass_used_at is not null and new.pass_used_at is distinct from old.pass_used_at) then
      raise exception using errcode = 'P0001', message = 'authsec: an ended code is final';
    end if;
    if old.pass_used_at is null and new.pass_used_at is not null
      and (old.pass_expires_at is null or old.pass_expires_at <= now()) then
      raise exception using errcode = 'P0001', message = 'authsec: an expired pass is never used';
    end if;
    return new;
  end if;
  if new.passed_at is not null and old.expires_at <= now() then
    raise exception using errcode = 'P0001', message = 'authsec: an expired code never passes';
  end if;
  if new.pass_used_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a pass is used after it is recorded';
  end if;
  return new;
end
$$;
create trigger email_challenges_rules before update on authsec.email_challenges
  for each row execute function authsec.email_challenges_rules();

create function authsec.email_code_failures_append_only() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  raise exception using errcode = 'P0001', message = 'authsec: failures are append-only';
end
$$;
create trigger email_code_failures_append_only
  before update or delete or truncate on authsec.email_code_failures
  for each statement execute function authsec.email_code_failures_append_only();

revoke update, delete on authsec.email_factors from svc_auth_app;
grant update (confirmed_at, removed_at) on authsec.email_factors to svc_auth_app;
revoke update, delete on authsec.email_challenges from svc_auth_app;
grant update (attempts, ended_at, passed_at, email_factor_id, pass_hash, pass_expires_at,
  pass_used_at, voided_at) on authsec.email_challenges to svc_auth_app;
revoke update, delete, truncate on authsec.email_code_failures from svc_auth_app;

create policy email_factors_system on authsec.email_factors for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy email_challenges_system on authsec.email_challenges for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy email_code_failures_system on authsec.email_code_failures for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
