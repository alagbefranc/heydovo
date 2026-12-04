-- reviews-disputes-service, step 15 (docs/BUILD_PLAN.md; services/reviews-disputes-service/CLAUDE.md;
-- docs/ALGORITHMS.md §12, §20, §21, §22; D-059, D-060, D-061). The schema `reviews` and its
-- runtime role exist since 0002.
--   refs              what this service knows of each order or booking from order-booking's
--                     events: whose it is, which vendor, its short ref, when it was fulfilled and
--                     completed (eligibility for a review or a dispute).
--   reviews           one per completed order or booking; one vendor reply; moderation holds a
--                     review (or a reply) that looks abusive or holds personal data.
--   disputes          one per order or booking, with its windows, SLA, outcome and evidence keys.
--   dispute_messages  the thread (customer, vendor, staff); erased with the customer (§22).
--   chargebacks       the chargeback cases from the wallet's events: a legal hold (D-059).
--   evidence_retained an erased customer's message photos kept until the chargeback window ends.
--   erasures          a closed customer's erasure (user.closed), done when nothing holds it.
--   idempotency       the answer to each keyed write (golden rule 9).
-- RLS (docs/RLS_POLICIES.md, "reviews tables"): forced everywhere, one policy per command, each
-- for svc_reviews_app alone. Created as svc_reviews_owner, so svc_reviews_app gets only the
-- default privileges (0002), narrowed below.
set local role svc_reviews_owner;

create table reviews.refs (
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  -- The short ref people see (OrderRef: D, P or B and 4 to 6 digits).
  ref text not null check (ref ~ '^[DPB][0-9]{4,6}$'),
  -- Null once the customer's link is erased (§22).
  user_id uuid,
  vendor_id uuid not null,
  -- Delivered, collected or completed, the first seen: the dispute window starts here.
  fulfilled_at timestamptz,
  -- COMPLETED: a review may be left from here.
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  primary key (ref_type, ref_id)
);
create index refs_user on reviews.refs (user_id);
create index refs_vendor on reviews.refs (vendor_id);
alter table reviews.refs enable row level security;
alter table reviews.refs force row level security;

create table reviews.reviews (
  id uuid primary key,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  -- The short ref, copied from the ref: the vendor's list never reads `refs` (whose customer).
  ref text not null check (ref ~ '^[DPB][0-9]{4,6}$'),
  -- Null once erased (§22): the review then shows as from a former customer.
  user_id uuid,
  vendor_id uuid not null,
  rating smallint not null check (rating between 1 and 5),
  text text check (char_length(text) between 1 and 1000),
  lang text check (lang in ('en', 'fr')),
  status text not null check (status in ('published', 'hidden')),
  -- Why it is hidden: moderation's hold, or a staff member's choice.
  hidden_by text check (hidden_by in ('moderation', 'staff')),
  hidden_reason text check (char_length(hidden_reason) between 1 and 300),
  vendor_reply text check (char_length(vendor_reply) between 1 and 1000),
  vendor_reply_held boolean not null default false,
  vendor_replied_at timestamptz,
  replied_by uuid,
  created_at timestamptz not null default now(),
  constraint reviews_one_per_ref unique (ref_type, ref_id),
  constraint reviews_ref foreign key (ref_type, ref_id) references reviews.refs (ref_type, ref_id),
  constraint reviews_hidden check ((status = 'hidden') = (hidden_by is not null)),
  constraint reviews_reply check ((vendor_reply is null) = (vendor_replied_at is null)
    and (vendor_reply is not null or not vendor_reply_held))
);
create index reviews_vendor on reviews.reviews (vendor_id, created_at desc, id desc);
create index reviews_user on reviews.reviews (user_id);
alter table reviews.reviews enable row level security;
alter table reviews.reviews force row level security;

