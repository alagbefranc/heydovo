# Runs with `terraform test` against mocked providers: no credentials, nothing created. Checks the
# AI Gateway, zone security settings, Email Routing and the admin portal's Access application of the
# platform module (D-060, docs/SECURITY.md, docs/AUTH.md). Each run tests the module directly, so
# its resources can be read.

mock_provider "cloudflare" {
  mock_data "cloudflare_zone" {
    defaults = {
      zone_id = "00000000000000000000000000000000"
    }
  }
  mock_resource "cloudflare_zero_trust_access_policy" {
    defaults = {
      id = "11111111-1111-1111-1111-111111111111"
    }
  }
}

variables {
  environment           = "staging"
  cloudflare_account_id = "0123456789abcdef0123456789abcdef"
  ai_monthly_limit_usd  = 50
  manage_zone           = true
}

run "the_ai_gateway_never_caches_and_stops_at_the_budget" {
  command = plan
  module {
    source = "../../modules/platform"
  }

  assert {
    condition     = cloudflare_ai_gateway.agent.id == "heydovo-staging"
    error_message = "One gateway per environment."
  }
  assert {
    condition     = cloudflare_ai_gateway.agent.cache_ttl == 0 && cloudflare_ai_gateway.agent.authentication
    error_message = "Responses are never cached (docs/SECURITY.md), and the gateway needs authentication."
  }
  assert {
    condition     = cloudflare_ai_gateway.agent.collect_logs
    error_message = "Logs are kept for review (docs/ALGORITHMS.md §22)."
  }
  assert {
    condition = (
      cloudflare_ai_gateway.agent.spend_limits.enabled
      && length(cloudflare_ai_gateway.agent.spend_limits.rules) == 1
      && cloudflare_ai_gateway.agent.spend_limits.rules[0].limit == 50
      && cloudflare_ai_gateway.agent.spend_limits.rules[0].limit_type == "cost"
      && cloudflare_ai_gateway.agent.spend_limits.rules[0].window >= 2592000
      && cloudflare_ai_gateway.agent.spend_limits.rules[0].enabled
    )
    error_message = "A $50 cap over at least 30 days (D-060)."
  }
}

run "a_budget_typo_far_above_d060_is_refused" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    ai_monthly_limit_usd = 5000
  }
  expect_failures = [var.ai_monthly_limit_usd]
}

run "hsts_for_a_year_on_every_subdomain_without_preload" {
  command = plan
  module {
    source = "../../modules/platform"
  }

  assert {
    condition = (
      cloudflare_zone_setting.hsts[0].value.strict_transport_security.enabled
      && cloudflare_zone_setting.hsts[0].value.strict_transport_security.max_age == 31536000
      && cloudflare_zone_setting.hsts[0].value.strict_transport_security.include_subdomains
      && cloudflare_zone_setting.hsts[0].value.strict_transport_security.preload == false
      && cloudflare_zone_setting.hsts[0].value.strict_transport_security.nosniff
    )
    error_message = "HSTS: one year, includeSubDomains, no preload (D-060)."
  }
  assert {
    condition     = cloudflare_zone_setting.always_use_https[0].value == "on" && cloudflare_zone_setting.min_tls_version[0].value == "1.2"
    error_message = "HTTP is redirected to HTTPS, and TLS below 1.2 is refused."
  }
}

run "email_rules_stay_off_unless_switched_on" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    owner_inbox = "owner@example.com"
  }

  assert {
    condition     = length(cloudflare_email_routing_rule.to_owner) == 0 && length(cloudflare_dns_record.dmarc) == 1
    error_message = "Account-owned tokens cannot manage Email Routing: the rules stay off by default, DMARC stays on."
  }
}

run "without_the_owner_s_inbox_nothing_is_forwarded" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    manage_email_rules = true
  }

  assert {
    condition     = length(cloudflare_email_routing_rule.to_owner) == 0
    error_message = "No forwarding rule before the OWNER_INBOX secret is set."
  }
  assert {
    condition     = cloudflare_dns_record.dmarc[0].name == "_dmarc.heydovo.com" && strcontains(cloudflare_dns_record.dmarc[0].content, "p=none")
    error_message = "DMARC monitors only until the owner picks a policy (docs/OPEN_ITEMS.md)."
  }
}

run "the_five_addresses_forward_to_the_owner" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    manage_email_rules = true
    owner_inbox        = " owner@example.com "
  }

  assert {
    condition     = toset(keys(cloudflare_email_routing_rule.to_owner)) == toset(["ops", "support", "privacy", "vendors", "admin"])
    error_message = "ops@, support@, privacy@, vendors@ and admin@ go to the owner's inbox (D-060, D-062, D-063)."
  }
  assert {
    condition = alltrue([
      for name, rule in cloudflare_email_routing_rule.to_owner :
      rule.matchers[0].value == "${name}@heydovo.com" && rule.matchers[0].type == "literal"
      && rule.actions[0].type == "forward" && nonsensitive(rule.actions[0].value[0] == "owner@example.com")
    ])
    error_message = "Each address forwards to the owner's inbox, trimmed."
  }
}

