import type { Alert, Alerter } from "./alerts";
import type { Logger } from "./lib/logger";
import { DAY_MS, HOUR_MS, LIMITS } from "./limits";
import { calendar, MONTHLY_BUDGET } from "./relay";
import type { DriftState } from "./settings";
import type { Store } from "./store";

/**
 * The runaway watch: on the minute cron, every 5 minutes (src/index.ts), it counts what this
 * service already stores and writes one alert for ops-monitor to email (src/alerts.ts) when a
 * limit of src/limits.ts is passed. It only tells: nothing here stops a text or a model call.
 * - **Texts** (`messaging.outbound_messages`, by its `created_at` index): the last hour's, in all
 *   and the most to one number; the last 24 hours' most to one number, of every kind, so a slow
 *   loop shows too, and whether the daily stop (src/outbound.ts) stopped any in the last hour.
 *   Texts we refused or stopped never went out and are not counted.
 * - **The model.** The database keeps totals per UTC day only (`relay_usage`, `relay_spend`), so
 *   each run keeps a snapshot of them in OPS_KV (`messaging-gateway:model_use`, this job its only
 *   writer) and compares with the oldest one of the last hour. That is 55 to 60 minutes back, or
 *   less after a start, so it never counts more than an hour's; with none there is nothing to
 *   compare and nobody is told. Yesterday's totals are read too, for the change of day. A turn is a
 *   customer message; a loop repeating one message's key adds none, but its spend shows.
 * - **The month's model budget** at 50% and 80%, reported and estimated spend together; past both,
 *   only the higher one.
 * - **One email per kind per window** (an hour; a day for one number's day; a month for the
 *   budget): a marker with the time is written to OPS_KV before the alert, so when it cannot be
 *   written nothing is told, and the alert can never loop. When the alert itself cannot be written
 *   the marker goes again and the next run retries.
 * Each part fails on its own (`watch_failed`) and nothing is ever thrown. No number, name or text
 * in an alert, a marker or a log: kinds and counts only.
 */

/** The model's totals for one UTC day (YYYY-MM-DD): turns, and reported + estimated spend. */
export interface DayUse {
  day: string;
  turns: number;
  microUsd: number;
}

export interface ModelUseStore {
  /** Every day's totals from `fromDay` on. */
  modelUse(fromDay: string): Promise<DayUse[]>;
  /** Reported + estimated spend of the days from `monthStart` to before `nextMonth`, micro-USD. */
  monthSpend(monthStart: string, nextMonth: string): Promise<number>;
}

export interface WatchDeps {
  store: Store;
  model: ModelUseStore;
  /** OPS_KV. */
  state: DriftState;
  alert: Alerter;
  now: () => number;
  log: Logger;
}

const USE_KEY = "messaging-gateway:model_use";
const MARKER_PREFIX = "messaging-gateway:runaway_alerted:";
/** A run a few seconds late still finds the snapshot of an hour ago. */
const LATE_MS = 60 * 1000;
const MONTH_MS = 32 * DAY_MS;

async function told(deps: WatchDeps, key: string, windowMs: number): Promise<boolean> {
  const at = Date.parse((await deps.state.get(`${MARKER_PREFIX}${key}`)) ?? "");
  return deps.now() - at < windowMs;
}

/** Writes the alert unless this key was told less than `windowMs` ago. */
async function tell(deps: WatchDeps, key: string, windowMs: number, alert: Alert): Promise<void> {
  if (await told(deps, key, windowMs)) return;
  const marker = `${MARKER_PREFIX}${key}`;
  const at = new Date(deps.now()).toISOString();
  await deps.state.put(marker, at, Math.ceil(windowMs / 1000) + 3600);
  deps.log.warn("runaway", { ...alert });
  if (!(await deps.alert(alert))) await deps.state.delete(marker);
}

