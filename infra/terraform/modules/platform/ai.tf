# The AI Gateway in front of the text agent's model calls (agent-orchestrator; docs/SECURITY.md,
# "AI"; D-060). Workers reach it through their AI binding, which needs no token.

resource "cloudflare_ai_gateway" "agent" {
  account_id = var.cloudflare_account_id
  id         = "heydovo-${var.environment}"

  # Cloudflare requires authentication on new gateways, and it cannot be turned off again.
  authentication = true

  # Never cache: a cached answer could reach another person (docs/SECURITY.md).
  cache_ttl                  = 0
  cache_invalidate_on_update = false

  # Logs kept for review (docs/ALGORITHMS.md §22); their 12-month deletion is the agent's
  # retention job, since the gateway can limit logs by count only (infra/CLAUDE.md).
  collect_logs = true

  # No request-count limit here yet: the per-user limits come with the agent (step 13), set from
  # measured traffic. The money cap is the spend limit below.
  rate_limiting_interval = 0
  rate_limiting_limit    = 0

  # D-060: $50 a month in total for staging. The window is in seconds (30 days); were the unit
  # longer, the same cap would only cover a longer time, never a smaller amount.
  spend_limits = {
    enabled = true
    rules = [{
      id         = "monthly-total"
      enabled    = true
      limit_type = "cost"
      limit      = var.ai_monthly_limit_usd
      window     = 2592000
      technique  = "fixed"
    }]
  }
}
