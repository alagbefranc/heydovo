-- agent-orchestrator, step 16 phase 2: the `agent` schema (services/agent-orchestrator/CLAUDE.md,
-- "Owns"; docs/ALGORITHMS.md §22).
--   conversations    one row per ConversationDO: its id as a 64-hex string (never the phone number
--                    that names it), the UUID events carry (`handoff.requested`'s conversationId),
--                    the user once known, and the last activity (retention).
--   agent_logs       one row per turn: what decided it, the prompt version, the model, counts, the
--                    tool names with their outcome codes, the reply filter's block kinds, tokens and
--                    latency. No message text, phone number, link, code or id from a tool result.
--   routes           an order or booking → its conversation, so status updates (order.*, booking.*,
--                    delivery.*, refund.*) reach the right number; recorded when our code texts the
--                    secure link for it or the customer asks about it.
--   prompt_versions  each system prompt version used, with the SHA-256 of its text.
--   eval_runs        the evaluation suite's runs (docs/TESTING.md): counts only.
-- Erasure (`user.closed`) deletes a user's conversations, with their logs and routes; the daily job
-- deletes logs, routes and conversations over 12 months old (§22). Which rows: the service's code
-- (src/db.ts); the database limits who.
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, system only (the queue consumer,
-- the Durable Object and the cron act for no signed-in person).
set local role svc_agent_owner;

create table agent.conversations (
  id uuid primary key,
  do_key text not null unique check (do_key ~ '^[0-9a-f]{64}$'),
  user_id uuid,
  created_at timestamptz not null default now(),
  last_at timestamptz not null
);
create index conversations_user on agent.conversations (user_id) where user_id is not null;
create index conversations_age on agent.conversations (last_at);
alter table agent.conversations enable row level security;
alter table agent.conversations force row level security;

create table agent.prompt_versions (
  version text primary key check (version ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}\.[0-9]{1,3}$'),
  sha256 text not null check (sha256 ~ '^[0-9a-f]{64}$'),
  created_at timestamptz not null default now()
);
alter table agent.prompt_versions enable row level security;
alter table agent.prompt_versions force row level security;

create table agent.agent_logs (
  id uuid primary key,
  conversation_id uuid not null references agent.conversations (id) on delete cascade,
  at timestamptz not null,
  path text not null check (path ~ '^[a-z_]{1,40}$'),
  prompt_version text references agent.prompt_versions (version),
  model text check (model ~ '^[A-Za-z0-9._/-]{1,80}$'),
  model_calls smallint not null check (model_calls between 0 and 10),
  -- [{"name": "track", "outcome": "ok"}]: names and outcome codes only.
  tool_calls jsonb not null default '[]' check (jsonb_typeof(tool_calls) = 'array'
    and jsonb_array_length(tool_calls) <= 20),
  filter_blocks text[] not null default '{}' check (cardinality(filter_blocks) <= 10),
  prompt_tokens integer check (prompt_tokens between 0 and 10000000),
  completion_tokens integer check (completion_tokens between 0 and 10000000),
  latency_ms integer not null check (latency_ms between 0 and 3600000)
);
create index agent_logs_conversation on agent.agent_logs (conversation_id);
create index agent_logs_age on agent.agent_logs (at);
alter table agent.agent_logs enable row level security;
alter table agent.agent_logs force row level security;

create table agent.routes (
  ref_id uuid primary key,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref text not null check (ref ~ '^[DPB][0-9]{4,6}$'),
  conversation_id uuid not null references agent.conversations (id) on delete cascade,
  created_at timestamptz not null
);
create index routes_conversation on agent.routes (conversation_id);
create index routes_age on agent.routes (created_at);
alter table agent.routes enable row level security;
alter table agent.routes force row level security;

create table agent.eval_runs (
  id uuid primary key,
  prompt_version text not null references agent.prompt_versions (version),
  model text not null check (model ~ '^[A-Za-z0-9._/-]{1,80}$'),
  started_at timestamptz not null,
  finished_at timestamptz,
  cases integer not null check (cases between 0 and 100000),
  passed integer not null check (passed between 0 and cases),
  safety_failures integer not null default 0 check (safety_failures between 0 and cases)
);
alter table agent.eval_runs enable row level security;
alter table agent.eval_runs force row level security;

-- Prompt versions are written once; eval runs and logs are never changed after the fact.
revoke update, delete on agent.prompt_versions from svc_agent_app;
revoke update on agent.agent_logs, agent.routes from svc_agent_app;
revoke delete on agent.eval_runs from svc_agent_app;

create policy conversations_select on agent.conversations for select
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');
create policy conversations_insert on agent.conversations for insert
  to svc_agent_app with check ((select ctx.actor_kind()) = 'system');
create policy conversations_update on agent.conversations for update
  to svc_agent_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');
create policy conversations_delete on agent.conversations for delete
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');

create policy prompt_versions_select on agent.prompt_versions for select
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');
create policy prompt_versions_insert on agent.prompt_versions for insert
  to svc_agent_app with check ((select ctx.actor_kind()) = 'system');

create policy agent_logs_select on agent.agent_logs for select
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');
create policy agent_logs_insert on agent.agent_logs for insert
  to svc_agent_app with check ((select ctx.actor_kind()) = 'system');
create policy agent_logs_delete on agent.agent_logs for delete
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');

create policy routes_select on agent.routes for select
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');
create policy routes_insert on agent.routes for insert
  to svc_agent_app with check ((select ctx.actor_kind()) = 'system');
create policy routes_delete on agent.routes for delete
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');

create policy eval_runs_select on agent.eval_runs for select
  to svc_agent_app using ((select ctx.actor_kind()) = 'system');
create policy eval_runs_insert on agent.eval_runs for insert
  to svc_agent_app with check ((select ctx.actor_kind()) = 'system');
create policy eval_runs_update on agent.eval_runs for update
  to svc_agent_app using ((select ctx.actor_kind()) = 'system')
  with check ((select ctx.actor_kind()) = 'system');

reset role;
