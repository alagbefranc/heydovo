-- wallet: the `final_extra` part (trades bookings Task 3; D-166 items 4, 14; D-169 item 5): a
-- booking's final price above the amount already approved, as a second PIN hold on the saved card
-- or a payment link for the difference. A booking's only, on both tables, as the contract's
-- PaymentPart refuses it on an order. Additive: no existing row uses it. RLS unchanged.
set local role svc_wallet_owner;

alter table wallet.holds
  drop constraint holds_part_check,
  add constraint holds_part_check check (part in ('order', 'delivery_extra', 'final_extra')),
  add constraint holds_final_extra_booking check (part <> 'final_extra' or ref_type = 'booking');

alter table wallet.payment_links
  drop constraint payment_links_part_check,
  add constraint payment_links_part_check check (part in ('order', 'delivery_extra', 'final_extra')),
  add constraint payment_links_final_extra_booking
    check (part <> 'final_extra' or ref_type = 'booking');

reset role;
