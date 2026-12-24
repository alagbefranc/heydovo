import { errorType } from "./deps";
import type { Logger } from "./lib/logger";

/** What the every-minute cron runs besides the outbox publisher (src/handlers.ts). */
export interface MinuteJobs {
  sweepLinks(correlationId: string, at: number): Promise<unknown>;
  alertLapsingHolds(correlationId: string, at: number): Promise<unknown>;
}

/**
 * The every-minute jobs, each on its own so one failing never stops the next (src/index.ts runs
 * the outbox publisher after them, whatever happened): the sweep of expired links on our pay page
 * (D-152; a failure a warning, the next minute retries), then the lapse alert (D-165). Both are given
 * the cron's scheduled time, not the clock when they start, so a late link's every 15 minutes
 * (D-243) and the alert's once-an-hour and once-a-day minutes hold (review L1). The backstop failing
 * is an error for ops (review M2). `jobs` is built inside each step: a configuration missing is
 * logged, never thrown.
 */
export async function everyMinute(
  jobs: () => MinuteJobs,
  scheduledTime: number,
  correlationId: string,
  log: Logger,
): Promise<void> {
  try {
    await jobs().sweepLinks(correlationId, scheduledTime);
  } catch (error) {
    log.warn("link_sweep_failed", { errorType: errorType(error) });
  }
  try {
    await jobs().alertLapsingHolds(correlationId, scheduledTime);
  } catch (error) {
    log.error("lapse_alert_failed", { errorType: errorType(error) });
  }
}
