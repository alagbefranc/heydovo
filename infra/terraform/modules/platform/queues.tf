# Event queues (D-057, D-058). A Cloudflare queue has one consuming Worker, so each service has its
# own inbox queue and a dead-letter queue for what its consumer gives up on; a producer puts each
# event in the inbox of every service that consumes it (the routes of packages/sdk queueSender,
# from docs/CONTRACTS.md). A slow or broken service only backs up its own inbox.
# Private lanes (D-058): the events only auth-security or the wallet may publish (pin.*, auth.*,
# security.block_*; payment.*, hold.*, refund.*, payout.*, chargeback.*, wallet.*, payout_account.*)
# travel in a queue per receiver that only that sender may send to, and a receiver refuses them
# on its ordinary inbox. vendor-service's events reach auth-security on such a lane too (D-197):
# they fill its staff index, so no other sender may forge them. Which Worker may send to which queue is checked by the allow-list CI check
# (step 3d). The dead-letter link and retry settings belong to each consumer's wrangler.jsonc; a
# lane dead-letters into its receiver's dead-letter queue. Only Cloudflare Queues writes to a
# dead-letter queue: no Worker holds a producer binding to a `-dlq` (the same check), and lane-only
# event types taken back out of a dead-letter queue go back through their lane, never an inbox.
locals {
  # Every service Worker; all of them consume settings.changed and flag.changed. services.json is
  # kept equal to ServiceName in packages/contracts by a test there.
  services = toset(jsondecode(file("${path.module}/services.json")))

  queue_prefix = "heydovo-${var.environment}"

  # Kept equal to the contracts (who consumes the events only these senders publish) by a test in
  # packages/contracts.
  private_lanes = jsondecode(file("${path.module}/private-lanes.json"))
  lanes = merge([
    for short, lane in local.private_lanes : {
      for receiver in lane.receivers : "${receiver}-from-${short}" => {
        sender   = lane.sender
        receiver = receiver
      }
    }
  ]...)

  # D-051, D-058: sealed PIN re-checks, from messaging-gateway and mcp-connector-service to
  # auth-security-service. Each queue keeps a message 12 hours from when it arrives there:
  # retried for up to 12 hours, then 12 more in the dead-letter queue, never more than 24 in all.
  recheck_retention_seconds = 43200

  # D-144: private lanes keep a message 14 days (the maximum), not the 4-day default.
  lane_retention_seconds = 1209600
}

resource "cloudflare_queue" "inbox" {
  for_each = local.services

  account_id = var.cloudflare_account_id
  queue_name = "${local.queue_prefix}-${each.key}"
}

resource "cloudflare_queue" "inbox_dlq" {
  for_each = local.services

  account_id = var.cloudflare_account_id
  queue_name = "${local.queue_prefix}-${each.key}-dlq"
}

resource "cloudflare_queue" "lane" {
  for_each = local.lanes

  account_id = var.cloudflare_account_id
  queue_name = "${local.queue_prefix}-${each.key}"
  # D-144: the sender deletes its outbox row once sent, so a lane whose receiver does not consume
  # it yet keeps the event only this long: Cloudflare's maximum, 14 days.
  settings = {
    message_retention_period = local.lane_retention_seconds
  }
}

resource "cloudflare_queue" "secret_recheck" {
  account_id = var.cloudflare_account_id
  queue_name = "${local.queue_prefix}-secret-recheck"
  settings = {
    message_retention_period = local.recheck_retention_seconds
  }
}

resource "cloudflare_queue" "secret_recheck_dlq" {
  account_id = var.cloudflare_account_id
  queue_name = "${local.queue_prefix}-secret-recheck-dlq"
  settings = {
    message_retention_period = local.recheck_retention_seconds
  }
}
