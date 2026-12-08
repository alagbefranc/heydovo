import { render, TEMPLATES } from "@heydovo/contracts";
import type { Locale } from "@heydovo/contracts";

/**
 * Who may be sent what, and when (services/notification-service/CLAUDE.md, Rules; §17):
 * - marketing only with express consent (CASL), and always with `marketing.footer_stop`;
 * - transactional and security messages need no marketing consent and never carry the STOP line;
 * - quiet hours hold back what can wait until they end, in the recipient's time zone; a security
 *   message never waits, nor a new-order alert while the location is open.
 * Opt-outs (STOP) are enforced where texts leave, in messaging-gateway, which refuses
 * non-essential sends to an opted-out number; this service keeps no phone numbers.
 */

export type SendKind = "marketing" | "transactional" | "security" | "vendor_new_order";

export interface QuietHours {
  /** "HH:MM", local time; the window may cross midnight (21:00 to 08:00). */
  start: string;
  end: string;
  timeZone: string;
}

export type Decision =
  | { action: "send"; footer: boolean }
  | { action: "defer"; until: number }
  | { action: "skip"; reason: "no_marketing_consent" };

const minutesOf = (hhmm: string): number => {
  const [h, m] = hhmm.split(":").map(Number);
  return (h ?? 0) * 60 + (m ?? 0);
};

/** The local minutes since midnight at `now` in `timeZone`. */
function localMinutes(now: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(now));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** When the quiet window ends, or undefined when `now` is outside it. */
export function quietUntil(now: number, quiet: QuietHours): number | undefined {
  const local = localMinutes(now, quiet.timeZone);
  const start = minutesOf(quiet.start);
  const end = minutesOf(quiet.end);
  const inside = start <= end ? local >= start && local < end : local >= start || local < end;
  if (!inside) return undefined;
  const wait = (end - local + 1440) % 1440;
  return now - (now % 60_000) + wait * 60_000;
}

export function decideSend(request: {
  kind: SendKind;
  now: number;
  marketingConsent?: boolean | undefined;
  quiet?: QuietHours | undefined;
  locationOpen?: boolean;
}): Decision {
  const { kind, now, quiet } = request;
  if (kind === "marketing" && request.marketingConsent !== true) {
    return { action: "skip", reason: "no_marketing_consent" };
  }
  const urgent =
    kind === "security" || (kind === "vendor_new_order" && request.locationOpen === true);
  const until = urgent || quiet === undefined ? undefined : quietUntil(now, quiet);
  if (until !== undefined) return { action: "defer", until };
  return { action: "send", footer: kind === "marketing" };
}

/** A marketing text with its STOP line (`marketing.footer_stop`, D-039). */
export function withMarketingFooter(text: string, locale: Locale): string {
  return `${text}\n${render(TEMPLATES["marketing.footer_stop"], locale, {}).text}`;
}