create table reviews.disputes (
  id uuid primary key,
  ref_type text not null check (ref_type in ('order', 'booking')),
  ref_id uuid not null,
  user_id uuid,
  vendor_id uuid not null,
  reason text not null check (reason in ('missing', 'wrong', 'damaged', 'spoiled',
    'not_delivered', 'quality', 'no_show', 'other')),
  -- Masked (docs/ALGORITHMS.md §23); null once erased (§22).
  description text check (char_length(description) between 1 and 2000),
  -- R2 keys in the private `evidence` bucket, never a URL.
  evidence_keys text[] not null default '{}' check (cardinality(evidence_keys) <= 30),
  status text not null check (status in ('open', 'awaiting_vendor', 'awaiting_customer',
    'resolved', 'rejected')),
  outcome text check (outcome in ('full_refund', 'partial_refund', 'replacement', 'none')),
  refund_cents integer check (refund_cents between 0 and 100000000),
  liable text check (liable in ('vendor', 'courier', 'platform')),
  -- The staff member's Supabase auth id; their note, and how many approvals the refund carried
  -- (the approval ids themselves travel only in dispute.resolved's outbox row).
  resolved_by text check (char_length(resolved_by) between 1 and 64),
  resolution_note text check (char_length(resolution_note) between 1 and 1000),
  approval_count smallint check (approval_count between 0 and 2),
  vendor_due_at timestamptz not null,
  sla_due_at timestamptz not null,
  vendor_lapsed_at timestamptz,
  sla_flagged_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz,
  -- Evidence deleted at the end of its 24 months (D-060) or by erasure (§22).
  evidence_erased_at timestamptz,
  constraint disputes_one_per_ref unique (ref_type, ref_id),
  constraint disputes_ref foreign key (ref_type, ref_id) references reviews.refs (ref_type, ref_id),
  constraint disputes_closed check ((status in ('resolved', 'rejected'))
    = (resolved_at is not null and outcome is not null and refund_cents is not null
       and liable is not null and resolved_by is not null)),
  -- Only a refund outcome refunds; a refund carries its approvals (§20); `none` is a rejection.
  constraint disputes_outcome check (outcome is null
    or ((outcome in ('full_refund', 'partial_refund')) = (refund_cents > 0)
        and (refund_cents = 0 or approval_count between 1 and 2)
        and ((outcome = 'none') = (status = 'rejected')))),
  constraint disputes_windows check (vendor_due_at > created_at and sla_due_at > created_at)
);
create index disputes_vendor on reviews.disputes (vendor_id, created_at desc);
create index disputes_user on reviews.disputes (user_id);
create index disputes_vendor_due on reviews.disputes (vendor_due_at)
  where status = 'awaiting_vendor' and vendor_lapsed_at is null;
create index disputes_sla_due on reviews.disputes (sla_due_at)
  where status in ('open', 'awaiting_vendor', 'awaiting_customer') and sla_flagged_at is null;
create index disputes_evidence_due on reviews.disputes (resolved_at)
  where evidence_erased_at is null and resolved_at is not null;
alter table reviews.disputes enable row level security;
alter table reviews.disputes force row level security;

create table reviews.dispute_messages (
  id uuid primary key,
  dispute_id uuid not null references reviews.disputes (id),
  author_type text not null check (author_type in ('customer', 'vendor', 'staff')),
  -- The customer's user id, the vendor staff member's id or the staff member's auth id.
  author_id text not null check (char_length(author_id) between 1 and 64),
  -- Masked (§23).
  text text not null check (char_length(text) between 1 and 2000),
  evidence_keys text[] not null default '{}' check (cardinality(evidence_keys) <= 10),
  at timestamptz not null default now()
);
create index dispute_messages_dispute on reviews.dispute_messages (dispute_id, at, id);
alter table reviews.dispute_messages enable row level security;
alter table reviews.dispute_messages force row level security;

create table reviews.chargebacks (
  case_id uuid primary key,
  user_id uuid,
  ref_type text not null check (ref_type in ('order', 'booking', 'topup')),
  ref_id uuid not null,
  amount_cents integer not null check (amount_cents > 0),
  evidence_due_at timestamptz not null,
  opened_at timestamptz not null default now(),
  closed_at timestamptz,
  outcome text check (outcome in ('won', 'lost')),
  constraint chargebacks_closed check ((closed_at is null) = (outcome is null))
);
create index chargebacks_user on reviews.chargebacks (user_id) where closed_at is null;
create index chargebacks_ref on reviews.chargebacks (ref_type, ref_id) where closed_at is null;
alter table reviews.chargebacks enable row level security;
alter table reviews.chargebacks force row level security;

-- An erased customer's dispute messages go at once (§22), but their photos stay until the dispute
-- and chargeback windows have passed (§22's R2 row): their keys wait here, and go with their
-- dispute's own evidence once the window ends.
create table reviews.evidence_retained (
  key text primary key check (char_length(key) between 1 and 300),
  dispute_id uuid not null references reviews.disputes (id)
);
create index evidence_retained_dispute on reviews.evidence_retained (dispute_id);
alter table reviews.evidence_retained enable row level security;
alter table reviews.evidence_retained force row level security;

create table reviews.erasures (
  user_id uuid primary key,
  requested_at timestamptz not null default now(),
  completed_at timestamptz
);
create index erasures_pending on reviews.erasures (requested_at) where completed_at is null;
alter table reviews.erasures enable row level security;
alter table reviews.erasures force row level security;

create table reviews.idempotency (
  method text not null check (method ~ '^[a-zA-Z]{1,60}$'),
  idempotency_key text not null check (char_length(idempotency_key) between 1 and 200),
  -- Whose answer it is: a customer's (user_id), a vendor's (vendor_id), or neither (staff, system).
  user_id uuid,
  vendor_id uuid,
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  response jsonb not null,
  created_at timestamptz not null default now(),
  primary key (method, idempotency_key),
  constraint idempotency_one_owner check (user_id is null or vendor_id is null)
);
create index idempotency_user on reviews.idempotency (user_id);
create index idempotency_vendor on reviews.idempotency (vendor_id);
create index idempotency_created on reviews.idempotency (created_at);
alter table reviews.idempotency enable row level security;
alter table reviews.idempotency force row level security;

-- Rights beyond 0002's defaults: dispute_messages is append-only for the people in the thread
-- (erasure deletes, as system); nothing here is deleted that has no reason to be.
revoke update on reviews.dispute_messages, reviews.idempotency, reviews.evidence_retained
  from svc_reviews_app;
-- The one change to a message: its evidence keys cleared once the files are deleted (D-060, §22).
grant update (evidence_keys) on reviews.dispute_messages to svc_reviews_app;
revoke delete on reviews.refs, reviews.reviews, reviews.disputes, reviews.chargebacks,
  reviews.erasures from svc_reviews_app;

-- refs: the customer reads their own (eligibility), system writes from events.
create policy refs_select on reviews.refs for select to svc_reviews_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
create policy refs_insert on reviews.refs for insert to svc_reviews_app
  with check ((select ctx.actor_kind()) = 'system');
create policy refs_update on reviews.refs for update to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

-- reviews (table summary): published to any actor; own user; own vendor (approved, paused or
-- closed: reading); system; support, ops and owner staff.
create policy reviews_select on reviews.reviews for select to svc_reviews_app using (
  (status = 'published' and (select ctx.actor_kind()) in ('user', 'vendor', 'staff', 'system'))
  or ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed'))
  or (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'ops', 'owner')));
create policy reviews_insert on reviews.reviews for insert to svc_reviews_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
-- The vendor's one reply (owner or manager of an approved vendor), support's hide, system.
create policy reviews_update on reviews.reviews for update to svc_reviews_app
  using (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
          and (select ctx.vendor_status()) = 'approved'
          and (select ctx.vendor_role()) in ('owner', 'manager'))
    or ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'owner'))
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
          and (select ctx.vendor_status()) = 'approved'
          and (select ctx.vendor_role()) in ('owner', 'manager'))
    or ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'owner'))
    or (select ctx.actor_kind()) = 'system');

