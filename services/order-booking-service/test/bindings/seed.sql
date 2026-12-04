-- The peers' own data the flows read, as their services would have written it (scripts/test-pg.sh
-- runs this as the database owner, before the tests): the store test/helpers.ts names (VENDOR at
-- LOCATION, approved, pickup and delivery on; a made-up store at a Toronto public place, Union Station) in vendor-service's tables, and a PIN for USER in
-- auth-security-service's (a made-up hash in the stored format: nothing here verifies a PIN; the
-- PIN check itself is auth-security-service's, and its `pin.verified` is the event the tests send).
insert into vendors.vendors (id, kind, legal_name, display_name, status)
values ('00000000-0000-7000-8000-0000000000b1', 'product', 'Mama''s Kitchen Ltd',
  'Mama''s Kitchen', 'approved');
insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, geom,
  timezone, pickup_enabled, delivery_enabled, delivery_radius_m)
values ('00000000-0000-7000-8000-0000000000b2', '00000000-0000-7000-8000-0000000000b1',
  '65 Front St W', 'Toronto', 'ON', 'M5J 1E6',
  extensions.st_setsrid(extensions.st_makepoint(-79.3806, 43.6453), 4326)::extensions.geography,
  'America/Toronto', true, true, 10000);
insert into authsec.pins (user_id, pin_hash, pepper_version)
values ('00000000-0000-7000-8000-0000000000a1',
  '$argon2id$v=19$m=19456,t=2,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaA', 1);
