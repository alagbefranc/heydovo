-- authsec: the email address hash's key version (step 6 slice 6 part 3a; D-095 item 2).
--   email_factors.key_version  which EMAIL_HASH_KEY_V<n> made `address_hash` (1 to 9, as the
--                              service's config holds them), so the key can be rotated without
--                              every person confirming their email again: notification-service
--                              hashes the stored address with that version's key. Set when the
--                              row is added and never changed (no update grant, a trigger for
--                              every role). Rows existing before this file were all made with
--                              version 1, the only key there was; new rows must name it.

set local role svc_auth_owner;

alter table authsec.email_factors
  add column key_version smallint not null default 1
    constraint email_factors_key_version check (key_version between 1 and 9);
alter table authsec.email_factors alter column key_version drop default;

-- A hash keeps the version that made it, for every role (a new hash is a new row).
create function authsec.email_factors_key_version() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if new.key_version is distinct from old.key_version
    or new.address_hash is distinct from old.address_hash then
    raise exception using errcode = 'P0001', message = 'authsec: an address hash and its key version are final';
  end if;
  return new;
end
$$;
create trigger email_factors_key_version before update on authsec.email_factors
  for each row execute function authsec.email_factors_key_version();

reset role;