async function watchTexts(deps: WatchDeps): Promise<void> {
  const now = deps.now();
  const [hour, day] = await deps.store.tx(async (tx) => [
    await tx.sendCounts(new Date(now - HOUR_MS)),
    await tx.sendCounts(new Date(now - DAY_MS)),
  ]);
  if (hour.total > LIMITS.textsPerHour) {
    const kind = "too_many_texts";
    await tell(deps, kind, HOUR_MS, { kind, count: hour.total, limit: LIMITS.textsPerHour });
  }
  if (hour.most > LIMITS.textsPerNumberPerHour) {
    const kind = "too_many_texts_one_number";
    const limit = LIMITS.textsPerNumberPerHour;
    await tell(deps, kind, HOUR_MS, { kind, count: hour.most, limit });
  }
  // A stop has a marker of its own: the milder email that day never hides it.
  const kind = "daily_texts_one_number";
  const daily = { kind, count: day.most, limit: LIMITS.textsPerNumberPerDay } as const;
  if (hour.stopped > 0) {
    await tell(deps, `${kind}:stopped`, DAY_MS, { ...daily, stopped: true });
  } else if (
    day.most > LIMITS.textsPerNumberPerDay &&
    !(await told(deps, `${kind}:stopped`, DAY_MS))
  ) {
    await tell(deps, kind, DAY_MS, { ...daily, stopped: false });
  }
}

interface Snapshot extends DayUse {
  at: number;
}

const isCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

/** The kept snapshots; anything unreadable counts as none. */
function readSnapshots(text: string | null): Snapshot[] {
  let value: unknown;
  try {
    value = JSON.parse(text ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(value)) return [];
  return (value as (Partial<Snapshot> | null)[]).filter(
    (s): s is Snapshot =>
      typeof s === "object" &&
      s !== null &&
      isCount(s.at) &&
      typeof s.day === "string" &&
      isCount(s.turns) &&
      isCount(s.microUsd),
  );
}

async function watchModel(deps: WatchDeps): Promise<void> {
  const now = deps.now();
  const today = calendar(now).day;
  const yesterday = calendar(now - DAY_MS).day;
  const days = await deps.model.modelUse(yesterday);
  const totals = (day: string): DayUse =>
    days.find((d) => d.day === day) ?? { day, turns: 0, microUsd: 0 };
  const current = totals(today);

  const kept = readSnapshots(await deps.state.get(USE_KEY)).filter(
    (s) => s.at <= now && now - s.at <= HOUR_MS + LATE_MS,
  );
  const snapshots = [...kept, { at: now, ...current }];
  await deps.state.put(USE_KEY, JSON.stringify(snapshots), (2 * HOUR_MS) / 1000);
  const from = kept.reduce<Snapshot | undefined>(
    (oldest, s) => (oldest === undefined || s.at < oldest.at ? s : oldest),
    undefined,
  );
  if (from === undefined) return;

  // Since `from`: the rest of its own day, plus today when that was yesterday. Never negative: an
  // erased number takes its turns out of the day's total.
  const since = (field: "turns" | "microUsd") =>
    Math.max(0, totals(from.day)[field] - from[field]) + (from.day === today ? 0 : current[field]);
  const turns = since("turns");
  if (turns > LIMITS.modelTurnsPerHour) {
    const kind = "too_many_model_turns";
    await tell(deps, kind, HOUR_MS, { kind, count: turns, limit: LIMITS.modelTurnsPerHour });
  }
  const spent = since("microUsd");
  if (spent > LIMITS.modelSpendPerHourMicroUsd) {
    const kind = "model_spend_fast";
    const cents = (microUsd: number) => Math.round(microUsd / 10_000);
    const limit = cents(LIMITS.modelSpendPerHourMicroUsd);
    await tell(deps, kind, HOUR_MS, { kind, count: cents(spent), limit });
  }
}

async function watchBudget(deps: WatchDeps): Promise<void> {
  const { month, monthStart, nextMonth } = calendar(deps.now());
  const spent = await deps.model.monthSpend(monthStart, nextMonth);
  const percent = LIMITS.modelBudgetPercents.find((p) => spent * 100 >= MONTHLY_BUDGET * p);
  if (percent === undefined) return;
  const kind = "model_budget";
  await tell(deps, `${kind}:${month}:${String(percent)}`, MONTH_MS, { kind, percent });
}

export async function runWatch(deps: WatchDeps): Promise<void> {
  const parts = [
    ["sends", watchTexts],
    ["model", watchModel],
    ["budget", watchBudget],
  ] as const;
  for (const [part, watch] of parts) {
    try {
      await watch(deps);
    } catch (error) {
      deps.log.error("watch_failed", { part, errorType: (error as Error).name });
    }
  }
}
