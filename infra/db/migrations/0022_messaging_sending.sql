-- messaging-gateway, step 8 slice 2: sending (services/messaging-gateway/CLAUDE.md "Outbound",
-- "Routing rule"; docs/ALGORITHMS.md §15, §22, §23; D-074, D-111).
--   inbound_messages.media_keys  the private R2 keys of an inbound message's photos (never a
--                                provider URL); media_pending while they are copied after the ack,
--                                the one update this service makes to an inbound row.
--   contact_channels   per number: the channel it last wrote from and when, and the WhatsApp
--                      24-hour window (its last WhatsApp message + 24 h), for the routing rule.
--   outbound_messages  every message.send handled: keyed by the send event's id and idempotency
--                      key (one send per key), the text as stored with pickup codes, one-time
--                      codes and link paths masked (never the sent text), the channel asked for
--                      and the one that delivered, the status from Telnyx's receipts, an error
--                      code only.
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, system only (the queue consumer and
-- the signed webhook act for no known person). No delete until the retention job (slice 6).
set local role svc_messaging_owner;

alter table messaging.inbound_messages add column media_keys text[] not null default '{}'
  check (cardinality(media_keys) <= 10
    and array_to_string(media_keys, ' ') !~ '[^A-Za-z0-9/_. -]'
    and array_to_string(media_keys, ' ') !~* 'https?:'),
  add column media_pending boolean not null default false;
create index inbound_messages_media_pending on messaging.inbound_messages (received_at)
  where media_pending;

create table messaging.contact_channels (
  phone_e164 text primary key check (phone_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  last_inbound_channel text not null check (last_inbound_channel in ('sms', 'rcs', 'whatsapp')),
  last_inbound_at timestamptz not null,
  whatsapp_window_expires_at timestamptz
);
alter table messaging.contact_channels enable row level security;
alter table messaging.contact_channels force row level security;

create table messaging.outbound_messages (
  id uuid primary key,
  idempotency_key text not null unique check (idempotency_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  to_e164 text not null check (to_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  priority text not null check (priority in ('high', 'normal', 'low')),
  channel_requested text check (channel_requested in ('sms', 'rcs', 'whatsapp')),
  channel_delivered text check (channel_delivered in ('rcs', 'sms', 'mms', 'whatsapp')),
  -- Masked (§23): never a link's path, so never a live /l/ token.
  text_redacted text not null check (char_length(text_redacted) <= 4096
    and text_redacted !~ '/l/[A-Za-z0-9_-]{20,}'),
  status text not null
    check (status in
      ('sending', 'sent', 'delivered', 'failed', 'unconfirmed', 'refused', 'unknown')),
  provider_message_id text unique check (provider_message_id ~ '^[A-Za-z0-9-]{1,128}$'),
  error text check (error ~ '^[A-Za-z0-9_.:-]{1,60}$'),
  claimed_at timestamptz,
  -- The current try's token: only its holder records the outcome.
  claim_token uuid,
  created_at timestamptz not null,
  sent_at timestamptz,
  delivered_at timestamptz
);
create index outbound_messages_created on messaging.outbound_messages (created_at);
-- The sweeps (src/outbound.ts reapSends): sends still in a try, and sends awaiting a final receipt.
create index outbound_messages_sweep on messaging.outbound_messages (status, sent_at)
  where status in ('sending', 'sent');
alter table messaging.outbound_messages enable row level security;
alter table messaging.outbound_messages force row level security;

revoke delete on messaging.contact_channels, messaging.outbound_messages from svc_messaging_app;
-- 0021 revoked update on inbound_messages; only the photo keys and their flag can change.
grant update (media_keys, media_pending) on messaging.inbound_messages to svc_messaging_app;
create policy inbound_messages_update on messaging.inbound_messages for update
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

create policy contact_channels_select on messaging.contact_channels for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy contact_channels_insert on messaging.contact_channels for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');
create policy contact_channels_update on messaging.contact_channels for update
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

create policy outbound_messages_select on messaging.outbound_messages for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy outbound_messages_insert on messaging.outbound_messages for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');
create policy outbound_messages_update on messaging.outbound_messages for update
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
