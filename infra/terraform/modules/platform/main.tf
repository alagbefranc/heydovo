# One hosted environment's Cloudflare platform (docs/BUILD_PLAN.md step 3, infra/CLAUDE.md).
# Step 3a is the skeleton: it only reads the heydovo.com zone, which proves the Terraform token can
# reach it. Queues, KV, R2, AI Gateway, DNS, WAF and Zero Trust follow in 3c; Hyperdrive configs and
# role passwords are never managed here (D-054: no secret in Terraform state).

data "cloudflare_zone" "heydovo" {
  filter = {
    name = var.zone_name
    account = {
      id = var.cloudflare_account_id
    }
  }
}
