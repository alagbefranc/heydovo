-- vendor-service: the index on `vendors.calendar_slots (booking_id)` (0043; D-172). `booking.cancelled`
-- names only the booking, so freeing its slot looks it up by `booking_id`; a free slot has none
-- (calendar_slots_hold), so the index is partial. Not unique: the schema does not say one booking
-- holds one slot.
\ir helpers.psql
select plan(2);

select is(
  (select indexdef from pg_indexes
   where schemaname = 'vendors' and tablename = 'calendar_slots'
     and indexname = 'calendar_slots_booking'),
  'CREATE INDEX calendar_slots_booking ON vendors.calendar_slots USING btree (booking_id) WHERE (booking_id IS NOT NULL)',
  'calendar_slots_booking: a btree on booking_id, only where it is set');

select is(
  (select array_agg(i.relname::text order by i.relname)
   from pg_index x join pg_class i on i.oid = x.indexrelid
   where x.indrelid = 'vendors.calendar_slots'::regclass),
  array['calendar_slots_booking', 'calendar_slots_pkey', 'calendar_slots_vendor',
        'calendar_slots_vendor_id_starts_at_ends_at_key'],
  'calendar_slots keeps its other indexes');

select * from finish();
rollback;
