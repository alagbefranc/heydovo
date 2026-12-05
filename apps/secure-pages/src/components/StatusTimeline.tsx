import { Step, Stepper } from "@astryxdesign/core/Stepper";
import type { Locale } from "@heydovo/contracts";
import type { ReactNode } from "react";

import { formatTime } from "../lib/flow";
import type { MessageKey, Messages } from "../lib/i18n";
import type { OrderStatusView } from "./OrderSummary";

/**
 * The tracking timeline, an Astryx vertical Stepper: each status the order passed, oldest first,
 * the latest the active step. It reads only `timeline[].status` and `.at`: whatever else arrives
 * (never a pickup code, which the contract does not carry) is not shown.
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
    <Stepper
      activeStep={entries.length - 1}
      orientation="vertical"
      label={t.trackTimeline}
      className="sp-timeline"
    >
      {entries.map((entry, i) => (
        <Step
          key={`${entry.status}-${entry.at}`}
          step={i}
          label={t[`status_${entry.status}` as MessageKey]}
          description={formatTime(entry.at, locale)}
        />
      ))}
    </Stepper>
  );
}
