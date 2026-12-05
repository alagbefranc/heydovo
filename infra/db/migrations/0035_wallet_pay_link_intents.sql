-- wallet: payment links authorised on our pay page (D-152; docs/design/pay-page-plan.md "Stripe
-- design"; services/wallet-payments-service/CLAUDE.md).
--   payment_links  a link is either a Stripe Checkout Session (`session_id`, links opened before
--                  D-152 or with PAY_LINK_MODE=checkout) or a PaymentIntent the pay page confirms
--                  (`payment_intent_id`); exactly one. `url` is Checkout's for the first and
--                  null for the second: our `pay_link` link carries a live token, kept nowhere
--                  here (auth-security keeps only its hash; D-152, the owner 2026-12-05).
--                  `hold_kind` is what a payment becomes: `link_auth` (manual capture, captured at
--                  fulfilment, voided on release) or `link` (paid at once: Checkout, or a trades
--                  booking charged at once). `failed_attempts` counts declines (card testing: the
--                  PaymentIntent is cancelled after 5). `summary_hash`: the summary the customer
--                  said YES to, bound into the `pay_link` link (a new summary is a new link).
--   holds          kind `link_auth`: a link authorisation, like a card hold (a PaymentIntent, no
--                  saved card, no points). `capture_before`: when the authorisation lapses (about
--                  7 days after it was made).
-- RLS: unchanged (system only on payment_links; holds as before; docs/RLS_POLICIES.md).
set local role svc_wallet_owner;

alter table wallet.payment_links
  alter column session_id drop not null,
  alter column url drop not null,
  drop constraint payment_links_url_check,
  add column payment_intent_id text unique check (payment_intent_id ~ '^pi_[A-Za-z0-9_]{6,250}$'),
  add column hold_kind text not null default 'link' check (hold_kind in ('link', 'link_auth')),
  add column failed_attempts integer not null default 0 check (failed_attempts >= 0),
  add column summary_hash text check (summary_hash ~ '^[a-f0-9]{64}$'),
  add constraint payment_links_one_way check ((session_id is null) <> (payment_intent_id is null)),
  add constraint payment_links_url check (
    (session_id is not null and char_length(url) <= 2000 and url ~ '^https://checkout\.stripe\.com/')
    or (payment_intent_id is not null and url is null)),
  -- A link authorisation is always a PaymentIntent the page confirms.
  add constraint payment_links_auth_intent check (hold_kind = 'link' or payment_intent_id is not null);
-- A freeze (security.block_set): the customer's PaymentIntent links still within their 30 minutes.
create index payment_links_user_intents on wallet.payment_links (user_id, expires_at)
  where payment_intent_id is not null;
-- The wallet's sweep: open PaymentIntent links past their expiry.
create index payment_links_open_intents on wallet.payment_links (expires_at)
  where status = 'open' and payment_intent_id is not null;

alter table wallet.holds
  drop constraint holds_kind_check,
  add constraint holds_kind_check check (kind in ('card', 'link', 'link_auth')),
  drop constraint holds_card,
  add constraint holds_card check (kind <> 'card'
    or (saved_card_id is not null and stripe_payment_intent_id is not null)),
  add constraint holds_link_auth check (kind <> 'link_auth'
    or (stripe_payment_intent_id is not null and saved_card_id is null)),
  add column capture_before timestamptz;

reset role;
