-- order-booking-service, trades bookings Task 3 (D-166, D-169; docs/superpowers/specs/
-- 2026-12-08-trades-bookings-design.md, order of work item 2). Additive: every column is nullable or
-- has a default, and every check binds only rows that use the new columns, so a booking written
-- before this migration keeps its meaning.
--   slot_id                 the vendor-service slot the booking holds (releaseSlot names the
--                           booking, D-166 item 22).
--   set_off_at, eta_at,     when the pro set off (ON_THE_WAY), the arrival estimate, and when the pro
--   arrived_at              said they arrived (a customer no-show, item 7): BookingView's `setOffAt`
--                           and `arrivedAt`, getStatus's `etaAt`.
--   final_quote_state,      the current final price (items 2 to 5, 18, 21): FinalQuoteState, the
--   final_revision,         revision (1, or 2 after one decline), how far its total passes the
--   final_extra_cents,      amount already approved (0 when it does not), when its wait ends (24
--   final_quote_expires_at  hours or D-165's hold deadline, whichever first), all set together and
--                           only with `final_amount_cents` and `final_summary_hash` (0033).
--   final_tax_cents,        the final summary's tax and total as shown (and hashed), so the page and
--   final_total_cents       the capture never recompute them under changed settings (item 3).
--   final_notes             the pro's description of the work (submitFinalQuote's `notes`, the
--                           page's `work`), never the customer's `notes`.
--   final_reminded_at       the one reminder sent for an unanswered price (item 5).
--   final_hold_id           the wallet's `final_extra` hold, only when there is an extra.
--   final_declines          the prices the customer declined: exactly the revision when the current
--                           price is declined, one less otherwise (D-169 item 3), 0 with no price;
--                           so a price, once sent, is never cleared.
--   offsession_agreed_at,   the off-session charge agreement given with the PIN (D-089 item 3,
--   offsession_terms        D-166 items 1, 13): when, and which wording (its version label).
-- Rights and RLS are 0033's, unchanged: the row policies cover the new columns.
set local role svc_orders_owner;

alter table orders.bookings
  add column slot_id uuid,
  add column set_off_at timestamptz,
  add column eta_at timestamptz,
  add column arrived_at timestamptz,
  add column final_quote_state text check (final_quote_state in ('pending', 'approved', 'declined')),
  add column final_revision smallint check (final_revision between 1 and 2),
  add column final_extra_cents integer check (final_extra_cents >= 0),
  add column final_quote_expires_at timestamptz,
  add column final_tax_cents integer check (final_tax_cents >= 0),
  add column final_total_cents integer check (final_total_cents >= 0),
  add column final_notes text check (char_length(final_notes) between 1 and 500),
  add column final_reminded_at timestamptz,
  add column final_hold_id uuid,
  add column final_declines smallint not null default 0,
  add column offsession_agreed_at timestamptz,
  add column offsession_terms text check (char_length(offsession_terms) between 1 and 40),
  add constraint bookings_final_quote check (
    (final_quote_state is null and final_revision is null and final_extra_cents is null
      and final_tax_cents is null and final_total_cents is null
      and final_quote_expires_at is null)
    or (final_quote_state is not null and final_revision is not null
      and final_extra_cents is not null and final_tax_cents is not null
      and final_total_cents is not null and final_quote_expires_at is not null
      and final_amount_cents is not null)),
  -- coalesce: a check that comes out NULL passes, and a hold with no final price must not.
  add constraint bookings_final_hold
    check (final_hold_id is null or coalesce(final_extra_cents, 0) > 0),
  add constraint bookings_final_declines check (final_declines = coalesce(
    final_revision - case when final_quote_state = 'declined' then 0 else 1 end, 0)),
  add constraint bookings_offsession
    check ((offsession_agreed_at is null) = (offsession_terms is null));

reset role;
