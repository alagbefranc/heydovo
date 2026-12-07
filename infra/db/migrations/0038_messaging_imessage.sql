-- messaging: iMessage on the Blooio line (D-162; packages/contracts Channel and DeliveredChannel).
--   inbound_messages.channel, contact_channels.last_inbound_channel,
--   outbound_messages.channel_requested   take `imessage` beside sms, rcs and whatsapp
--   outbound_messages.channel_delivered    takes `imessage` beside rcs, sms, mms and whatsapp
--   provider_message_id (both tables)      may hold an underscore: Blooio's ids are `msg_…`
-- Only wider: every row the old checks took, the new ones take, so nothing written is refused.
-- No grant or policy changes (0021, 0022, 0024). Each ALTER takes its table's lock until the file
-- commits: a short lock timeout fails the run fast (run it again) instead of queueing the webhook
-- and the send consumer behind it.
set local lock_timeout = '5s';
set local role svc_messaging_owner;

alter table messaging.inbound_messages
  drop constraint inbound_messages_channel_check,
  add constraint inbound_messages_channel_check
    check (channel in ('sms', 'rcs', 'whatsapp', 'imessage')),
  drop constraint inbound_messages_provider_message_id_check,
  add constraint inbound_messages_provider_message_id_check
    check (provider_message_id ~ '^[A-Za-z0-9_-]{1,128}$');

alter table messaging.contact_channels
  drop constraint contact_channels_last_inbound_channel_check,
  add constraint contact_channels_last_inbound_channel_check
    check (last_inbound_channel in ('sms', 'rcs', 'whatsapp', 'imessage'));

alter table messaging.outbound_messages
  drop constraint outbound_messages_channel_requested_check,
  add constraint outbound_messages_channel_requested_check
    check (channel_requested in ('sms', 'rcs', 'whatsapp', 'imessage')),
  drop constraint outbound_messages_channel_delivered_check,
  add constraint outbound_messages_channel_delivered_check
    check (channel_delivered in ('rcs', 'sms', 'mms', 'whatsapp', 'imessage')),
  drop constraint outbound_messages_provider_message_id_check,
  add constraint outbound_messages_provider_message_id_check
    check (provider_message_id ~ '^[A-Za-z0-9_-]{1,128}$');

reset role;
