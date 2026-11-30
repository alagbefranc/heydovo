variable "cloudflare_account_id" {
  description = "Set by CI from the CLOUDFLARE_ACCOUNT_ID secret (TF_VAR_cloudflare_account_id)."
  type        = string
}

variable "owner_inbox" {
  description = "Set by CI from the OWNER_INBOX secret (TF_VAR_owner_inbox): the owner's verified inbox (D-060, D-062)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "admin_emails" {
  description = "Set by CI from the ADMIN_EMAILS secret (TF_VAR_admin_emails): staff allowed into the admin portal."
  type        = string
  default     = ""
  sensitive   = true
}
