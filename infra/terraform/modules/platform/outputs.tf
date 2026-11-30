output "zone_id" {
  description = "The heydovo.com zone id."
  value       = data.cloudflare_zone.heydovo.zone_id
}
