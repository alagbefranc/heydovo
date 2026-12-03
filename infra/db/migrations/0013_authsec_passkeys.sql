-- auth-security-service, step 6 slice 6 (passkeys; D-076, D-079, D-081 A3, B2, C3, C5; D-082
-- 3.10; D-092; D-093; docs/RLS_POLICIES.md "authsec passkey tables"; services/auth-security-service/CLAUDE.md).
--   passkeys             each person's passkeys: the credential id, the COSE public key (never a
--                        private key), the sign count, the relying-party id it belongs to (an exact
--                        host, separate per environment, D-081 B2) and its transports. Revoking is
--                        final; the sign count never goes back; a passkey whose count went back is
--                        flagged (`flagged_at`, final) and stops counting.
--   factor_state         one row per reset factor (a passkey now; the email factor comes with its
--                        table), its person always the passkey's: when it starts counting
--                        (`counts_from`) and whether it was cancelled, and by whom. A cancel is final.
--                        The `counts_from` rule (trigger): at insert null or not before the row's
--                        creation; once set it is never cleared and never moved earlier; set from
--                        null only to now or later. So a waiting factor can never be backdated into
--                        counting.
--   webauthn_challenges  a WebAuthn challenge, single use and bound to its secure link (a check) or
--                        registration ticket (a registration) and person (D-081 B2): only its
--                        SHA-256 is kept. A check that passes records, in the same statement that
--                        uses the challenge, the passkey and the hash of the one-time pass the
--                        browser got (D-093 readings, H1): 10 minutes at most, used once.
--   passkey_tickets      the one-time ticket `setPin` answers on a setup page (D-093 item 1): only
--                        its SHA-256, 10 minutes at most (the service uses 5), used once.
-- security_events gains the kind `passkey_counter_regressed`.
-- All system-only, like the rest of authsec: svc_auth_app as actor kind `system`, RLS forced.
-- Created as svc_auth_owner, so svc_auth_app gets the default privileges (0002), narrowed below:
-- no delete anywhere (retention is a later job, §22), and updates only of the columns named.
set local role svc_auth_owner;

create table authsec.passkeys (
  id uuid primary key,
  user_id uuid not null,
  -- Length apart from the pattern: a Postgres regex repeats at most 255 times.
  credential_id text not null check (credential_id ~ '^[A-Za-z0-9_-]+$'
    and char_length(credential_id) between 16 and 1366),
  public_key bytea not null check (octet_length(public_key) between 16 and 1024),
  sign_count bigint not null default 0 check (sign_count between 0 and 4294967295),
  rp_id text not null check (rp_id ~ '^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$'),
  transports text[] not null default '{}' check (cardinality(transports) <= 7
    and array_position(transports, null) is null
    and transports <@ array['ble', 'cable', 'hybrid', 'internal', 'nfc', 'smart-card', 'usb']::text[]),
  created_at timestamptz not null default now(),
  revoked_at timestamptz,
  flagged_at timestamptz,
  constraint passkeys_credential unique (credential_id),
  -- For factor_state's composite reference: a factor's person is its passkey's.
  constraint passkeys_owner unique (id, user_id)
);
create index passkeys_user on authsec.passkeys (user_id);
alter table authsec.passkeys enable row level security;
alter table authsec.passkeys force row level security;

create table authsec.factor_state (
  id uuid primary key,
  user_id uuid not null,
  kind text not null check (kind in ('passkey')),
  passkey_id uuid,
  counts_from timestamptz,
  cancelled_at timestamptz,
  cancelled_by text check (cancelled_by in ('customer', 'staff', 'freeze')),
  created_at timestamptz not null default now(),
  constraint factor_state_passkey_owner foreign key (passkey_id, user_id)
    references authsec.passkeys (id, user_id),
  constraint factor_state_passkey check ((kind = 'passkey') = (passkey_id is not null)),
  constraint factor_state_cancel check ((cancelled_at is null) = (cancelled_by is null)),
  constraint factor_state_counts check (counts_from is null or counts_from >= created_at),
  constraint factor_state_one unique (passkey_id)
);
create index factor_state_user on authsec.factor_state (user_id);
alter table authsec.factor_state enable row level security;
alter table authsec.factor_state force row level security;

create table authsec.passkey_tickets (
  id uuid primary key,
  user_id uuid not null,
  setup_link_id uuid not null references authsec.secure_links (id),
  token_hash text not null check (token_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  constraint passkey_tickets_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '10 minutes'),
  constraint passkey_tickets_hash unique (token_hash)
);
create index passkey_tickets_user on authsec.passkey_tickets (user_id);
alter table authsec.passkey_tickets enable row level security;
alter table authsec.passkey_tickets force row level security;

