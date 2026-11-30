# KV namespaces and R2 buckets (infra/CLAUDE.md, docs/ENV.md). Names carry the environment, since
# staging and production share one Cloudflare account for now (D-044).

# CONFIG_KV: settings and feature flags, read by every service, written only by admin-service.
resource "cloudflare_workers_kv_namespace" "config" {
  account_id = var.cloudflare_account_id
  title      = "heydovo-${var.environment}-config"

  lifecycle {
    prevent_destroy = true
  }
}

# The platform settings, seeded with the defaults from packages/contracts (D-057: one JSON value
# under SETTINGS_KV_KEY, which a test there checks against the key below; settings-defaults.json is
# kept equal to SETTINGS_DEFAULTS by the same tests). admin-service owns the value from then on:
# Terraform never writes it again (ignore_changes), and a plan that would delete it fails
# (prevent_destroy). prevent_destroy goes with this block, so never delete or rename the block:
# retire the key with a `removed` block whose lifecycle sets `destroy = false`, and add a
# `settings:v2` as a new resource beside it. A plan that shows this resource being created while the
# key already exists (state lost, or admin-service wrote it first) would overwrite the live settings
# with the defaults: import the key instead (infra/CLAUDE.md).
resource "cloudflare_workers_kv" "settings_v1" {
  account_id   = var.cloudflare_account_id
  namespace_id = cloudflare_workers_kv_namespace.config.id
  key_name     = "settings:v1"
  value        = jsonencode(jsondecode(file("${path.module}/settings-defaults.json")))

  lifecycle {
    ignore_changes  = [value, metadata]
    prevent_destroy = true
  }
}

# OAUTH_KV: mcp-connector-service's OAuth provider storage (linked Meta Muse accounts).
resource "cloudflare_workers_kv_namespace" "oauth" {
  account_id = var.cloudflare_account_id
  title      = "heydovo-${var.environment}-oauth"

  lifecycle {
    prevent_destroy = true
  }
}

# Private R2 buckets: the public r2.dev address is held off (below) and there is no custom domain;
# Workers reach them only through their bindings. Location hint: eastern North America, the
# nearest to Canada (R2 has no Canadian location; a hint, which Cloudflare follows on a best-effort
# basis when the bucket is created; the owner accepted this, to be disclosed, D-058).
locals {
  buckets = {
    # messaging-gateway MEDIA_BUCKET: photos and voice notes from chats.
    media = "messaging-gateway"
    # vendor-service DOCS_BUCKET: vendor documents (licences, insurance).
    docs = "vendor-service"
    # reviews-disputes-service EVIDENCE_BUCKET: dispute evidence packs and photos.
    evidence = "reviews-disputes-service"
    # catalogue-quotes-service PRODUCT_IMAGES: product photos, served through Cloudflare Images.
    product-images = "catalogue-quotes-service"
  }
}

resource "cloudflare_r2_bucket" "app" {
  for_each = local.buckets

  account_id = var.cloudflare_account_id
  name       = "heydovo-${var.environment}-${each.key}"
  location   = "enam"

  # The buckets hold people's files: a plan that would delete one fails.
  lifecycle {
    prevent_destroy = true
  }
}

# Uploads left unfinished (a dropped phone connection) are removed after a day.
resource "cloudflare_r2_bucket_lifecycle" "app" {
  for_each = cloudflare_r2_bucket.app

  account_id  = var.cloudflare_account_id
  bucket_name = each.value.name
  rules = [{
    id         = "abort-unfinished-uploads"
    enabled    = true
    conditions = { prefix = "" }
    abort_multipart_uploads_transition = {
      condition = { type = "Age", max_age = 86400 }
    }
  }]
}

# The r2.dev public address stays off, and Terraform puts it back off if it is ever switched on.
resource "cloudflare_r2_managed_domain" "app" {
  for_each = cloudflare_r2_bucket.app

  account_id  = var.cloudflare_account_id
  bucket_name = each.value.name
  enabled     = false
}
