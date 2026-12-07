-- messaging-gateway: iMessage on the Blooio line (migration 0038; D-162). The channel checks of
-- inbound_messages, contact_channels and outbound_messages take `imessage`, and a provider message
-- id may hold an underscore, as Blooio's do (`msg_…`); nothing else they refuse changes. Run as
-- svc_messaging_app with the system actor, as the webhook and the send consumer write. Every row
-- is added by this test (probe ids below) and rolled back with it, so it can run on a database in
-- use (--existing).
\ir helpers.psql
select plan(11);

\set system '{"actor_kind": "system"}'
\set in_1 00000000-0000-7000-8000-00000000f381
\set in_2 00000000-0000-7000-8000-00000000f382
\set in_3 00000000-0000-7000-8000-00000000f383
\set out_1 00000000-0000-7000-8000-00000000f391
\set out_2 00000000-0000-7000-8000-00000000f392
\set out_3 00000000-0000-7000-8000-00000000f393

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', format($q$insert into messaging.inbound_messages
    (id, provider_message_id, from_e164, channel, type, text_redacted, received_at)
    values (%L, 'msg_t038inbound0001', '+12045550181', 'imessage', 'text', 'hi', now())$q$,
    :'in_1')),
  'ok:1', 'an inbound iMessage with a Blooio message id is stored');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', format($q$insert into messaging.inbound_messages
    (id, provider_message_id, from_e164, channel, type, text_redacted, received_at)
    values (%L, 't038-inbound-0002', '+12045550181', 'telegram', 'text', 'hi', now())$q$,
    :'in_2')),
  '23514', 'an inbound message on a channel nobody named is refused');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', format($q$insert into messaging.inbound_messages
    (id, provider_message_id, from_e164, channel, type, text_redacted, received_at)
    values (%L, 'msg t038 0003', '+12045550181', 'imessage', 'text', 'hi', now())$q$,
    :'in_3')),
  '23514', 'a provider message id with a space is still refused');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', $q$insert into messaging.contact_channels
    (phone_e164, last_inbound_channel, last_inbound_at)
    values ('+12045550182', 'imessage', now())$q$),
  'ok:1', 'a number whose last message came from the line is recorded');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', $q$insert into messaging.contact_channels
    (phone_e164, last_inbound_channel, last_inbound_at)
    values ('+12045550183', 'telegram', now())$q$),
  '23514', 'a last channel nobody named is refused');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', format($q$insert into messaging.outbound_messages
    (id, idempotency_key, to_e164, priority, channel_requested, channel_delivered, text_redacted,
     status, provider_message_id, created_at)
    values (%L, 't038:out:0001', '+12045550184', 'normal', 'imessage', 'imessage', 'Hello',
     'delivered', 'msg_t038outbound0001', now())$q$, :'out_1')),
  'ok:1', 'a send asked for and delivered on the line, with a Blooio message id, is stored');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', format($q$insert into messaging.outbound_messages
    (id, idempotency_key, to_e164, priority, channel_requested, text_redacted, status, created_at)
    values (%L, 't038:out:0002', '+12045550184', 'normal', 'telegram', 'Hello', 'sending',
     now())$q$, :'out_2')),
  '23514', 'a send asking for a channel nobody named is refused');

select is(
  pg_temp.as_actor('svc_messaging_app', :'system', format($q$insert into messaging.outbound_messages
    (id, idempotency_key, to_e164, priority, channel_delivered, text_redacted, status, created_at)
    values (%L, 't038:out:0003', '+12045550184', 'normal', 'telegram', 'Hello', 'delivered',
     now())$q$, :'out_3')),
  '23514', 'a delivery on a channel nobody named is refused');

-- The checks as written: exactly the contract's lists (packages/contracts Channel and
-- DeliveredChannel), nothing wider.
select is(
  (select array_agg(pg_get_constraintdef(c.oid) order by c.conname)
     from pg_constraint c
    where (c.conrelid, c.conname) in (
            ('messaging.inbound_messages'::regclass, 'inbound_messages_channel_check'),
            ('messaging.contact_channels'::regclass, 'contact_channels_last_inbound_channel_check'),
            ('messaging.outbound_messages'::regclass, 'outbound_messages_channel_requested_check'))),
  array[
    'CHECK ((last_inbound_channel = ANY (ARRAY[''sms''::text, ''rcs''::text, ''whatsapp''::text, ''imessage''::text])))',
    'CHECK ((channel = ANY (ARRAY[''sms''::text, ''rcs''::text, ''whatsapp''::text, ''imessage''::text])))',
    'CHECK ((channel_requested = ANY (ARRAY[''sms''::text, ''rcs''::text, ''whatsapp''::text, ''imessage''::text])))'
  ],
  'the three channel checks name exactly sms, rcs, whatsapp and imessage');

select is(
  (select pg_get_constraintdef(c.oid) from pg_constraint c
    where c.conrelid = 'messaging.outbound_messages'::regclass
      and c.conname = 'outbound_messages_channel_delivered_check'),
  'CHECK ((channel_delivered = ANY (ARRAY[''rcs''::text, ''sms''::text, ''mms''::text, ''whatsapp''::text, ''imessage''::text])))',
  'the delivered check names exactly rcs, sms, mms, whatsapp and imessage');

select is(
  (select array_agg(pg_get_constraintdef(c.oid) order by c.conname)
     from pg_constraint c
    where (c.conrelid, c.conname) in (
            ('messaging.inbound_messages'::regclass, 'inbound_messages_provider_message_id_check'),
            ('messaging.outbound_messages'::regclass, 'outbound_messages_provider_message_id_check'))),
  array[
    'CHECK ((provider_message_id ~ ''^[A-Za-z0-9_-]{1,128}$''::text))',
    'CHECK ((provider_message_id ~ ''^[A-Za-z0-9_-]{1,128}$''::text))'
  ],
  'both provider message id checks take letters, digits, underscore and hyphen, 1 to 128, nothing more');

select * from finish();
