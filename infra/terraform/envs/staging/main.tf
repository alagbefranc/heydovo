# Staging (D-053): built, broken and tested here until launch; the rehearsal before production after.

# Tokens come from the environment (CLOUDFLARE_API_TOKEN, SUPABASE_ACCESS_TOKEN), never from files.
provider "cloudflare" {}

provider "supabase" {}

module "platform" {
  source = "../../modules/platform"

  environment           = "staging"
  cloudflare_account_id = var.cloudflare_account_id
}
