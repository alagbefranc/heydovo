-- authsec: the trades bookings' link purposes (Task 3; D-166 items 17, 18; D-169 items 4, 11, 13).
--   secure_links  gains `final_price` (the final-price page, 24 hours at most) and `late_cancel` (the
--                 late-cancel page, 30 minutes at most). Each is a booking's only and bound to its
--                 summary hash and amount, like `pin_approve`, except that a `final_price` link
--                 carries an amount only for a price above the approved amount (D-169 item 11).
-- Additive: no existing link uses either purpose. System-only, like the rest of authsec.
set local role svc_auth_owner;

alter table authsec.secure_links drop constraint secure_links_purpose_check;
alter table authsec.secure_links add constraint secure_links_purpose_check
  check (purpose in ('setup', 'pin_approve', 'pin_reset', 'topup', 'pay_link', 'track', 'privacy',
    'not_me', 'muse_link', 'clients', 'unfreeze', 'email_confirm', 'factor', 'factor_cancel',
    'factor_undo', 'vault', 'final_price', 'late_cancel'));
alter table authsec.secure_links add constraint secure_links_booking_page_bound
  check (purpose not in ('final_price', 'late_cancel')
    or (ref_type is not null and ref_type = 'booking' and summary_hash is not null
      and (purpose = 'final_price' or amount_cents is not null)));
alter table authsec.secure_links add constraint secure_links_booking_page_lifetime
  check ((purpose <> 'final_price' or expires_at <= created_at + interval '24 hours')
    and (purpose <> 'late_cancel' or expires_at <= created_at + interval '30 minutes'));

reset role;
