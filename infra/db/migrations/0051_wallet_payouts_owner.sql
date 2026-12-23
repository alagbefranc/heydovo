-- wallet-payments-service: a store's payouts are read by its owner alone (the owner, 2026-12-23;
-- docs/AUTH.md §7, docs/RLS_POLICIES.md "wallet tables"). `payouts_select` (0028) let a manager read
-- them too; a manager keeps the week's sales, fee and refunds, which come from the holds, refunds and
-- ledger, whose policies are unchanged. An owner still reads for a paused or closed store (D-047),
-- and the wallet's own work (`system`: the payout run, admin-service) reads them all. Insert and
-- update stay `system` only.
set local role svc_wallet_owner;

drop policy payouts_select on wallet.payouts;
create policy payouts_select on wallet.payouts for select to svc_wallet_app using (
  (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'vendor'
      and (select ctx.vendor_role()) = 'owner'
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed')
      and vendor_id = (select ctx.vendor_id())));
reset role;
