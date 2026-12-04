-- messaging-gateway, step 8 slice 6: erasure and retention (services/messaging-gateway/CLAUDE.md;
-- docs/ALGORITHMS.md §22; D-119). The deletes the erasure consumer (`user.closed`) and the daily
-- retention job need, and nothing else:
--   inbound_messages   erasure: a number's messages, whole rows; retention: received over 12 months ago
--   outbound_messages  erasure: a number's messages; retention: created over 12 months ago, final only
--   contact_channels   erasure: a number's row; retention: no inbound message for 12 months
--   relay_usage        erasure: a number's rows (by its keyed hash); retention: days over 30 days old
-- Never opt_outs beyond 0021's opt-in (STOP must keep working after erasure), relay_spend or
-- relay_flags. Which rows are deleted is the service's code (src/db.ts); the database limits who.
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, system only (the queue consumer and
-- the cron act for no known person).
set local role svc_messaging_owner;

grant delete on messaging.inbound_messages, messaging.outbound_messages,
  messaging.contact_channels, messaging.relay_usage to svc_messaging_app;

create policy inbound_messages_delete on messaging.inbound_messages for delete
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy outbound_messages_delete on messaging.outbound_messages for delete
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy contact_channels_delete on messaging.contact_channels for delete
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy relay_usage_delete on messaging.relay_usage for delete
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');

reset role;
