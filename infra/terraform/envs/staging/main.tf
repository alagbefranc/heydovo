# Staging (D-053): built, broken and tested here until launch; the rehearsal before production after.

# Tokens come from the environment (CLOUDFLARE_API_TOKEN, SUPABASE_ACCESS_TOKEN), never from files.
provider "cloudflare" {}

provider "supabase" {}

module "platform" {
  source = "../../modules/platform"

  environment           = "staging"
  cloudflare_account_id = var.cloudflare_account_id
  ai_monthly_limit_usd  = 50 # D-060
  # Staging manages the zone-wide settings until production exists (step 23), then hands them over.
  manage_zone  = true
  owner_inbox  = var.owner_inbox
  admin_emails = var.admin_emails
  # The Google login method's id from the Zero Trust dashboard (Settings, Authentication); not secret.
  access_google_idp_id = ""
}
