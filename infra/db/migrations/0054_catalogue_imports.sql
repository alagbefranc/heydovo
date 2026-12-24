-- catalogue-quotes-service (D-221; services/catalogue-quotes-service/CLAUDE.md, "Menu import"):
--   imports         a store's file being read into its list: what it is for, and how it stands. Kept
--                   30 days, then deleted by the service's minute job with everything under it.
--   import_items    its items as drafts, checked by code. `published_id` is the listing one became,
--                   written in the same transaction as the listing: an item goes live once and only
--                   once. A new listing takes the draft's own id, so its primary key forbids a second.
--   mistaken_words  "this word is a mistake here" (item 18): who said it, when, of which word and of
--                   which text. Added to, never changed or removed. It names the listing, or the draft
--                   that becomes it, and outlives the draft. How long it is kept is not decided.
-- `reading`, `failed`, `source` photo and `page_number` wait for the photos of a menu.
--
-- RLS (docs/RLS_POLICIES.md): forced, one policy per command, for svc_catalogue_app alone: the owner
-- and managers of the approved store it belongs to. Which location is theirs is checked by the
-- service (the context names no location). The system sees and deletes an import past its 30 days,
-- and nothing else: it reads no draft (the items go with their import, by the foreign key).
set local role svc_catalogue_owner;

create table catalogue.imports (
  id uuid primary key,
  vendor_id uuid not null,
  location_id uuid not null,
  source text not null check (source in ('csv', 'xlsx', 'photo')),
  status text not null
    check (status in ('open', 'reading', 'ready', 'failed', 'published', 'discarded')),
  -- The file's SHA-256: the same file started again is the same import.
  file_hash text check (file_hash ~ '^[0-9a-f]{64}$'),
  default_kind text not null check (default_kind in ('product', 'service')),
  default_category text check (default_category ~ '^[a-z][a-z0-9_]{1,39}$'),
  default_tax_category text check (default_tax_category ~ '^[a-z][a-z0-9_]{1,39}$'),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  constraint imports_expire check (expires_at > created_at)
);
create index imports_vendor on catalogue.imports (vendor_id, created_at, id);
create index imports_expiry on catalogue.imports (expires_at, id);
alter table catalogue.imports enable row level security;
alter table catalogue.imports force row level security;
-- Only how it stands changes; what it is for never does.
revoke update on catalogue.imports from svc_catalogue_app;
grant update (status) on catalogue.imports to svc_catalogue_app;

create table catalogue.import_items (
  id uuid primary key,
  import_id uuid not null references catalogue.imports (id) on delete cascade,
  vendor_id uuid not null,
  position smallint not null check (position between 1 and 500),
  page_number smallint check (page_number between 1 and 10),
  section text check (char_length(section) between 1 and 300),
  kind text not null check (kind in ('product', 'service')),
  -- What the file or the store says of it (untrusted text), as far as it says anything. The longest
  -- the contract allows is under 10 KB (4 texts of 300 characters, one of 2,000).
  fields jsonb not null
    check (jsonb_typeof(fields) = 'object' and octet_length(fields::text) <= 16384),
  printed_price text check (char_length(printed_price) between 1 and 60),
  state text not null check (state in ('needs_fix', 'ready', 'published', 'dropped')),
  flags text[] not null check (flags <@ array['no_price', 'two_prices', 'market_price',
    'unusual_price', 'duplicate', 'too_long', 'restricted_word']),
  -- As many as one answer names, each no longer than one can be.
  restricted_words text[] not null check (cardinality(restricted_words) <= 10
    and char_length(array_to_string(restricted_words, '')) <= 600),
  confirmed text[] not null check (confirmed <@ array['unusual_price', 'duplicate']),
  is_new boolean not null,
  matched_product_id uuid,
  published_id uuid,
  constraint import_items_position unique (import_id, position),
  constraint import_items_published check ((state = 'published') = (published_id is not null)),
  constraint import_items_flagged check (state in ('needs_fix', 'dropped') or flags = '{}')
);
alter table catalogue.import_items enable row level security;
alter table catalogue.import_items force row level security;
-- Its place, its section and what was printed never change.
revoke update on catalogue.import_items from svc_catalogue_app;
grant update (kind, fields, state, flags, restricted_words, confirmed, is_new, matched_product_id,
  published_id) on catalogue.import_items to svc_catalogue_app;

create table catalogue.mistaken_words (
  id uuid primary key,
  vendor_id uuid not null,
  listing_id uuid not null,
  word text not null check (char_length(word) between 1 and 60),
  -- Its name at that time (a draft can have none), and the text it was said of, as a hash: another
  -- text is held again.
  item_name text not null check (char_length(item_name) <= 300),
  text_key text not null check (text_key ~ '^[0-9a-f]{64}$'),
  staff_id uuid not null,
  said_at timestamptz not null
);
create index mistaken_words_listing on catalogue.mistaken_words (listing_id);
alter table catalogue.mistaken_words enable row level security;
alter table catalogue.mistaken_words force row level security;
revoke update, delete on catalogue.mistaken_words from svc_catalogue_app;

create policy imports_select on catalogue.imports for select to svc_catalogue_app using (
  ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'))
  or ((select ctx.actor_kind()) = 'system' and expires_at <= now()));
create policy imports_insert on catalogue.imports for insert to svc_catalogue_app with check (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager'));
create policy imports_update on catalogue.imports for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'))
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'));
create policy imports_delete on catalogue.imports for delete to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'system' and expires_at <= now());

create policy import_items_select on catalogue.import_items for select to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager'));
-- Under an import of the same store (the foreign key alone would take any store's).
create policy import_items_insert on catalogue.import_items for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager')
    and exists (select 1 from catalogue.imports i where i.id = import_items.import_id));
-- An item that went live never changes again: nothing can clear or replace what it became.
create policy import_items_update on catalogue.import_items for update to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager') and published_id is null)
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'));
create policy import_items_delete on catalogue.import_items for delete to svc_catalogue_app using (
  (select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
  and (select ctx.vendor_status()) = 'approved'
  and (select ctx.vendor_role()) in ('owner', 'manager'));

create policy mistaken_words_select on catalogue.mistaken_words for select to svc_catalogue_app
  using ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'));
create policy mistaken_words_insert on catalogue.mistaken_words for insert to svc_catalogue_app
  with check ((select ctx.actor_kind()) = 'vendor' and vendor_id = (select ctx.vendor_id())
    and (select ctx.vendor_status()) = 'approved'
    and (select ctx.vendor_role()) in ('owner', 'manager'));

reset role;
