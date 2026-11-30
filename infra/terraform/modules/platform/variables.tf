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