-- disputes: own user, own vendor (approved, paused or closed: reading), support/ops/owner, system.
create policy disputes_select on reviews.disputes for select to svc_reviews_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
      and (select ctx.vendor_status()) in ('approved', 'paused', 'closed'))
  or (select ctx.actor_kind()) = 'system'
  or ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner')));
create policy disputes_insert on reviews.disputes for insert to svc_reviews_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or (select ctx.actor_kind()) = 'system');
-- A message moves the status (the customer's or the vendor's own dispute); staff resolve.
create policy disputes_update on reviews.disputes for update to svc_reviews_app
  using (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
        and (select ctx.vendor_status()) = 'approved')
    or ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner'))
    or (select ctx.actor_kind()) = 'system')
  with check (((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
    or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
        and (select ctx.vendor_status()) = 'approved')
    or ((select ctx.actor_kind()) = 'staff' and (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner'))
    or (select ctx.actor_kind()) = 'system');

-- dispute_messages: as their dispute.
create policy dispute_messages_select on reviews.dispute_messages for select to svc_reviews_app
  using (exists (select 1 from reviews.disputes d where d.id = dispute_messages.dispute_id));
create policy dispute_messages_insert on reviews.dispute_messages for insert to svc_reviews_app
  with check (
    ((select ctx.actor_kind()) = 'user' and author_type = 'customer'
      and author_id = (select ctx.user_id())::text
      and exists (select 1 from reviews.disputes d where d.id = dispute_messages.dispute_id))
    or ((select ctx.actor_kind()) = 'vendor' and author_type = 'vendor'
      and (select ctx.vendor_status()) = 'approved'
      and exists (select 1 from reviews.disputes d where d.id = dispute_messages.dispute_id))
    or ((select ctx.actor_kind()) = 'staff' and author_type = 'staff'
      and (select ctx.staff_role()) in ('support', 'ops', 'finance', 'owner'))
    or (select ctx.actor_kind()) = 'system');
create policy dispute_messages_update on reviews.dispute_messages for update to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');
create policy dispute_messages_delete on reviews.dispute_messages for delete to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system');

-- chargebacks: system only (the wallet's events; a legal hold).
create policy chargebacks_select on reviews.chargebacks for select to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system');
create policy chargebacks_insert on reviews.chargebacks for insert to svc_reviews_app
  with check ((select ctx.actor_kind()) = 'system');
create policy chargebacks_update on reviews.chargebacks for update to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

-- evidence_retained: system only (erasure keeps, the daily job reads and drops).
create policy evidence_retained_select on reviews.evidence_retained for select to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system');
create policy evidence_retained_insert on reviews.evidence_retained for insert to svc_reviews_app
  with check ((select ctx.actor_kind()) = 'system');
create policy evidence_retained_delete on reviews.evidence_retained for delete to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system');

-- erasures: system only.
create policy erasures_select on reviews.erasures for select to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system');
create policy erasures_insert on reviews.erasures for insert to svc_reviews_app
  with check ((select ctx.actor_kind()) = 'system');
create policy erasures_update on reviews.erasures for update to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system') with check ((select ctx.actor_kind()) = 'system');

-- idempotency: each answer is its actor's own: a customer's by user id, a vendor's by vendor id,
-- staff's under neither (staff read staff answers only), and system's.
create policy idempotency_select on reviews.idempotency for select to svc_reviews_app using (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()))
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()))
  or ((select ctx.actor_kind()) = 'staff' and user_id is null and vendor_id is null)
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_insert on reviews.idempotency for insert to svc_reviews_app with check (
  ((select ctx.actor_kind()) = 'user' and user_id = (select ctx.user_id()) and vendor_id is null)
  or ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id()) and user_id is null)
  or ((select ctx.actor_kind()) = 'staff' and user_id is null and vendor_id is null)
  or (select ctx.actor_kind()) = 'system');
