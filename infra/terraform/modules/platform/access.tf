# Zero Trust Access in front of the admin portal (docs/AUTH.md, docs/SECURITY.md; D-054, D-060),
# before the portal's own Supabase login with 2FA. Google is the only login method. The owner adds
# it in the Zero Trust dashboard (so its client secret never enters Terraform state, D-054) and
# its id goes in envs/<env>/main.tf; the staff emails come from the `staging-infra` secret
# ADMIN_EMAILS (comma-separated, sensitive). Until both are set, nothing is created here; once
# created, the application refuses to be destroyed by a plan.

locals {
  admin_emails = [
    for email in split(",", var.admin_emails) : trimspace(email) if trimspace(email) != ""
  ]
  has_admin_access = var.access_google_idp_id != "" && nonsensitive(length(local.admin_emails) > 0)
  admin_hostname   = var.environment == "prod" ? "admin.${var.zone_name}" : "admin-${var.environment}.${var.zone_name}"
}

# Until the application exists, the admin portal must not be served: its route (step 4 onward) is
# created only when this application is (`count = local.has_admin_access ? 1 : 0` there too), and
# api-gateway refuses admin routes without a valid Access token (docs/AUTH.md).

resource "cloudflare_zero_trust_access_policy" "admin_staff" {
  count = local.has_admin_access ? 1 : 0

  account_id       = var.cloudflare_account_id
  name             = "Hey Dovo staff (${var.environment})"
  decision         = "allow"
  session_duration = "8h" # docs/AUTH.md: staff sessions last 8 hours at most
  include          = [for email in local.admin_emails : { email = { email = email } }]
  require          = [{ login_method = { id = var.access_google_idp_id } }]
}

resource "cloudflare_zero_trust_access_application" "admin" {
  count = local.has_admin_access ? 1 : 0

  account_id                 = var.cloudflare_account_id
  name                       = "Hey Dovo admin portal (${var.environment})"
  type                       = "self_hosted"
  domain                     = local.admin_hostname
  destinations               = [{ type = "public", uri = local.admin_hostname }]
  session_duration           = "8h"
  allowed_idps               = [var.access_google_idp_id]
  auto_redirect_to_identity  = true
  app_launcher_visible       = false
  http_only_cookie_attribute = true
  same_site_cookie_attribute = "strict"
  enable_binding_cookie      = true
  policies = [{
    id         = cloudflare_zero_trust_access_policy.admin_staff[0].id
    precedence = 1
  }]

  lifecycle {
    prevent_destroy = true
  }
}
