import type { Locale } from "@heydovo/contracts";
import type { ReactNode } from "react";

import { formatTime } from "../lib/flow";
import type { MessageKey, Messages } from "../lib/i18n";
import type { OrderStatusView } from "./OrderSummary";

/**
 * The tracking timeline (PayPal tracking reference, made vertical): each status the order passed,
 * oldest first, the latest marked as the current step. It reads only `timeline[].status` and
 * `.at`: whatever else arrives (never a pickup code, which the contract does not carry) is not
 * shown.
 */
export function StatusTimeline({
  status,
  t,
  locale,
}: {
  status: OrderStatusView;
  t: Messages;
  locale: Locale;
}): ReactNode {
  const entries = status.timeline;
  if (entries.length === 0) return <p className="sp-hint">{t.trackEmpty}</p>;
  return (
    <ol className="sp-timeline" aria-label={t.trackTimeline}>
      {entries.map((entry, i) => {
        const current = i === entries.length - 1;
        const key = `status_${entry.status}` as MessageKey;
        return (
          <li
            key={`${entry.status}-${entry.at}`}
            className={
              current ? "sp-timeline__item sp-timeline__item--current" : "sp-timeline__item"
            }
            aria-current={current ? "step" : undefined}
          >
            <span className="sp-timeline__mark" aria-hidden="true" />
            <span className="sp-timeline__label">{t[key]}</span>
            <time className="sp-timeline__time" dateTime={entry.at}>
              {formatTime(entry.at, locale)}
            </time>
          </li>
        );
      })}
    </ol>
  );
}
