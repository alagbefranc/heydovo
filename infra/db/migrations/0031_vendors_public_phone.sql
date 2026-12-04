-- vendor-service: the store's public contact phone (D-128 item 1; services/vendor-service/CLAUDE.md).
-- What a courier or a customer may call, set by the vendor's owner in the portal (updateProfile)
-- and read by order-booking at order.ready (getPickupLocation). Never a staff member's verified
-- number (D-074), except the owner's own (D-132 item 2): the service refuses a public phone another
-- person holds in vendors.staff_phones, and the staff phone claim below refuses another person's
-- claim of a vendor's public phone.
set local role svc_vendor_owner;

alter table vendors.vendors
  add column public_phone_e164 text check (public_phone_e164 ~ '^\+[1-9][0-9]{6,14}$');
create index vendors_public_phone on vendors.vendors (public_phone_e164)
  where public_phone_e164 is not null;

-- A vendor's person may now write the public phone as well as the display name.
drop trigger vendors_vendor_columns on vendors.vendors;
create trigger vendors_vendor_columns before update on vendors.vendors
  for each row execute function vendors.vendor_columns_guard('display_name', 'public_phone_e164');

-- The owner only (defence in depth: the service checks the role first).
create function vendors.public_phone_owner_only() returns trigger language plpgsql as $$
begin
  if (select ctx.actor_kind()) = 'vendor' and (select ctx.vendor_role()) is distinct from 'owner'
    and new.public_phone_e164 is distinct from old.public_phone_e164 then
    raise exception 'only the owner sets the public phone' using errcode = '42501';
  end if;
  return new;
end
$$;
create trigger vendors_public_phone_owner before update on vendors.vendors
  for each row execute function vendors.public_phone_owner_only();

-- Never a staff number (D-074), except the vendor owner's own (D-132 item 2): a staff claim of a
-- vendor's public phone by anyone but that vendor's owner is refused here, under a transaction lock
-- on the number, so it sees a public phone committed while it waited. 23505 is "in use". The other
-- order (a public phone that is already a staff number) is checked by the service before the save
-- (the vendor actor cannot read staff_phones; see the service CLAUDE.md).
-- The staff side: a claim runs as the service's system actor, which reads every vendor.
create function vendors.staff_phone_not_public() returns trigger language plpgsql as $$
begin
  perform pg_advisory_xact_lock(hashtext('vendors.phone:' || new.phone_e164));
  if exists (select 1 from vendors.vendors v where v.public_phone_e164 = new.phone_e164
    and not exists (select 1 from vendors.vendor_staff s where s.vendor_id = v.id
      and s.role = 'owner' and s.auth_user_id = new.auth_user_id)) then
    raise exception 'the number is a public phone' using errcode = '23505';
  end if;
  return new;
end
$$;
create trigger staff_phones_not_public before insert on vendors.staff_phones
  for each row execute function vendors.staff_phone_not_public();

reset role;
