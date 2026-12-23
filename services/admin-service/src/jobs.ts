import { SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { reportOverdue } from "./reviews";
import { publishSettings } from "./settings";

const DAY = 86_400_000;
/** Keyed answers, event ids and endings: longer than any retry or dead-letter queue keeps a message. */
const KEEP_DAYS = 30;

/** Every 15 minutes: items past their deadline, and a settings cache that missed a change. */
export async function runSweep(deps: Deps, correlationId: string): Promise<void> {
  const log = deps.logger(correlationId);
  const [overdue, settings] = await Promise.allSettled([
    reportOverdue(deps, log),
    publishSettings(deps, log),
  ]);
  if (overdue.status === "rejected") throw overdue.reason;
  if (settings.status === "rejected") throw settings.reason;
}

export async function runDaily(deps: Deps, correlationId: string): Promise<void> {
  const purged = await deps.store.tx(
    SYSTEM,
    async (tx) => ({
      keyed: await tx.purgeKeyed(new Date(deps.now() - KEEP_DAYS * DAY)),
      endings: await tx.purgeEndings(new Date(deps.now() - KEEP_DAYS * DAY)),
      events: await tx.pruneEvents(KEEP_DAYS * DAY),
    }),
    "write",
  );
  deps.logger(correlationId).info("daily_purge", purged);
}
