-- wallet: two refunds on one order are two refunds, and two payout runs pay a store once (D-223).
--   refunds.part         which payment a refund gives back, as on wallet.holds; null: the whole
--                        order or booking, as every refund before this. refunds_once is now one
--                        refund per ref, reason, item and part (docs/ALGORITHMS.md §20).
--   payouts.claimed_at   when a run last took the payout to send it. For 10 minutes no other run
--                        may send another amount for it (services/wallet-payments-service).
-- Additive: both columns are nullable, and no refund stored can break the wider key. The policies
-- are unchanged: only the wallet's own work (`system`) writes either table.
set local role svc_wallet_owner;

alter table wallet.refunds
  add column part text,
  add constraint refunds_part_check check (part in ('order', 'delivery_extra', 'final_extra')),
  add constraint refunds_final_extra_booking check (part <> 'final_extra' or ref_type = 'booking');

drop index wallet.refunds_once;
create unique index refunds_once on wallet.refunds
  (ref_type, ref_id, reason_kind, coalesce(item_id, '00000000-0000-0000-0000-000000000000'::uuid),
   coalesce(part, ''))
  where reason_kind not in ('goodwill', 'other');

alter table wallet.payouts add column claimed_at timestamptz;

reset role;
