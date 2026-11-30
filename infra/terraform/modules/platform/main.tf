# One hosted environment's Cloudflare platform (docs/BUILD_PLAN.md step 3, infra/CLAUDE.md).
# It reads the heydovo.com zone (3a) and holds the queues (queues.tf), KV and R2 (storage.tf) of
# 3c; AI Gateway, DNS, email, WAF and Zero Trust follow in 3c. Hyperdrive configs and role
# passwords are never managed here (D-054: no secret in Terraform state).

data "cloudflare_zone" "heydovo" {
  filter = {
    name = var.zone_name
    account = {
      id = var.cloudflare_account_id
    }
  }
}
