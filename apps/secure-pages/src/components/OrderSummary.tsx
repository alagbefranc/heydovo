import { Divider } from "@astryxdesign/core/Divider";
import { List, ListItem } from "@astryxdesign/core/List";
import { Text } from "@astryxdesign/core/Text";
import type { Locale } from "@heydovo/contracts";
import type { ReactNode } from "react";

import type { Output } from "../lib/api";
import { formatCad } from "../lib/flow";
import { type Messages, fill } from "../lib/i18n";

export type OrderStatusView = Output<"getStatus">;

/**
 * The order as order-booking states it (never from the conversation): store, lines and totals,
 * all from integer cents. The lines are an Astryx List, the fees plain rows, a Divider, then the
 * total; amounts use tabular figures and are never truncated; long names wrap.
 */
export function OrderSummary({
  status,
  t,
  locale,
}: {
  status: OrderStatusView;
  t: Messages;
  locale: Locale;
}): ReactNode {
  const money = (cents: number) => formatCad(cents, locale);
  const totals = status.totals;
  const pickup = status.fulfilment === "pickup";
  const fees: [string, number][] =
    totals === undefined
      ? []
      : [
          [t.summarySubtotal, totals.itemsSubtotalCents],
          ...(pickup ? [] : ([[t.summaryDelivery, totals.deliveryFeeCents]] as [string, number][])),
          [t.summaryService, totals.serviceFeeCents],
          [t.summaryTax, totals.taxCents],
        ];
  return (
    <section className="sp-summary" aria-labelledby="sp-summary-title">
      <div className="sp-summary__head">
        <h2 id="sp-summary-title" className="sp-summary__store">
          {fill(t.summaryFrom, { store: status.vendorName })}
        </h2>
        <Text as="p" color="secondary" className="sp-summary__meta">
          {fill(t.summaryRef, { ref: status.ref })}
          {pickup ? ` · ${t.summaryPickup}` : null}
        </Text>
      </div>
      {status.lines === undefined || status.lines.length === 0 ? null : (
        // No picture per line: order lines carry no image yet. The vendor's product photo (an
        // Astryx Thumbnail as startContent) comes with a future getStatus contract change.
        <List density="balanced" edge="flush" className="sp-lines">
          {status.lines.map((line, i) => (
            <ListItem
              key={`${line.productId}-${String(i)}`}
              className="sp-line"
              label={
                <span className="sp-line__label">
                  <span className="sp-line__qty">
                    {fill(t.summaryQty, { qty: String(line.qty) })}
                  </span>{" "}
                  {line.name}
                </span>
              }
              endContent={
                <Text hasTabularNumbers weight="medium" className="sp-amount">
                  {money(line.unitPriceCents * line.qty)}
                </Text>
              }
            />
          ))}
        </List>
      )}
      {totals === undefined ? null : (
        <div className="sp-fees">
          <dl className="sp-fees__list">
            {fees.map(([label, cents]) => (
              <div key={label} className="sp-fee">
                <dt>{label}</dt>
                <dd className="sp-amount">{money(cents)}</dd>
              </div>
            ))}
          </dl>
          <Divider />
          <dl className="sp-fees__list">
            <div className="sp-fee sp-fee--total">
              <dt>{t.summaryTotal}</dt>
              <dd className="sp-amount">{money(totals.totalCents)}</dd>
            </div>
          </dl>
        </div>
      )}
    </section>
  );
}
