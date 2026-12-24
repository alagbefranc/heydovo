import type { Deps } from "./deps";
import type { Logger } from "./lib/logger";
import { ProviderRefusal } from "./provider";
import type { ProviderDelivery } from "./provider";
import { touchedAt } from "./store";
import type { DeliveryRow } from "./store";
import { applyStatus } from "./webhook";

/**
 * Staging's poll (D-151 item 2; on only where src/staging.ts says, never in production). Every
 * minute, for deliveries not finished (created, assigned or picked up) and booked within the last
 * POLL_WINDOW_MS, at most POLL_LIMIT a run, Uber's Get Delivery is asked outside any transaction,
 * then the answer goes through the webhook's own path (`applyStatus`: the row read again with its
 * lock, recorded once under `poll_<delivery>_<status>`, forward only, its event in the same
 * transaction), so the poll and the webhook can both run and each move is published once.
 * Every delivery gets its turn: the one changed or asked longest ago comes first, and asking moves
 * it to the back (`updated_at`) before Uber answers, so one that never moves, or that Uber cannot
 * answer for, holds nothing up. With n deliveries in the window each is asked every n / POLL_LIMIT
 * minutes, rounded up. Through the adapter's token keeper and breaker: when Uber cannot be asked at
 * all (`not_sent`: no token, rate limited, the breaker open) the run stops; any other failure skips
 * that delivery until its next turn. Logs counts only. A reassigned courier is the webhook's to
 * report (the poll records each status once).
 */

export const POLL_WINDOW_MS = 6 * 3_600_000;
/**
 * At most 14,400 questions a day (10 x 1,440 minutes), however many deliveries wait. Uber's test app
 * allows 200 requests in 10 minutes for the whole app (Uber's FAQ, read 2026-12-24), shared with
 * staging's quotes and bookings and with CI's real tests: the poll takes half of that at most.
 */
export const POLL_LIMIT = 10;

/** Takes a listed delivery's turn; false when it changed since (heard of, or another run's). */
async function takeTurn(deps: Deps, listed: DeliveryRow): Promise<boolean> {
  return deps.store.tx(async (tx) => {
    const row = await tx.delivery(listed.id, true);
    if (row?.updatedAt.getTime() !== listed.updatedAt.getTime()) return false;
    row.updatedAt = touchedAt(row, deps.now());
    await tx.saveDelivery(row);
    return true;
  }, "write");
}

export async function pollDeliveries(
  deps: Deps,
  log: Logger,
  correlationId: string,
): Promise<void> {
  const rows = await deps.store.tx((tx) =>
    tx.deliveriesToPoll(new Date(deps.now() - POLL_WINDOW_MS), POLL_LIMIT),
  );
  let asked = 0;
  let advanced = 0;
  let failed = 0;
  const failure = (provider: string, error: unknown) => {
    failed += 1;
    log.warn("delivery_poll_failed", {
      provider,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  };
  for (const listed of rows) {
    const provider = deps.providers[listed.provider];
    const providerDeliveryId = listed.providerDeliveryId;
    if (provider === undefined || providerDeliveryId === undefined) continue;
    let atProvider: ProviderDelivery;
    try {
      if (!(await takeTurn(deps, listed))) continue;
      asked += 1;
      atProvider = await provider.get(providerDeliveryId);
    } catch (error) {
      failure(listed.provider, error);
      if (error instanceof ProviderRefusal && error.kind === "not_sent") break;
      continue;
    }
    if (atProvider.providerDeliveryId !== providerDeliveryId) {
      failed += 1;
      continue;
    }
    try {
      const moved = await deps.store.tx(async (tx) => {
        const locked = await tx.deliveryByProviderId(listed.provider, providerDeliveryId);
        if (locked === undefined) return false;
        return applyStatus(
          deps,
          tx,
          locked,
          {
            eventId: `poll_${listed.id}_${atProvider.status}`,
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
      failure(listed.provider, error);
    }
  }
  if (rows.length > 0) {
    log.info("deliveries_polled", { polled: asked, advanced, failed });
  }
}
