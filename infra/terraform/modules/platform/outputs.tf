output "zone_id" {
  description = "The heydovo.com zone id."
  value       = data.cloudflare_zone.heydovo.zone_id
}

output "queues" {
  description = "Each service's inbox queue and dead-letter queue (D-057), for its wrangler.jsonc."
  value = {
    for service in local.services : service => {
      inbox       = cloudflare_queue.inbox[service].queue_name
      dead_letter = cloudflare_queue.inbox_dlq[service].queue_name
    }
  }
}

output "lanes" {
  description = "Private lanes (D-058): queue name, the only sender allowed and the receiver."
  value = {
    for name, lane in local.lanes : name => {
      queue             = cloudflare_queue.lane[name].queue_name
      sender            = lane.sender
      receiver          = lane.receiver
      retention_seconds = cloudflare_queue.lane[name].settings.message_retention_period
    }
  }
}

output "secret_recheck_queues" {
  description = "The sealed re-check queue and its dead-letter queue (D-051), 12 hours each (D-058)."
  value = {
    queue                         = cloudflare_queue.secret_recheck.queue_name
    dead_letter                   = cloudflare_queue.secret_recheck_dlq.queue_name
    retention_seconds             = cloudflare_queue.secret_recheck.settings.message_retention_period
    dead_letter_retention_seconds = cloudflare_queue.secret_recheck_dlq.settings.message_retention_period
  }
}

output "kv_namespaces" {
  description = "KV namespace ids for the CONFIG_KV and OAUTH_KV bindings (also in infra/bindings/allow-list.json)."
  # Not secret, but kept out of the logs: an id beside a word like "oauth" reads as a credential to
  # the plan scan's gitleaks. Read them with `terraform output -json kv_namespaces`.
  sensitive = true
  value = {
    config_id = cloudflare_workers_kv_namespace.config.id
    oauth_id  = cloudflare_workers_kv_namespace.oauth.id
  }
}

output "settings_kv_key" {
  description = "The CONFIG_KV key holding the settings (SETTINGS_KV_KEY in packages/contracts, D-057)."
  value       = cloudflare_workers_kv.settings_v1.key_name
}

output "r2_buckets" {
  description = "The private R2 buckets by purpose, with the service that binds each."
  value = {
    for purpose, service in local.buckets : purpose => {
      name           = cloudflare_r2_bucket.app[purpose].name
      service        = service
      public_address = cloudflare_r2_managed_domain.app[purpose].enabled
    }
  }
}

output "ai_gateway_id" {
  description = "The AI Gateway's id, for agent-orchestrator's AI binding calls (D-060)."
  value       = cloudflare_ai_gateway.agent.id
}

output "admin_access" {
  description = "The admin portal's Access application: hostname and audience tag (api-gateway's ACCESS_AUD), once created."
  value = {
    hostname = local.admin_hostname
    aud      = local.has_admin_access ? cloudflare_zero_trust_access_application.admin[0].aud : null
  }
}

output "backups" {
  description = "The backup buckets (D-061) with their retention in days, and the ops-monitor's KV namespace id."
  value = {
    buckets   = { for kind, bucket in cloudflare_r2_bucket.backup : kind => bucket.name }
    days      = local.backup_retention_days
    ops_kv_id = cloudflare_workers_kv_namespace.ops.id
  }
}

output "manages_zone" {
  description = "Whether this environment sets the zone-wide settings (D-044, D-060)."
  value       = var.manage_zone
}
