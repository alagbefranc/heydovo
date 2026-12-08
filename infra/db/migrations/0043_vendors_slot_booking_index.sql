-- vendors: find a booking's slot by its booking (D-172; docs/PENDING.md, vendor-service PR 3c).
-- `booking.cancelled` names only the booking, so freeing its slot looked it up by a scan. A free
-- slot has no booking (calendar_slots_hold), so the index covers only slots that have one. Not
-- unique: the schema does not say one booking holds one slot. Grants and RLS unchanged.
set local role svc_vendor_owner;

create index calendar_slots_booking on vendors.calendar_slots (booking_id)
  where booking_id is not null;

reset role;
