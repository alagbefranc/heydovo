# Runs with `terraform test` against mocked providers: no credentials, nothing created. Checks the
# queues, KV and R2 the platform module plans for staging (D-051, D-057, D-058, infra/CLAUDE.md).

mock_provider "cloudflare" {
  mock_data "cloudflare_zone" {
    defaults = {
      zone_id = "00000000000000000000000000000000"
    }
  }
}

mock_provider "supabase" {}

variables {
  cloudflare_account_id = "0123456789abcdef0123456789abcdef"
}

run "an_inbox_and_dead_letter_queue_per_service" {
  command = plan

  assert {
    condition     = length(module.platform.queues) == 15
    error_message = "Every service Worker gets an inbox (D-057)."
  }
  assert {
    condition = alltrue([
      for service, q in module.platform.queues :
      q.inbox == "heydovo-staging-${service}" && q.dead_letter == "heydovo-staging-${service}-dlq"
    ])
    error_message = "Queues are named heydovo-staging-<service> and heydovo-staging-<service>-dlq."
  }
  assert {
    condition = alltrue([
      for service in ["agent-orchestrator", "analytics-service", "messaging-gateway", "notification-service",
        "user-service", "auth-security-service", "admin-service", "order-booking-service",
      "catalogue-quotes-service", "reviews-disputes-service", "vendor-service"] :
      contains(keys(module.platform.queues), service)
    ])
    error_message = "Every consumer in docs/CONTRACTS.md has an inbox."
  }
}

run "private_lanes_for_pin_and_money_events" {
  command = plan

  assert {
    condition     = length(module.platform.lanes) == 14
    error_message = "Six lanes from auth-security, seven from the wallet (D-058; the wallet's freeze lane, D-152 amendment) and one from vendor-service to auth-security (D-197)."
  }
  assert {
    condition = alltrue([
      for name, lane in module.platform.lanes :
      lane.queue == "heydovo-staging-${name}"
      && contains(["auth-security-service", "wallet-payments-service", "vendor-service"], lane.sender)
      && contains(keys(module.platform.queues), lane.receiver)
      && endswith(name, lookup({
        "auth-security-service"   = "-from-auth-security",
        "wallet-payments-service" = "-from-wallet",
        "vendor-service"          = "-from-vendor",
      }, lane.sender, "-none"))
    ])
    error_message = "Each lane is named <receiver>-from-<sender> and has exactly one allowed sender."
  }
  assert {
    condition = (
      contains(keys(module.platform.lanes), "order-booking-service-from-wallet")
      && contains(keys(module.platform.lanes), "order-booking-service-from-auth-security")
    )
    error_message = "order-booking gets payment and PIN approval events only through private lanes."
  }
  assert {
    condition = try(
      module.platform.lanes["wallet-payments-service-from-auth-security"].sender == "auth-security-service"
      && module.platform.lanes["wallet-payments-service-from-auth-security"].queue == "heydovo-staging-wallet-payments-service-from-auth-security",
      false,
    )
    error_message = "The wallet hears a freeze from auth-security on its own private lane (D-152 amendment, D-164)."
  }
  assert {
    condition = try(
      module.platform.lanes["auth-security-service-from-vendor"].sender == "vendor-service"
      && module.platform.lanes["auth-security-service-from-vendor"].queue == "heydovo-staging-auth-security-service-from-vendor"
      && length([for lane in module.platform.lanes : lane if lane.sender == "vendor-service"]) == 1,
      false,
    )
    error_message = "auth-security takes vendor-service's membership and status events only on vendor-service's own private lane (D-197)."
  }
  assert {
    condition     = alltrue([for lane in module.platform.lanes : lane.retention_seconds == 1209600])
    error_message = "Every private lane keeps a message 14 days, the maximum (D-144)."
  }
}

run "the_recheck_queue_keeps_nothing_past_24_hours" {
  command = plan

  assert {
    condition     = module.platform.secret_recheck_queues.queue == "heydovo-staging-secret-recheck"
    error_message = "The D-051 re-check queue exists."
  }
  assert {
    condition = (module.platform.secret_recheck_queues.retention_seconds
      + module.platform.secret_recheck_queues.dead_letter_retention_seconds
    <= 86400)
    error_message = "A re-check lives at most 24 hours in all, queue and dead-letter queue together (D-051, D-058)."
  }
  assert {
    condition     = module.platform.secret_recheck_queues.retention_seconds == 43200
    error_message = "Re-checks are retried for up to 12 hours (D-058)."
  }
}

run "settings_and_buckets" {
  command = plan

  assert {
    condition     = module.platform.settings_kv_key == "settings:v1"
    error_message = "Settings live under SETTINGS_KV_KEY (D-057)."
  }
  assert {
    condition = (
      sort([for b in module.platform.r2_buckets : b.name]) ==
      sort(["heydovo-staging-media", "heydovo-staging-docs", "heydovo-staging-evidence", "heydovo-staging-product-images"])
    )
    error_message = "The four private app buckets, named for staging."
  }
  assert {
    condition     = alltrue([for b in module.platform.r2_buckets : b.public_address == false])
    error_message = "No bucket has its public r2.dev address switched on."
  }
}

run "only_staging_or_prod" {
  command = plan

  module {
    source = "../../modules/platform"
  }
  variables {
    environment          = "dev"
    ai_monthly_limit_usd = 50
  }
  expect_failures = [var.environment]
}

run "staging_is_the_one_environment_managing_the_zone" {
  command = plan

  assert {
    condition     = module.platform.manages_zone
    error_message = "Until production exists, staging sets HSTS, TLS, the email forwarding rules and DMARC (D-060)."
  }
}
