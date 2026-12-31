-- wallet: the two refund reasons of an order no courier could be had for (the owner's item 30,
-- D-241): `no_courier` (cancelled: everything back) and `no_courier_pickup` (the customer collects
-- it: the delivery fee, its tax and any extra back). The contract has both; until the wallet takes
-- them, nothing writes either.
-- Only wider: every reason allowed before is allowed still, so no stored refund can break it, and
-- the service live before this works as before. Policies, rights and indexes are unchanged; each of
-- the two is once per order and part (refunds_once, 0052), as every reason but a person's own.
-- A table in use makes this fail within seconds, to run again, rather than hold up the refunds.
set local lock_timeout = '5s';
set local role svc_wallet_owner;

alter table wallet.refunds
  drop constraint refunds_reason_kind_check,
  add constraint refunds_reason_kind_check check (reason_kind in ('customer_cancelled',
    'vendor_declined', 'auto_cancelled', 'delivery_failed', 'substitution_refused', 'item_issue',
    'over_cap_cancel', 'over_cap_pickup', 'no_courier', 'no_courier_pickup', 'dispute_outcome',
    'goodwill', 'other'));

reset role;
