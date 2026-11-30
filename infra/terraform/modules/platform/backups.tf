# Backups of people's files (D-059 option a, D-061) and the monitor's small state store.
#
# Two backup buckets, written only by the r2-backup Worker (infra/workers/r2-backup): a nightly
# copy of `docs` (vendor documents) and of `evidence` (dispute evidence). Each copy expires at its
# retention period: 12 months for documents (D-059; the job copies again any original whose copy
# expired while the original is still kept) and 24 months for evidence (D-060). Account erasure
# deletes copies through that Worker's entrypoints, so the services owning the originals never bind
# a backup bucket; an accidental deletion of an original leaves its copy.

locals {
  backup_retention_days = {
    docs     = 365
    evidence = 730
  }
}

resource "cloudflare_r2_bucket" "backup" {
  for_each = local.backup_retention_days

  account_id = var.cloudflare_account_id
  name       = "heydovo-${var.environment}-${each.key}-backup"
  location   = "enam"

  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_r2_bucket_lifecycle" "backup" {
  for_each = cloudflare_r2_bucket.backup

  account_id  = var.cloudflare_account_id
  bucket_name = each.value.name
  # In the order Cloudflare returns them (by id), or every plan shows a change.
  rules = [
    {
      id         = "abort-unfinished-uploads"
      enabled    = true
      conditions = { prefix = "" }
      abort_multipart_uploads_transition = {
        condition = { type = "Age", max_age = 86400 }
      }
    },
    {
      id         = "expire-at-retention"
      enabled    = true
      conditions = { prefix = "" }
      delete_objects_transition = {
        condition = { type = "Age", max_age = local.backup_retention_days[each.key] * 86400 }
      }
    },
    {
      # Erasure tombstones only need to outlive a copy run in progress.
      id         = "expire-erasure-tombstones"
      enabled    = true
      conditions = { prefix = "erased/" }
      delete_objects_transition = {
        condition = { type = "Age", max_age = 7 * 86400 }
      }
    },
  ]
}

resource "cloudflare_r2_managed_domain" "backup" {
  for_each = cloudflare_r2_bucket.backup

  account_id  = var.cloudflare_account_id
  bucket_name = each.value.name
  enabled     = false
}

# OPS_KV: the monitor's own state (which check is failing since when, the last weekly all-clear),
# so it emails when a state changes rather than every five minutes. Holds no personal data.
resource "cloudflare_workers_kv_namespace" "ops" {
  account_id = var.cloudflare_account_id
  title      = "heydovo-${var.environment}-ops"

  lifecycle {
    prevent_destroy = true
  }
}