run "only_the_environment_that_manages_the_zone_touches_it" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    manage_email_rules = true
    manage_zone        = false
    owner_inbox        = "owner@example.com"
  }

  assert {
    condition = (
      length(cloudflare_zone_setting.hsts) == 0 && length(cloudflare_zone_setting.always_use_https) == 0
      && length(cloudflare_zone_setting.min_tls_version) == 0 && length(cloudflare_dns_record.dmarc) == 0
      && length(cloudflare_email_routing_rule.to_owner) == 0
      && length(cloudflare_ruleset.edge_rate_limits) == 0 && length(cloudflare_ruleset.edge_custom_rules) == 0
    )
    error_message = "Staging and production share the zone (D-044): only one environment sets its zone-wide settings."
  }
}

run "no_access_app_without_staff" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    admin_emails         = " , "
    access_google_idp_id = "22222222-2222-2222-2222-222222222222"
  }

  assert {
    condition     = length(cloudflare_zero_trust_access_application.admin) == 0
    error_message = "Nothing is created without at least one staff address."
  }
}

run "no_access_app_until_the_login_method_and_staff_are_set" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    admin_emails = "owner@example.com"
  }

  assert {
    condition     = length(cloudflare_zero_trust_access_application.admin) == 0 && length(cloudflare_zero_trust_access_policy.admin_staff) == 0
    error_message = "Nothing is created without the Google login method's id."
  }
}

run "the_admin_portal_takes_only_listed_staff_through_google" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    admin_emails         = "owner@example.com, , staff@example.com"
    access_google_idp_id = "22222222-2222-2222-2222-222222222222"
  }

  assert {
    condition = (
      cloudflare_zero_trust_access_application.admin[0].domain == "admin-staging.heydovo.com"
      && cloudflare_zero_trust_access_application.admin[0].type == "self_hosted"
      && cloudflare_zero_trust_access_application.admin[0].session_duration == "8h"
      && cloudflare_zero_trust_access_application.admin[0].allowed_idps == toset(["22222222-2222-2222-2222-222222222222"])
      && cloudflare_zero_trust_access_application.admin[0].same_site_cookie_attribute == "strict"
      && cloudflare_zero_trust_access_application.admin[0].http_only_cookie_attribute
      && cloudflare_zero_trust_access_application.admin[0].auto_redirect_to_identity
      && [for p in cloudflare_zero_trust_access_application.admin[0].policies : p.precedence] == [1]
    )
    error_message = "admin-staging.heydovo.com, Google only, 8-hour sessions (docs/AUTH.md), strict cookies."
  }
  assert {
    condition = (
      cloudflare_zero_trust_access_policy.admin_staff[0].decision == "allow"
      && nonsensitive(length(cloudflare_zero_trust_access_policy.admin_staff[0].include)) == 2
      && nonsensitive(alltrue([for rule in cloudflare_zero_trust_access_policy.admin_staff[0].include : rule.email != null]))
      && [for rule in cloudflare_zero_trust_access_policy.admin_staff[0].require : rule.login_method.id] == ["22222222-2222-2222-2222-222222222222"]
    )
    error_message = "Only the listed staff (blank entries dropped), and only through the Google login method."
  }
}

run "a_login_method_id_that_is_not_one_is_refused" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    access_google_idp_id = "google"
  }
  expect_failures = [var.access_google_idp_id]
}

run "backups_keep_copies_for_the_retention_period_only" {
  command = plan
  module {
    source = "../../modules/platform"
  }

  assert {
    condition = (
      cloudflare_r2_bucket.backup["docs"].name == "heydovo-staging-docs-backup"
      && cloudflare_r2_bucket.backup["evidence"].name == "heydovo-staging-evidence-backup"
    )
    error_message = "One backup bucket per kind of file (D-061)."
  }
  assert {
    condition = (
      [for r in cloudflare_r2_bucket_lifecycle.backup["docs"].rules : r.delete_objects_transition.condition.max_age if r.id == "expire-at-retention"] == [365 * 86400]
      && [for r in cloudflare_r2_bucket_lifecycle.backup["evidence"].rules : r.delete_objects_transition.condition.max_age if r.id == "expire-at-retention"] == [730 * 86400]
    )
    error_message = "Document copies expire after 12 months, evidence copies after 24 (D-059, D-060)."
  }
  assert {
    condition = alltrue([
      for kind, lifecycle in cloudflare_r2_bucket_lifecycle.backup :
      [for r in lifecycle.rules : r.conditions.prefix if r.id == "expire-erasure-tombstones"] == ["erased/"]
    ])
    error_message = "Erasure tombstones expire on their own, after a week."
  }
  assert {
    condition     = alltrue([for d in cloudflare_r2_managed_domain.backup : d.enabled == false])
    error_message = "No public r2.dev address on a backup bucket."
  }
}

