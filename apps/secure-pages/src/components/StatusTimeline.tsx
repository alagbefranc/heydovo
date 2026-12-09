import { EmptyState } from "@astryxdesign/core/EmptyState";
import { Step, Stepper } from "@astryxdesign/core/Stepper";
import type { Locale } from "@heydovo/contracts";
import type { ReactNode } from "react";

import { formatTime } from "../lib/flow";
import type { MessageKey, Messages } from "../lib/i18n";
import { milestones } from "../lib/milestones";
import type { OrderStatusView } from "./OrderSummary";

/**
 * The tracking timeline, an Astryx vertical Stepper drawn in ink (secure.css `.sp-timeline`): the
 * four customer steps (src/lib/milestones.ts), each with the time it was reached; a finished order
 * shows every step ticked; an order that stopped shows the steps it reached, then how it ended. It
 * reads only `status`, `fulfilment` and `timeline[]`: whatever else arrives (never a pickup code,
 * which the contract does not carry) is not shown.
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
  const m = milestones(status);
  if (m.current === -1 && m.ended === undefined)
    return <EmptyState title={t.trackEmpty} headingLevel={2} isCompact className="sp-empty" />;
  const rows: { id: string; label: string; at: string | undefined; error: boolean }[] = (
    m.ended === undefined ? m.steps : m.steps.slice(0, m.current + 1)
  ).map((s) => ({
    id: s.key,
    label: t[`trackStep_${s.key}` as MessageKey],
    at: s.at,
    error: false,
  }));
  if (m.ended !== undefined) {
    rows.push({
      id: "ended",
      label: t[`status_${m.ended.status}` as MessageKey],
      at: m.ended.at,
      error: true,
    });
  }
  // Past the last row when it finished or stopped: Astryx draws the error mark only on a step
  // that is not the current one, and nothing is "current" any more.
  const active = m.finished || m.ended !== undefined ? rows.length : m.current;
  return (
    <Stepper
      activeStep={active}
      orientation="vertical"
      label={t.trackTimeline}
      className="sp-timeline"
    >
      {rows.map((row, i) => (
        <Step
          key={row.id}
          step={i}
          label={row.label}
          {...(row.at === undefined ? {} : { description: formatTime(row.at, locale) })}
          {...(row.error ? { status: "error" as const } : {})}
        />
      ))}
    </Stepper>
  );
}
