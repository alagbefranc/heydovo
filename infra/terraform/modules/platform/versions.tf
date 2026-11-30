# Provider sources only; exact versions are pinned by each environment (envs/*/versions.tf).
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}
