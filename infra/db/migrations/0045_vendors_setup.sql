-- vendor-service: Get started step 2 for a store not yet approved (D-190; services/vendor-service
-- `saveSetup`, `getSetup`). A location gains where a service happens (`service_places`, D-182
-- item 1), a kitchen's prep time (D-182 item 6) and how far a service at the customer's place
-- travels. Opening hours, until now an approved store's alone, are also written and read by an
-- `applied` or `under_review` store's owner or manager for its own locations (read by any of its
-- people). Approved stores keep exactly their rights; paused, rejected and closed stores still
-- reach no hours; closures stay an approved store's (docs/RLS_POLICIES.md "vendors tables").
set local role svc_vendor_owner;

alter table vendors.vendor_locations
  add column service_places text[] not null default '{}'
    check (service_places <@ array['vendor_place', 'customer_place']::text[]
      and cardinality(service_places) <= 2
      and (cardinality(service_places) < 2 or service_places[1] <> service_places[2])),
  add column prep_minutes integer check (prep_minutes between 5 and 240),
  add column travel_radius_m integer check (travel_radius_m between 1000 and 100000);

-- A vendor's person may write the three new columns as well (and still nothing else).
drop trigger vendor_locations_vendor_columns on vendors.vendor_locations;
create trigger vendor_locations_vendor_columns before update on vendors.vendor_locations
  for each row execute function vendors.vendor_columns_guard('pickup_enabled', 'delivery_enabled',
    'self_delivery_enabled', 'delivery_radius_m', 'pickup_hold_minutes', 'paused', 'paused_at',
    'service_area', 'service_places', 'prep_minutes', 'travel_radius_m');

drop policy vendor_hours_select on vendors.vendor_hours;
drop policy vendor_hours_insert on vendors.vendor_hours;
drop policy vendor_hours_delete on vendors.vendor_hours;
create policy vendor_hours_select on vendors.vendor_hours for select to svc_vendor_app using (
  ((select ctx.actor_kind()) = 'vendor'
    and (select ctx.vendor_status()) in ('approved', 'applied', 'under_review')
    and location_id in (select l.id from vendors.vendor_locations l
      where l.vendor_id = (select ctx.vendor_id())))
  or (select ctx.actor_kind()) = 'system'
  or (select ctx.staff_role()) in ('ops', 'owner'));
create policy vendor_hours_insert on vendors.vendor_hours for insert to svc_vendor_app with check (
  (select ctx.actor_kind()) = 'vendor'
  and (select ctx.vendor_status()) in ('approved', 'applied', 'under_review')
  and (select ctx.vendor_role()) in ('owner', 'manager')
  and location_id in (select l.id from vendors.vendor_locations l
    where l.vendor_id = (select ctx.vendor_id())));
create policy vendor_hours_delete on vendors.vendor_hours for delete to svc_vendor_app using (
  (select ctx.actor_kind()) = 'vendor'
  and (select ctx.vendor_status()) in ('approved', 'applied', 'under_review')
  and (select ctx.vendor_role()) in ('owner', 'manager')
  and location_id in (select l.id from vendors.vendor_locations l
    where l.vendor_id = (select ctx.vendor_id())));

reset role;
