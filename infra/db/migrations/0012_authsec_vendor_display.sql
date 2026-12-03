-- auth-security-service, step 6 slice 5 follow-up (D-090; docs/ALGORITHMS.md §17;
-- services/auth-security-service/CLAUDE.md, "Built (step 6, slice 5)").
--   vendor_action_links  gains what the vendor's one-tap link page shows (D-090 item 2): the
--                        order's short ref (a ready link only), the store (location) name and the
--                        vendor's language. Display text from the link's creator (order-booking,
--                        vendor-service), never read for authority: the binding stays the ids.
--                        Not null where the page always needs them. No link row exists yet (the
--                        service is not deployed), so adding them not null fails loudly rather
--                        than guess a value if one ever does.
--   command_signals      the `accept` kind (D-090 item 1): an accept ends a run of declines, so
--                        "three declines in a row" means none accepted between them.
-- RLS and rights are unchanged: svc_auth_app reads and adds the new columns with the table (0011)
-- and updates none of them.
set local role svc_auth_owner;

alter table authsec.vendor_action_links
  add column order_ref text check (order_ref ~ '^[DPB][0-9]{4,6}$'),
  -- The store name is held to what one looks like (packages/contracts `StoreName`). The CHECK
  -- refuses what a database can say without depending on its locale: control, zero-width and
  -- bidi characters, leading or trailing spaces, a web address (`://`, `www.`, a dotted domain)
  -- and a phone number (7 digits or more). The positive rule (letters, digits, spaces and common
  -- punctuation only) is the contract's, checked by the service on the way in and out.
  add column store_name text not null check (char_length(store_name) between 1 and 80
    and store_name = btrim(store_name)
    and store_name !~ '[\x01-\x1f\x7f-\x9f\u200b-\u200d\u2060\ufeff\u202a-\u202e\u2066-\u2069]'
    and store_name !~* '://|www\.'
    and store_name !~ '[A-Za-z0-9]\.[A-Za-z]{2,}'
    and char_length(regexp_replace(store_name, '[^0-9]', '', 'g')) < 7),
  add column locale text not null check (locale in ('en', 'fr')),
  -- A ready link names its order's ref; a pause link names none (as `order_id`, 0011).
  add constraint vendor_action_links_display check ((action = 'ready') = (order_ref is not null));

alter table authsec.command_signals drop constraint command_signals_kind_check;
alter table authsec.command_signals add constraint command_signals_kind_check check (kind in (
  'plain_decline', 'unknown_ref', 'accept'));

reset role;