create policy idempotency_delete on reviews.idempotency for delete to svc_reviews_app
  using ((select ctx.actor_kind()) = 'system');

-- Which columns each actor may change. Every actor runs as svc_reviews_app, so column grants cannot
-- tell them apart and the policies above choose rows only: these triggers hold the columns, for
-- every role, whatever the service's code does (defence in depth).
-- A customer, a vendor or ops staff (a message in the thread) moves only an open dispute's status
-- between the open states; the outcome, the refund, the decider and the rest are staff's or
-- system's.
create function reviews.disputes_party_update() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if ctx.actor_kind() in ('user', 'vendor')
     or (ctx.actor_kind() = 'staff' and ctx.staff_role() = 'ops') then
    if old.status not in ('open', 'awaiting_vendor', 'awaiting_customer')
       or new.status not in ('open', 'awaiting_vendor', 'awaiting_customer')
       or (to_jsonb(new) - 'status' - 'updated_at') <> (to_jsonb(old) - 'status' - 'updated_at') then
      raise exception using errcode = '42501',
        message = 'reviews.disputes: a party to the thread moves only its status';
    end if;
  end if;
  return new;
end
$$;
create trigger disputes_party_update
  before update on reviews.disputes
  for each row execute function reviews.disputes_party_update();

-- A vendor writes only its reply; staff only the hide.
create function reviews.reviews_actor_update() returns trigger
language plpgsql set search_path = pg_catalog as $$
begin
  if ctx.actor_kind() = 'vendor'
     and (to_jsonb(new) - array['vendor_reply', 'vendor_reply_held', 'vendor_replied_at', 'replied_by'])
       <> (to_jsonb(old) - array['vendor_reply', 'vendor_reply_held', 'vendor_replied_at', 'replied_by']) then
    raise exception using errcode = '42501', message = 'reviews.reviews: a vendor writes its reply only';
  end if;
  if ctx.actor_kind() = 'staff'
     and (to_jsonb(new) - array['status', 'hidden_by', 'hidden_reason'])
       <> (to_jsonb(old) - array['status', 'hidden_by', 'hidden_reason']) then
    raise exception using errcode = '42501', message = 'reviews.reviews: staff write the hide only';
  end if;
  return new;
end
$$;
create trigger reviews_actor_update
  before update on reviews.reviews
  for each row execute function reviews.reviews_actor_update();

reset role;
