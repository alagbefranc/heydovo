output "zone_id" {
  description = "The heydovo.com zone id."
  value       = module.platform.zone_id
}

output "queues" {
  description = "Each service's inbox and dead-letter queue."
  value       = module.platform.queues
}

output "lanes" {
  description = "Private lanes for the events only auth-security or the wallet publish."
  value       = module.platform.lanes
}

output "secret_recheck_queues" {
  description = "The sealed re-check queue and its dead-letter queue."
  value       = module.platform.secret_recheck_queues
}

output "kv_namespaces" {
  description = "KV namespace ids."
  value       = module.platform.kv_namespaces
}

output "settings_kv_key" {
  description = "The CONFIG_KV settings key."
  value       = module.platform.settings_kv_key
}

output "r2_buckets" {
  description = "The private R2 buckets."
  value       = module.platform.r2_buckets
}
