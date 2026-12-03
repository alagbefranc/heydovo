-- messaging-gateway, step 8 slice 1: receiving (services/messaging-gateway/CLAUDE.md; docs/ALGORITHMS.md
-- §15, §22; D-077, D-111). The schema `messaging`, its runtime role and its outbox exist since 0002
-- and 0004.
--   inbound_messages  every inbound text, masked (§15): never the raw body, a provider URL or a
--                     vendor's live `va:` button token. `provider_message_id` is Telnyx's message
--                     id, the same on every redelivery: its uniqueness is the dedupe.
--   opt_outs          a number that opted out, kept only as a keyed hash (HMAC-SHA256, the Worker
--                     secret OPT_OUT_HASH_KEY), so STOP keeps working after erasure (§22). Opting
--                     back in deletes the row.
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, system only (the webhook acts for no
-- known person). No update on either table; no delete on inbound_messages until the retention job.
set local role svc_messaging_owner;

create table messaging.inbound_messages (
  id uuid primary key,
  provider_message_id text not null unique check (provider_message_id ~ '^[A-Za-z0-9-]{1,128}$'),
  from_e164 text not null check (from_e164 ~ '^\+[1-9][0-9]{6,14}$'),
  channel text not null check (channel in ('sms', 'rcs', 'whatsapp')),
  type text not null check (type in ('text', 'button', 'list', 'media')),
  button_id text check (char_length(button_id) between 1 and 200
    and (button_id !~* '^\s*va:' or button_id = 'va:[REDACTED]')),
  text_redacted text not null check (char_length(text_redacted) <= 4096),
  redaction_kinds text[] not null default '{}'
    check (redaction_kinds <@ array['pin', 'otp', 'card', 'other_secret', 'unchecked_number']),
  source_tag text check (source_tag ~ '^[a-z0-9_-]{1,40}$'),
  received_at timestamptz not null,
  constraint inbound_reply check ((type in ('button', 'list')) = (button_id is not null))
);
create index inbound_messages_received on messaging.inbound_messages (received_at);
alter table messaging.inbound_messages enable row level security;
alter table messaging.inbound_messages force row level security;

create table messaging.opt_outs (
  phone_hash text primary key check (phone_hash ~ '^[0-9a-f]{64}$'),
  keyword text not null check (char_length(keyword) between 1 and 20),
  at timestamptz not null
);
alter table messaging.opt_outs enable row level security;
alter table messaging.opt_outs force row level security;

revoke update, delete on messaging.inbound_messages from svc_messaging_app;
revoke update on messaging.opt_outs from svc_messaging_app;

create policy inbound_messages_select on messaging.inbound_messages for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy inbound_messages_insert on messaging.inbound_messages for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');

create policy opt_outs_select on messaging.opt_outs for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy opt_outs_insert on messaging.opt_outs for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');
create policy opt_outs_delete on messaging.opt_outs for delete
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');

reset role;