run "production_uses_the_admin_hostname_without_a_suffix" {
  command = plan
  module {
    source = "../../modules/platform"
  }
  variables {
    environment          = "prod"
    admin_emails         = "owner@example.com"
    access_google_idp_id = "22222222-2222-2222-2222-222222222222"
  }

  assert {
    condition     = cloudflare_zero_trust_access_application.admin[0].domain == "admin.heydovo.com"
    error_message = "Production's admin portal is admin.heydovo.com (D-059)."
  }
}

run "the_portal_s_sign_in_is_rate_limited_at_the_edge" {
  command = plan
  module {
    source = "../../modules/platform"
  }

  assert {
    condition = (
      cloudflare_ruleset.edge_rate_limits[0].kind == "zone"
      && cloudflare_ruleset.edge_rate_limits[0].phase == "http_ratelimit"
    )
    error_message = "The zone's rate-limit entrypoint (docs/SECURITY.md: every public route is rate-limited)."
  }
  assert {
    # The Free plan's limits (D-201): one rate-limiting rule, a 10-second period and timeout, counted
    # per IP, matched on the path only.
    condition = (
      length(cloudflare_ruleset.edge_rate_limits[0].rules) == 1
      && cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.period == 10
      && cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.mitigation_timeout == 10
      && toset(cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.characteristics) == toset(["ip.src", "cf.colo.id"])
      && !strcontains(cloudflare_ruleset.edge_rate_limits[0].rules[0].expression, "http.host")
    )
    error_message = "One rule, within the Free plan: 10 s period and timeout, per IP, path only (D-201)."
  }
  assert {
    # Never looser than the Worker's own VP_AUTH_IP_LIMIT, 30 a minute per IP (D-167).
    condition = (
      cloudflare_ruleset.edge_rate_limits[0].rules[0].action == "block"
      && cloudflare_ruleset.edge_rate_limits[0].rules[0].ratelimit.requests_per_period * 6 <= 30
      && cloudflare_ruleset.edge_rate_limits[0].rules[0].enabled
    )
    error_message = "The edge blocks at or below the Worker's 30 a minute per IP (D-167)."
  }
  assert {
    condition = alltrue([
      for path in ["/auth/", "/api/vendor-service/apply", "/api/vendor-service/uploadDocument", "/api/vendor-service/uploadApplicationDocument"] :
      strcontains(cloudflare_ruleset.edge_rate_limits[0].rules[0].expression, "\"${path}\"")
    ])
    error_message = "Every route the Worker counts against VP_AUTH_IP_LIMIT: /auth/*, apply and the two uploads (D-167, D-183, D-195)."
  }
  assert {
    condition     = strcontains(cloudflare_ruleset.edge_rate_limits[0].rules[0].expression, "http.request.uri.path ne \"/auth/sign-out\"")
    error_message = "Sign-out is never refused at the edge: the Worker clears the cookies even when its own limit refuses it (D-167, D-201)."
  }
}

run "the_portal_takes_only_the_methods_it_serves" {
  command = plan
  module {
    source = "../../modules/platform"
  }

  assert {
    condition = (
      cloudflare_ruleset.edge_custom_rules[0].kind == "zone"
      && cloudflare_ruleset.edge_custom_rules[0].phase == "http_request_firewall_custom"
      && length(cloudflare_ruleset.edge_custom_rules[0].rules) <= 5
    )
    error_message = "The zone's custom-rules entrypoint, within the Free plan's 5 rules (D-201)."
  }
  assert {
    condition = (
      cloudflare_ruleset.edge_custom_rules[0].rules[0].action == "block"
      && strcontains(cloudflare_ruleset.edge_custom_rules[0].rules[0].expression, "http.host in {\"vendors-staging.heydovo.com\"}")
      && strcontains(cloudflare_ruleset.edge_custom_rules[0].rules[0].expression, "{\"GET\" \"HEAD\" \"POST\"}")
      && strcontains(cloudflare_ruleset.edge_custom_rules[0].rules[0].expression, "(http.request.method eq \"POST\" and not starts_with(http.request.uri.path, \"/auth/\") and not starts_with(http.request.uri.path, \"/api/\"))")
      && length(cloudflare_ruleset.edge_custom_rules[0].rules) == 1
    )
    error_message = "On the portal's host, any method but GET, HEAD and POST, and a POST outside /auth/ and /api/, is blocked at the edge (D-167, D-201)."
  }
}
