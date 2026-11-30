# One hosted environment's Cloudflare platform (docs/BUILD_PLAN.md step 3, infra/CLAUDE.md).
# It reads the heydovo.com zone (3a) and holds the queues (queues.tf), KV and R2 (storage.tf), the
# AI Gateway (ai.tf), zone security settings (zone.tf), Email Routing rules and DMARC (email.tf)
# and the admin portal's Access application (access.tf) of 3c. WAF and rate-limit rules come with
# the public routes they protect (step 4, D-060). Hyperdrive configs, role passwords and the Google
# login method's secret are never managed here (D-054: no secret in Terraform state).

data "cloudflare_zone" "heydovo" {
  filter = {
    name = var.zone_name
    account = {
      id = var.cloudflare_account_id
    }
  }
}
