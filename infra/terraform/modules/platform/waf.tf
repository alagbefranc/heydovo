# WAF custom rules and rate limits at Cloudflare's edge, in front of the Workers' own limits
# (docs/SECURITY.md: every public route is rate-limited, Workers rate limiting + WAF; D-201).
# A zone has one entrypoint ruleset per phase, and staging and production share heydovo.com
# (D-044), so only the environment with `manage_zone = true` holds them, with every environment's
# rules in them: production's hosts join these lists when production takes the zone over (step 23).
#
# Written for the Free plan's limits, which every plan accepts (the zone's plan is not recorded,
# D-201): one rate-limiting rule (path and verified-bot fields only, no host; counted per IP; a
# 10-second period and timeout) and five custom rules. Used here: 1 of 1 and 1 of 5. Terraform
# creates each entrypoint, so the apply fails if one was made in the dashboard (import it first).

locals {
  # D-054 (staging), D-059 (production's `vendors.heydovo.com`, step 23).
  portal_hosts = ["vendors-staging.${var.zone_name}"]
  # The routes the vendor portal's Worker counts against VP_AUTH_IP_LIMIT, 30 a minute per IP:
  # every `/auth/*` call (D-167), apply (D-183) and the two document uploads (D-195).
  portal_ip_limited_paths = [
    "/api/vendor-service/apply",
    "/api/vendor-service/uploadDocument",
    "/api/vendor-service/uploadApplicationDocument",
  ]
}

resource "cloudflare_ruleset" "edge_rate_limits" {
  count = var.manage_zone ? 1 : 0

  zone_id     = data.cloudflare_zone.heydovo.zone_id
  name        = "Hey Dovo rate limits"
  description = "Edge rate limits (D-201)"
  kind        = "zone"
  phase       = "http_ratelimit"
  rules = [{
    ref         = "portal_sign_in_per_ip"
    description = "Vendor portal sign-in, apply and uploads: 5 per 10 s per IP (Worker: 30 a minute, D-167)"
    # Path only (the Free plan has no host field): today only the vendor portal serves these paths
    # in the zone; the admin portal's sign-in would share the limit. Sign-out is left out: the Worker
    # clears the browser's cookies even when its own limit refuses it, an edge block would not.
    expression = "((starts_with(http.request.uri.path, \"/auth/\") and http.request.uri.path ne \"/auth/sign-out\") or http.request.uri.path in {${join(" ", formatlist("\"%s\"", local.portal_ip_limited_paths))}})"
    action     = "block"
    ratelimit = {
      characteristics     = ["ip.src", "cf.colo.id"]
      period              = 10
      requests_per_period = 5 # 30 a minute at most, the Worker's VP_AUTH_IP_LIMIT; never more in a burst
      mitigation_timeout  = 10
    }
    enabled = true
  }]
}

resource "cloudflare_ruleset" "edge_custom_rules" {
  count = var.manage_zone ? 1 : 0

  zone_id     = data.cloudflare_zone.heydovo.zone_id
  name        = "Hey Dovo custom rules"
  description = "Edge WAF custom rules (D-201)"
  kind        = "zone"
  phase       = "http_request_firewall_custom"
  rules = [{
    ref         = "portal_methods"
    description = "Vendor portal: GET and HEAD for pages, POST only to /auth/ and /api/ (D-167)"
    # The portal's Worker answers 405 to anything else; this stops it before the Worker runs.
    expression = "(http.host in {${join(" ", formatlist("\"%s\"", local.portal_hosts))}} and (not http.request.method in {\"GET\" \"HEAD\" \"POST\"} or (http.request.method eq \"POST\" and not starts_with(http.request.uri.path, \"/auth/\") and not starts_with(http.request.uri.path, \"/api/\"))))"
    action     = "block"
    enabled    = true
  }]
}
