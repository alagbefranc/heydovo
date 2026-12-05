import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";
import { ProviderRefusal } from "./provider";
import type { ProviderDelivery } from "./provider";
import { applyStatus } from "./webhook";

/**
 * Staging's poll (D-151 item 2; on only where src/staging.ts says, never in production). Every
 * minute, for deliveries not finished (created, assigned or picked up) and booked within the last
 * POLL_WINDOW_MS, at most POLL_LIMIT a run (the least recently changed first), Uber's Get Delivery
 * is asked outside any transaction, then the answer goes through the webhook's own path
 * (`applyStatus`: the row read again with its lock, recorded once under `poll_<delivery>_<status>`,
 * forward only, its event in the same transaction), so the poll and the webhook can both run and
 * each move is published once. Through the adapter's token keeper and breaker: when Uber cannot be
 * asked at all (`not_sent`: no token, rate limited, the breaker open) the run stops; any other
 * failure skips that delivery until next minute. Logs counts only. A reassigned courier is the
 * webhook's to report (the poll records each status once).
 */

export const POLL_WINDOW_MS = 6 * 3_600_000;
export const POLL_LIMIT = 20;

export async function pollDeliveries(
  deps: Deps,
  log: Logger,
  correlationId: string,
): Promise<void> {
  const rows = await deps.store.tx((tx) =>
    tx.deliveriesToPoll(new Date(deps.now() - POLL_WINDOW_MS), POLL_LIMIT),
  );
  let advanced = 0;
  let failed = 0;
  for (const row of rows) {
    const provider = deps.providers[row.provider];
    const providerDeliveryId = row.providerDeliveryId;
    if (provider === undefined || providerDeliveryId === undefined) continue;
    let atProvider: ProviderDelivery;
    try {
      atProvider = await provider.get(providerDeliveryId);
    } catch (error) {
      failed += 1;
      log.warn("delivery_poll_failed", {
        provider: row.provider,
        errorType: error instanceof Error ? error.name : typeof error,
      });
      if (error instanceof ProviderRefusal && error.kind === "not_sent") break;
      continue;
    }
    if (atProvider.providerDeliveryId !== providerDeliveryId) {
      failed += 1;
      continue;
    }
    try {
      const moved = await deps.store.tx(async (tx) => {
        const locked = await tx.deliveryByProviderId(row.provider, providerDeliveryId);
        if (locked === undefined) return false;
        return applyStatus(
          deps,
          tx,
          locked,
          {
            eventId: `poll_${row.id}_${atProvider.status}`,
            type: "poll.delivery_status",
            providerStatus: atProvider.status,
            status: atProvider.status,
            etaAt: atProvider.etaAt,
            trackingUrl: atProvider.trackingUrl,
            courierFirstName: atProvider.courierFirstName,
            // Read before the lock: never treated as a reassignment (it may be the older name).
            mayReassign: false,
          },
          correlationId,
        );
      }, "write");
      if (moved) advanced += 1;
    } catch (error) {
      failed += 1;
      log.warn("delivery_poll_failed", {
        provider: row.provider,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  if (rows.length > 0) {
    log.info("deliveries_polled", { polled: rows.length, advanced, failed });
  }
}
