-- orders: step 6, a saved card pays (D-156 item 1, D-089 items 4 and 5, D-159;
-- services/order-booking-service/CLAUDE.md "Step 6").
--   saved_card   a PIN plan's card as the summary names it: the Vault's id (never Stripe's), its
--                brand and last 4 (D-134), from the wallet's `getDefaultCard` when the draft was
--                priced; its id is in the summary's hash. Only with a PIN plan.
--   points_used  the Dovo Points the PIN approved (0 to 3, D-089 item 5), from `pin.verified`;
--                a refund gives the card its share of what goes back (D-159). Only with a PIN plan.
-- The runtime role's grants and the table's policies are unchanged (0029): new columns of a row the
-- actor may already read and write.
set local role svc_orders_owner;

alter table orders.orders
  add column saved_card jsonb check (saved_card is null or (jsonb_typeof(saved_card) = 'object'
    and jsonb_typeof(saved_card -> 'cardId') = 'string'
    and (saved_card ->> 'cardId') ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    and jsonb_typeof(saved_card -> 'brand') = 'string'
    and char_length(saved_card ->> 'brand') between 1 and 20
    and jsonb_typeof(saved_card -> 'last4') = 'string'
    and (saved_card ->> 'last4') ~ '^[0-9]{4}$')),
  add column points_used smallint not null default 0 check (points_used between 0 and 3);

-- A card and points belong to a PIN plan only: a payment link names no card and takes no points.
alter table orders.orders add constraint orders_card_on_pin_plan
  check (saved_card is null or (payment_plan ->> 'walletCents')::bigint > 0);
alter table orders.orders add constraint orders_points_on_pin_plan
  check (points_used = 0 or (payment_plan ->> 'walletCents')::bigint > 0);

reset role;
