-- The peers' own data the flows read, as their services would have written it (scripts/test-pg.sh
-- runs this as the database owner, before the tests): the store test/helpers.ts names (VENDOR at
-- LOCATION, approved, pickup and delivery on; a made-up store at a Toronto public place, Union Station) in vendor-service's tables, and a PIN for USER in
-- auth-security-service's (a made-up hash in the stored format: nothing here verifies a PIN; the
-- PIN check itself is auth-security-service's, and its `pin.verified` is the event the tests send),
-- and USER in user-service's (a made-up 555 number, no first name yet: the delivery flow saves it
-- through user-service's AgentApi, D-129) with one saved address, ADDRESS_ID, at another Toronto
-- public place (Nathan Phillips Square). The store's public phone is a made-up 555 number too.
insert into vendors.vendors (id, kind, legal_name, display_name, status, public_phone_e164)
values ('00000000-0000-7000-8000-0000000000b1', 'product', 'Mama''s Kitchen Ltd',
  'Mama''s Kitchen', 'approved', '+14165550101');
insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, geom,
  timezone, pickup_enabled, delivery_enabled, delivery_radius_m)
values ('00000000-0000-7000-8000-0000000000b2', '00000000-0000-7000-8000-0000000000b1',
  '65 Front St W', 'Toronto', 'ON', 'M5J 1E6',
  extensions.st_setsrid(extensions.st_makepoint(-79.3806, 43.6453), 4326)::extensions.geography,
  'America/Toronto', true, true, 10000);
insert into authsec.pins (user_id, pin_hash, pepper_version)
values ('00000000-0000-7000-8000-0000000000a1',
  '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1);
insert into users.users (id, phone_e164)
values ('00000000-0000-7000-8000-0000000000a1', '+14165550102');
insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
values ('00000000-0000-7000-8000-0000000000c1', '00000000-0000-7000-8000-0000000000a1',
  '100 Queen St W', 'Toronto', 'ON', 'M5H 2N2',
  'SRID=4326;POINT(-79.3841 43.6534)', true);
