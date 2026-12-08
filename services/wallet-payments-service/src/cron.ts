import type { Logger } from "./lib/logger";

/** What the every-minute cron runs besides the outbox publisher (src/handlers.ts). */
export interface MinuteJobs {
  sweepLinks(correlationId: string): Promise<unknown>;
  alertLapsingHolds(correlationId: string, at: number): Promise<unknown>;
}

const errorType = (error: unknown) => (error instanceof Error ? error.name : typeof error);

/**
 * The every-minute jobs, each on its own so one failing never stops the next (src/index.ts runs
 * the outbox publisher after them, whatever happened): the sweep of expired links on our pay page
 * (D-152; a failure a warning, the next minute retries), then the lapse alert (D-165) at the cron's
 * scheduled time, not the clock once the sweep is done, so its once-an-hour and once-a-day minutes
 * hold (review L1). The backstop failing is an error for ops (review M2). `jobs` is built inside
 * each step: a configuration missing is logged, never thrown.
 */
export async function everyMinute(
  jobs: () => MinuteJobs,
  scheduledTime: number,
  correlationId: string,
  log: Logger,
): Promise<void> {
  try {
    await jobs().sweepLinks(correlationId);
  } catch (error) {
    log.warn("link_sweep_failed", { errorType: errorType(error) });
  }
  try {
    await jobs().alertLapsingHolds(correlationId, scheduledTime);
  } catch (error) {
    log.error("lapse_alert_failed", { errorType: errorType(error) });
  }
}
