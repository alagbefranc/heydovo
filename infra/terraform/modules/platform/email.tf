# Email Routing for heydovo.com (infra/CLAUDE.md; D-054, D-060, D-062, D-063). Routing itself is already on for
# the zone (its MX, SPF and DKIM records were added when the owner enabled it), so Terraform
# manages only the rules and DMARC. The owner's inbox is a verified destination address the owner
# added once; it comes from the `staging-infra` secret OWNER_INBOX and never appears in the
# repository or a plan (the variable is sensitive). These are zone-wide: only the environment with
# `manage_zone = true` creates them (staging and production share the zone, D-044).
# The forwarding rules are off (`manage_email_rules = false`): Cloudflare's account-owned API tokens
# do not cover Email Routing (its compatibility matrix), so the owner keeps the five rules in the
# dashboard. They come back here if that changes; DMARC stays here either way.

locals {
  has_owner_inbox = nonsensitive(trimspace(var.owner_inbox) != "")
  # ops@ (alerts, D-060); support@, privacy@ and vendors@ (D-062); admin@, the owner's admin-portal
  # sign-in (D-063). All go to the owner's inbox until there is a team.
  forwarded_addresses = ["ops", "support", "privacy", "vendors", "admin"]
}

resource "cloudflare_email_routing_rule" "to_owner" {
  for_each = var.manage_zone && var.manage_email_rules && local.has_owner_inbox ? toset(local.forwarded_addresses) : toset([])

  zone_id = data.cloudflare_zone.heydovo.zone_id
  name    = "${each.key}@ to the owner"
  enabled = true
  matchers = [{
    type  = "literal"
    field = "to"
    value = "${each.key}@${var.zone_name}"
  }]
  actions = [{
    type  = "forward"
    value = [trimspace(var.owner_inbox)]
  }]
}

# DMARC: a placeholder policy (p=none, no reports) until the owner chooses one, with a report
# address (docs/OPEN_ITEMS.md): a stricter one would also refuse mail the owner sends "as" a
# heydovo.com address from another mailbox.
resource "cloudflare_dns_record" "dmarc" {
  count = var.manage_zone ? 1 : 0

  zone_id = data.cloudflare_zone.heydovo.zone_id
  name    = "_dmarc.${var.zone_name}"
  type    = "TXT"
  content = "\"v=DMARC1; p=none\""
  ttl     = 1
  comment = "DMARC, monitoring only until the owner picks a policy; managed by Terraform"
}
