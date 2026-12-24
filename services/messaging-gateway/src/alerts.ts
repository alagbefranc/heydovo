import { uuidv7 } from "./lib/ids";
import type { Logger } from "./lib/logger";

/**
 * Alerts for the owner (D-118 item 2): this service writes one record per event in ops-monitor's KV
 * (`OPS_KV`, heydovo-<env>-ops), and ops-monitor emails each once on its 5-minute run
 * (infra/workers/ops-monitor src/checks.ts `sendAlerts`), then marks it sent. No new email sender.
 * A record names the kind, a reason or setting names, and the time: never a phone number, a key,
 * a URL or message text.
 * - `kill_switch_on`: the persisted kill switch was just set (`global_ceiling`, src/relay.ts;
 *   `webhook_changed`, `number_moved` or `profile_unreadable`, src/settings.ts), or found on with
 *   no alert written for it (`unknown`: the earlier write failed; src/settings.ts writes it on the
 *   next 5-minute run);
 * - `drift_reapplied`: Telnyx settings had drifted and were put back, verified;
 * - `reapply_failed`: they could not be put back or verified, or are gone from Telnyx (404); with
 *   `unread: true`, they only could not be read, 3 checks in a row (nothing was found wrong);
 * - `not_converging`: put back 3 times that UTC day and changed again; no more writes that day.
 * - The runaway watch (src/watch.ts, limits in src/limits.ts), each with whole numbers only:
 *   `too_many_texts` and `too_many_texts_one_number` (the last hour), `daily_texts_one_number`
 *   (24 hours; `stopped`: Dovo stopped answering a number), `too_many_model_turns` and
 *   `model_spend_fast` (the last hour; the spend in US cents), `model_budget` (50 or 80 percent of
 *   the month's).
 * - `erasure_gave_up` (src/privacy.ts): a closed account's messages could not be erased on any of
 *   the queue's deliveries; `eventId` is the `user.closed` event's own random id, to find it in the
 *   dead-letter queue. Told once per event: the event's id names the record, so a second one replaces
 *   the first, or meets ops-monitor's sent marker (30 days).
 */

/** The key prefix ops-monitor lists; keys are `alert:messaging-gateway:<id>`, a new uuid unless given. */
export const ALERT_PREFIX = "alert:";
/** Set once a kill-switch alert is written; removed when the switch is found off. */
export const KILL_ALERTED_KEY = "messaging-gateway:kill_switch_alerted";
/** An unsent record is dropped by KV after 30 days (the weekly all-clear shows the monitor runs). */
const TTL_SECONDS = 30 * 86_400;

export type KillReason =
  "global_ceiling" | "webhook_changed" | "number_moved" | "profile_unreadable" | "unknown";

export type Alert =
  | { kind: "kill_switch_on"; reason: KillReason }
  | { kind: "drift_reapplied" | "not_converging"; settings: string[] }
  | { kind: "reapply_failed"; settings: string[]; unread?: true }
  | {
      kind:
        | "too_many_texts"
        | "too_many_texts_one_number"
        | "too_many_model_turns"
        | "model_spend_fast";
      count: number;
      limit: number;
    }
  | { kind: "daily_texts_one_number"; count: number; limit: number; stopped: boolean }
  | { kind: "model_budget"; percent: number }
  | { kind: "erasure_gave_up"; eventId?: string };

/** True when the record was written. With an `id`, at most one email for that id. */
export type Alerter = (alert: Alert, id?: string) => Promise<boolean>;

/** Writes the record; a KV failure is logged (`alert_write_failed`) and reported, never thrown. */
export function kvAlerter(kv: KVNamespace, now: () => number, log: Logger): Alerter {
  return async (alert, id) => {
    const at = now();
    try {
      await kv.put(
        `${ALERT_PREFIX}messaging-gateway:${id ?? uuidv7(at)}`,
        JSON.stringify({ source: "messaging-gateway", ...alert, at: new Date(at).toISOString() }),
        { expirationTtl: TTL_SECONDS },
      );
    } catch (error) {
      log.error("alert_write_failed", { kind: alert.kind, errorType: (error as Error).name });
      return false;
    }
    if (alert.kind === "kill_switch_on") {
      // A failure here only means the next 5-minute run writes one more ("unknown") alert.
      await kv.put(KILL_ALERTED_KEY, new Date(at).toISOString()).catch(() => undefined);
    }
    return true;
  };
}
