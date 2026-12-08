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
-- D-136: a second store with no public phone (pickup only; delivery on, so the phone is the reason),
-- and a WhatsApp-only customer (no phone, a made-up WhatsApp id) with one saved address.
insert into vendors.vendors (id, kind, legal_name, display_name, status)
values ('00000000-0000-7000-8000-0000000000b4', 'product', 'Quiet Corner Ltd', 'Quiet Corner',
  'approved');
insert into vendors.vendor_locations (id, vendor_id, line1, city, province, postal_code, geom,
  timezone, pickup_enabled, delivery_enabled, delivery_radius_m)
values ('00000000-0000-7000-8000-0000000000b5', '00000000-0000-7000-8000-0000000000b4',
  '65 Front St W', 'Toronto', 'ON', 'M5J 1E6',
  extensions.st_setsrid(extensions.st_makepoint(-79.3806, 43.6453), 4326)::extensions.geography,
  'America/Toronto', true, true, 10000);
insert into users.users (id, pending_bsuid)
values ('00000000-0000-7000-8000-0000000000a2', 'wa-test-only-0001');
insert into users.addresses (id, user_id, line1, city, province, postal_code, geom, is_default)
values ('00000000-0000-7000-8000-0000000000c2', '00000000-0000-7000-8000-0000000000a2',
  '100 Queen St W', 'Toronto', 'ON', 'M5H 2N2',
  'SRID=4326;POINT(-79.3841 43.6534)', true);
-- catalogue-quotes-service's rows (as its vendor-status consumer and the vendor portal write them):
-- both stores approved, test/helpers.ts's three products at LOCATION at the prices the flows
-- expect, and one product at the store with no public phone.
insert into catalogue.vendor_signals_cache (vendor_id, kind, status, status_at)
values ('00000000-0000-7000-8000-0000000000b1', 'product', 'approved', now()),
  ('00000000-0000-7000-8000-0000000000b4', 'product', 'approved', now());
insert into catalogue.products (id, vendor_id, location_id, name, category, price_cents,
  tax_category, in_stock)
values
  ('00000000-0000-7000-8000-0000000000d1', '00000000-0000-7000-8000-0000000000b1',
    '00000000-0000-7000-8000-0000000000b2', 'Palm oil 1L', 'pantry', 899, 'grocery', true),
  ('00000000-0000-7000-8000-0000000000d2', '00000000-0000-7000-8000-0000000000b1',
    '00000000-0000-7000-8000-0000000000b2', 'Puna yam', 'produce', 1250, 'grocery', true),
  ('00000000-0000-7000-8000-0000000000d3', '00000000-0000-7000-8000-0000000000b1',
    '00000000-0000-7000-8000-0000000000b2', 'Plantain chips', 'snacks', 199, 'prepared_food', true),
  ('00000000-0000-7000-8000-0000000000d4', '00000000-0000-7000-8000-0000000000b4',
    '00000000-0000-7000-8000-0000000000b5', 'Palm oil 1L', 'pantry', 899, 'grocery', true);
-- D-138 item 2, trades bookings: an approved trade (Fix-It) with one free slot two days ahead and a
-- service with a call-out fee and an emergency one; a trade (Slow Fix) approved in vendor-service
-- but paused in catalogue's signals, so only getService's vendorApproved: false refuses it.
insert into vendors.vendors (id, kind, legal_name, display_name, status)
values ('00000000-0000-7000-8000-0000000000b6', 'service', 'Fix-It Ltd', 'Fix-It', 'approved'),
  ('00000000-0000-7000-8000-0000000000b7', 'service', 'Slow Fix Ltd', 'Slow Fix', 'approved'),
  -- Paused Fix: paused in vendor-service, still approved in catalogue's signals (only getVendor refuses).
  ('00000000-0000-7000-8000-0000000000b8', 'service', 'Paused Fix Ltd', 'Paused Fix', 'paused');
insert into vendors.calendar_slots (id, vendor_id, starts_at, ends_at)
values ('00000000-0000-7000-8000-0000000000e9', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '2 days',
  date_trunc('hour', now()) + interval '2 days 2 hours'),
  -- Two more, later, for the confirmation tests (holdSlot keeps them); the first stays free.
  ('00000000-0000-7000-8000-0000000000eb', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '3 days',
  date_trunc('hour', now()) + interval '3 days 2 hours'),
  ('00000000-0000-7000-8000-0000000000ec', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '4 days',
  date_trunc('hour', now()) + interval '4 days 2 hours'),
  -- For the wallet's LINK_EXPIRED (D-152): its hold lapses unpaid.
  ('00000000-0000-7000-8000-0000000000ed', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '5 days',
  date_trunc('hour', now()) + interval '5 days 2 hours'),
  -- For a booking's repeated YES on our pay page (D-164): its hold lapses unpaid.
  ('00000000-0000-7000-8000-0000000000ee', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '6 days',
  date_trunc('hour', now()) + interval '6 days 2 hours'),
  -- Two for a cancel's release (the PR #136 follow-up N1): one cancelled, one kept, both booked.
  -- Past the 7 days `slotIn` reads, so no other test picks them.
  ('00000000-0000-7000-8000-0000000000e1', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '8 days',
  date_trunc('hour', now()) + interval '8 days 2 hours'),
  ('00000000-0000-7000-8000-0000000000e2', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) + interval '9 days',
  date_trunc('hour', now()) + interval '9 days 2 hours'),
  -- A free slot already started: getAvailability still lists it; the draft must not take it.
  ('00000000-0000-7000-8000-0000000000ea', '00000000-0000-7000-8000-0000000000b6',
  date_trunc('hour', now()) - interval '1 hour', date_trunc('hour', now()) + interval '1 hour');
insert into catalogue.vendor_signals_cache (vendor_id, kind, status, status_at)
values ('00000000-0000-7000-8000-0000000000b6', 'service', 'approved', now()),
  ('00000000-0000-7000-8000-0000000000b7', 'service', 'paused', now()),
  ('00000000-0000-7000-8000-0000000000b8', 'service', 'approved', now());
insert into catalogue.services_offered (id, vendor_id, category, name, pricing_type,
  hourly_rate_cents, callout_fee_cents, emergency_callout_fee_cents)
values ('00000000-0000-7000-8000-0000000000f6', '00000000-0000-7000-8000-0000000000b6',
  'plumbing', 'Leak repair', 'hourly', 9000, 9900, 14900),
  ('00000000-0000-7000-8000-0000000000f7', '00000000-0000-7000-8000-0000000000b7',
  'plumbing', 'Leak repair', 'hourly', 9000, 9900, null),
  ('00000000-0000-7000-8000-0000000000f8', '00000000-0000-7000-8000-0000000000b8',
  'plumbing', 'Leak repair', 'hourly', 9000, 9900, null);