create table authsec.webauthn_challenges (
  id uuid primary key,
  user_id uuid not null,
  link_id uuid references authsec.secure_links (id),
  ticket_id uuid references authsec.passkey_tickets (id),
  ceremony text not null check (ceremony in ('register', 'assert')),
  challenge_hash text not null check (challenge_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  passed_at timestamptz,
  passkey_id uuid references authsec.passkeys (id),
  pass_hash text check (pass_hash ~ '^[0-9a-f]{64}$'),
  pass_expires_at timestamptz,
  pass_used_at timestamptz,
  -- A check is bound to its link, a registration to its ticket.
  constraint webauthn_challenges_owner check (
    (ceremony = 'assert' and link_id is not null and ticket_id is null)
    or (ceremony = 'register' and ticket_id is not null and link_id is null)),
  -- A challenge lives minutes, not hours (the service uses 5).
  constraint webauthn_challenges_expiry check (expires_at > created_at
    and expires_at <= created_at + interval '10 minutes'),
  -- A pass is recorded only on a used challenge, and names the passkey that passed.
  constraint webauthn_challenges_pass check ((passed_at is null) = (passkey_id is null)
    and (passed_at is null or used_at is not null)),
  -- The browser's pass: only on a passed check, its hash with its expiry (10 minutes at most);
  -- used only if it exists.
  constraint webauthn_challenges_pass_secret check ((pass_hash is null) = (pass_expires_at is null)
    and (pass_hash is null or (ceremony = 'assert' and passed_at is not null
      and pass_expires_at <= passed_at + interval '10 minutes'))
    and (pass_used_at is null or pass_hash is not null)),
  constraint webauthn_challenges_hash unique (challenge_hash),
  constraint webauthn_challenges_pass_hash unique (pass_hash)
);
-- Several live challenges per link (the service keeps 3, D-093 review): an index, not a limit.
create index webauthn_challenges_live on authsec.webauthn_challenges (link_id, ceremony)
  where used_at is null;
create index webauthn_challenges_ticket on authsec.webauthn_challenges (ticket_id)
  where ticket_id is not null;
create index webauthn_challenges_user on authsec.webauthn_challenges (user_id);
alter table authsec.webauthn_challenges enable row level security;
alter table authsec.webauthn_challenges force row level security;

alter table authsec.security_events drop constraint security_events_kind_check;
alter table authsec.security_events add constraint security_events_kind_check
  check (kind in ('frozen', 'unfrozen', 'block_lifted', 'passkey_counter_regressed'));

-- What grants alone cannot say (as 0009's consumed code), for every role.
-- A revoked passkey stays revoked, a flag stays, and the sign count never goes back.
create function authsec.passkeys_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.revoked_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a revoked passkey is final';
  end if;
  if old.flagged_at is not null and new.flagged_at is distinct from old.flagged_at then
    raise exception using errcode = 'P0001', message = 'authsec: a flag is final';
  end if;
  if new.sign_count < old.sign_count then
    raise exception using errcode = 'P0001', message = 'authsec: a sign count never goes back';
  end if;
  return new;
end
$$;
create trigger passkeys_rules before update on authsec.passkeys
  for each row execute function authsec.passkeys_rules();

-- A cancelled factor stays cancelled; `counts_from` per the rule in the header.
create function authsec.factor_state_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.cancelled_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a cancelled factor is final';
  end if;
  if old.counts_from is not null and (new.counts_from is null or new.counts_from < old.counts_from) then
    raise exception using errcode = 'P0001', message = 'authsec: counts_from never moves earlier';
  end if;
  if old.counts_from is null and new.counts_from is not null and new.counts_from < now() then
    raise exception using errcode = 'P0001', message = 'authsec: counts_from is never backdated';
  end if;
  return new;
end
$$;
create trigger factor_state_rules before update on authsec.factor_state
  for each row execute function authsec.factor_state_rules();

-- A challenge is used once: while unused, using it may record a pass, only before its expiry and
-- with a passkey of the challenge's own person; once used, only its pass may be used, once.
create function authsec.webauthn_challenges_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.used_at is not null then
    if new.used_at is distinct from old.used_at or new.passed_at is distinct from old.passed_at
      or new.passkey_id is distinct from old.passkey_id or new.pass_hash is distinct from old.pass_hash
      or new.pass_expires_at is distinct from old.pass_expires_at
      or (old.pass_used_at is not null and new.pass_used_at is distinct from old.pass_used_at) then
      raise exception using errcode = 'P0001', message = 'authsec: a used challenge is final';
    end if;
    return new;
  end if;
  if new.passed_at is not null then
    if old.expires_at <= now() then
      raise exception using errcode = 'P0001', message = 'authsec: an expired challenge never passes';
    end if;
    if not exists (select 1 from authsec.passkeys p
                   where p.id = new.passkey_id and p.user_id = old.user_id) then
      raise exception using errcode = 'P0001', message = 'authsec: a pass names the person''s own passkey';
    end if;
  end if;
  if new.pass_used_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a pass is used after it is recorded';
  end if;
  return new;
end
$$;
create trigger webauthn_challenges_rules before update on authsec.webauthn_challenges
  for each row execute function authsec.webauthn_challenges_rules();

create function authsec.passkey_tickets_rules() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if old.used_at is not null then
    raise exception using errcode = 'P0001', message = 'authsec: a used ticket is final';
  end if;
  return new;
end
$$;
create trigger passkey_tickets_rules before update on authsec.passkey_tickets
  for each row execute function authsec.passkey_tickets_rules();

revoke update, delete on authsec.passkeys from svc_auth_app;
grant update (sign_count, revoked_at, flagged_at) on authsec.passkeys to svc_auth_app;
revoke update, delete on authsec.factor_state from svc_auth_app;
grant update (counts_from, cancelled_at, cancelled_by) on authsec.factor_state to svc_auth_app;
revoke update, delete on authsec.webauthn_challenges from svc_auth_app;
grant update (used_at, passed_at, passkey_id, pass_hash, pass_expires_at, pass_used_at)
  on authsec.webauthn_challenges to svc_auth_app;
revoke update, delete on authsec.passkey_tickets from svc_auth_app;
grant update (used_at) on authsec.passkey_tickets to svc_auth_app;

create policy passkeys_system on authsec.passkeys for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy factor_state_system on authsec.factor_state for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy webauthn_challenges_system on authsec.webauthn_challenges for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy passkey_tickets_system on authsec.passkey_tickets for all to svc_auth_app
  using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
