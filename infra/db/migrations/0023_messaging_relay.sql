-- messaging-gateway, step 8 slice 4: the model relay's budgets and kill switch
-- (services/messaging-gateway/CLAUDE.md "Model relay"; D-078 rules 1, 2 and 8, D-109 item 2, D-116).
--   relay_usage  per number per UTC day: turns and tokens used, and the last idempotency key (a
--                repeat of it is not a new turn). The number is only its HMAC-SHA256 under
--                OPT_OUT_HASH_KEY (docs/ALGORITHMS.md §22), never the number.
--   relay_spend  per UTC day, in micro-USD: the model spend from the token counts Telnyx reported
--                (micro_usd; the kill switch reads only this) and the estimates for tries Telnyx
--                did not report (estimated_usd; they count toward the first ceiling only).
--   relay_flags  the kill switch (`kill_switch`, persisted until flipped back) and each month's
--                50% and 80% warnings (`alert_50:YYYY-MM`), each set once.
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, system only (agent-orchestrator's
-- relay call acts for no known person). No delete until the retention job (slice 6); flipping the
-- kill switch back by hand comes with the next slice.
set local role svc_messaging_owner;

create table messaging.relay_usage (
  phone_hash text not null check (phone_hash ~ '^[0-9a-f]{64}$'),
  day date not null,
  turns integer not null check (turns between 1 and 1000),
  tokens integer not null check (tokens between 0 and 10000000),
  last_key text not null check (last_key ~ '^[A-Za-z0-9._:-]{8,128}$'),
  primary key (phone_hash, day)
);
alter table messaging.relay_usage enable row level security;
alter table messaging.relay_usage force row level security;

create table messaging.relay_spend (
  day date primary key,
  micro_usd bigint not null check (micro_usd >= 0),
  estimated_usd bigint not null default 0 check (estimated_usd >= 0)
);
alter table messaging.relay_spend enable row level security;
alter table messaging.relay_spend force row level security;

create table messaging.relay_flags (
  key text primary key check (key ~ '^(kill_switch|alert_(50|80):[0-9]{4}-[0-9]{2})$'),
  at timestamptz not null,
  reason text not null check (reason ~ '^[a-z_]{1,40}$')
);
alter table messaging.relay_flags enable row level security;
alter table messaging.relay_flags force row level security;

revoke delete on messaging.relay_usage, messaging.relay_spend, messaging.relay_flags
  from svc_messaging_app;
revoke update on messaging.relay_flags from svc_messaging_app;

create policy relay_usage_select on messaging.relay_usage for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy relay_usage_insert on messaging.relay_usage for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');
create policy relay_usage_update on messaging.relay_usage for update
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

create policy relay_spend_select on messaging.relay_spend for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy relay_spend_insert on messaging.relay_spend for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');
create policy relay_spend_update on messaging.relay_spend for update
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

create policy relay_flags_select on messaging.relay_flags for select
  to svc_messaging_app using ((select ctx.actor_kind()) = 'system');
create policy relay_flags_insert on messaging.relay_flags for insert
  to svc_messaging_app with check ((select ctx.actor_kind()) = 'system');

reset role;
