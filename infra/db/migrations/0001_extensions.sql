-- Extensions the services use (infra/CLAUDE.md, D-054): PostGIS for places, pgvector for
-- embeddings, pg_trgm for fuzzy search. Supabase keeps extensions in the `extensions` schema.
create extension if not exists postgis with schema extensions;
create extension if not exists vector with schema extensions;
create extension if not exists pg_trgm with schema extensions;
