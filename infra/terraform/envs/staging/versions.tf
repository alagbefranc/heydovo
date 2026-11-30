# Exact versions (D-054). Update all three with the lock file (`terraform providers lock`), and only
# to releases at least 7 days old (CLAUDE.md, "Ask before you").
terraform {
  required_version = "1.17.2"

  required_providers {
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = "5.29.0"
    }
    supabase = {
      source  = "supabase/supabase"
      version = "1.11.1"
    }
  }
}
