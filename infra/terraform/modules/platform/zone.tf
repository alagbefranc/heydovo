# heydovo.com zone security settings (docs/SECURITY.md, "TLS everywhere (HSTS)"; D-060). Zone-wide:
# only the environment with `manage_zone = true` sets them (staging and production share the zone,
# D-044). Before the first apply, every A, AAAA and CNAME record in the zone must be proxied by
# Cloudflare (orange cloud), so each hostname has HTTPS: HSTS with includeSubDomains makes a
# browser refuse plain HTTP on every subdomain for a year.

# HSTS for a year on every subdomain, without preload, which is hard to undo; nosniff on every
# response.
resource "cloudflare_zone_setting" "hsts" {
  count = var.manage_zone ? 1 : 0

  zone_id    = data.cloudflare_zone.heydovo.zone_id
  setting_id = "security_header"
  value = {
    strict_transport_security = {
      enabled            = true
      max_age            = 31536000
      include_subdomains = true
      preload            = false
      nosniff            = true
    }
  }
}

# A browser reads HSTS only over HTTPS, so plain HTTP is redirected first.
resource "cloudflare_zone_setting" "always_use_https" {
  count = var.manage_zone ? 1 : 0

  zone_id    = data.cloudflare_zone.heydovo.zone_id
  setting_id = "always_use_https"
  value      = "on"
}

resource "cloudflare_zone_setting" "min_tls_version" {
  count = var.manage_zone ? 1 : 0

  zone_id    = data.cloudflare_zone.heydovo.zone_id
  setting_id = "min_tls_version"
  value      = "1.2"
}
