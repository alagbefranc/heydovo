variable "environment" {
  description = "Hosted environment: staging or prod (D-053)."
  type        = string

  validation {
    condition     = contains(["staging", "prod"], var.environment)
    error_message = "environment must be staging or prod (D-053)."
  }
}

variable "cloudflare_account_id" {
  description = "Cloudflare account that holds the Hey Dovo resources. Not secret."
  type        = string

  validation {
    condition     = can(regex("^[0-9a-f]{32}$", var.cloudflare_account_id))
    error_message = "cloudflare_account_id must be a 32-character hex id."
  }
}

variable "zone_name" {
  description = "The Hey Dovo zone."
  type        = string
  default     = "heydovo.com"
}

variable "ai_monthly_limit_usd" {
  description = "The AI Gateway's spend limit, in US dollars per 30 days (D-060: $50 for staging)."
  type        = number

  validation {
    condition     = var.ai_monthly_limit_usd > 0 && var.ai_monthly_limit_usd <= 1000
    error_message = "ai_monthly_limit_usd must be above 0 and at most 1000; a larger cap needs the owner's decision."
  }
}

variable "owner_inbox" {
  description = "The owner's verified Email Routing destination (D-060, D-062), from the OWNER_INBOX secret. Empty: no forwarding rules."
  type        = string
  default     = ""
  sensitive   = true
}

variable "admin_emails" {
  description = "Staff emails allowed through Access to the admin portal, comma-separated, from the ADMIN_EMAILS secret."
  type        = string
  default     = ""
  sensitive   = true
}

variable "access_google_idp_id" {
  description = "The id of the Google login method the owner added in Zero Trust (D-060). Empty: no Access app yet."
  type        = string
  default     = ""

  validation {
    condition     = var.access_google_idp_id == "" || can(regex("^[0-9a-f-]{36}$", var.access_google_idp_id))
    error_message = "access_google_idp_id must be the login method's UUID."
  }
}

variable "manage_zone" {
  description = "Whether this environment manages the zone-wide settings (HSTS, TLS, Email Routing rules, DMARC). Exactly one environment does: staging and production share heydovo.com (D-044)."
  type        = bool
  default     = false
}

variable "manage_email_rules" {
  description = "Whether Terraform manages the Email Routing forwarding rules. Off: account-owned API tokens cannot manage Email Routing, so the owner sets them in the dashboard (D-062, D-063)."
  type        = bool
  default     = false
}
