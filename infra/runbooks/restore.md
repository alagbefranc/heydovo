# Runbook: restoring from backup, and the staging rehearsal

docs/BUILD_PLAN.md step 3 asks for one rehearsed restore in staging before launch, and docs/LAUNCH.md for recovery targets. Write down each rehearsal: date, what was restored, how long it took (recovery time) and how much was lost (recovery point).

## What is backed up

| Data | Backup | Notes |
|---|---|---|
| Supabase Postgres | Supabase's daily backups; point-in-time recovery when the add-on is enabled (D-059) | Enabling point-in-time recovery is a plan change on the Supabase project (the owner) |
| R2 `docs`, `evidence` | Copy (in batches every 10 minutes, a full pass at most daily) into `…-docs-backup` (12 months) and `…-evidence-backup` (24 months) by `infra/workers/r2-backup`; erasure and retention deletes remove copies through its entrypoints (D-059 option a, D-061) | Live once the Worker is deployed (infra/CLAUDE.md, "Monitoring and backups") |
| R2 `media`, `product-images` | None: chat media is kept 12 months and can be re-sent; product photos are re-uploaded by the vendor | |
| Terraform state (`heydovo-tfstate`) | None; a lost state is rebuilt with `terraform import` | Never re-create `cloudflare_workers_kv.settings_v1` without importing it first (infra/CLAUDE.md) |

## Restoring the database (and the rehearsal)

1. Supabase → the project → Database → Backups. For a rehearsal, restore into a **new** project rather than over staging, so nothing in use is replaced. With point-in-time recovery, pick a time; otherwise the latest daily backup.
2. Note the time you started. As soon as the new project exists, turn on its network restrictions (Database settings → Network restrictions) and allow only your own address: a restored copy holds real data and must not be open to the internet (D-059), even for an hour.
3. When the restored project is up, run the database tests against it: set `PGHOST` to its session pooler, `PGUSER=postgres.<new project ref>`, `PGSSLMODE=verify-full`, `PGSSLROOTCERT=infra/db/supabase-root-2021-ca.crt`, and the password in `PGPASSWORD`, then run `sh scripts/db-test.sh --existing`. They must pass: the roles, grants, policies and extensions came back.
4. Check `select name, applied_at from migrations.applied order by name` matches `infra/db/migrations`.
5. Note the time it finished and the newest data in the restored copy. That is the rehearsal's recovery time and recovery point.
6. Delete the rehearsal project.

For a real restore over a broken staging (or production) database, the runtime role passwords in the restored copy are those of the backup: run the role-password job afterwards so every Hyperdrive config matches. If the restore makes a new project instead, its project ref is new: change `SUPABASE_PROJECT_REF` in `.github/workflows/db-staging.yml` and `db-roles.yml` (and `PGHOST` uses the new pooler host by itself), run "Database (staging)" to set its network restrictions and test it, then the role-password job.

## Restoring R2 files

Copies live in `heydovo-<env>-docs-backup` and `heydovo-<env>-evidence-backup` as `copies/<SHA-256 of the original key, hex>/<etag>`, one per version, newest by upload date; each also carries the original key in its `backup-of` metadata. To find a key's copies, compute its hash (for example `printf '%s' '<key>' | sha256sum`) and list that prefix. Copy the version you want back to the original bucket under the original key (Cloudflare dashboard, or an S3 client with an R2 key scoped to those buckets). Never restore a key that has an `erased/<hash>` tombstone, or that the erasure log lists: it was erased on purpose.
