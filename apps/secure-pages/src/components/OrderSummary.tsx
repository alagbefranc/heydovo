import type { Locale } from "@heydovo/contracts";
import type { ReactNode } from "react";

import type { Output } from "../lib/api";
import { formatCad } from "../lib/flow";
import { type Messages, fill } from "../lib/i18n";

export type OrderStatusView = Output<"getStatus">;

/**
 * The order as order-booking states it (never from the conversation): store, lines and totals,
 * all from integer cents. Unboxed hairline rows (Trustly reference); amounts use tabular figures
 * and are never truncated; long names wrap.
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
  return (
    <section className="sp-summary" aria-labelledby="sp-summary-title">
      <h2 id="sp-summary-title" className="sp-summary__title">
        {fill(t.summaryRef, { ref: status.ref })}
      </h2>
      <p className="sp-summary__store">
        {fill(t.summaryFrom, { store: status.vendorName })}
        {pickup ? <span className="sp-summary__mode"> · {t.summaryPickup}</span> : null}
      </p>
      {status.lines === undefined || status.lines.length === 0 ? null : (
        <ul className="sp-lines">
          {status.lines.map((line, i) => (
            <li key={`${line.productId}-${String(i)}`} className="sp-row">
              <span className="sp-row__label">
                <span className="sp-row__qty">{fill(t.summaryQty, { qty: String(line.qty) })}</span>{" "}
                {line.name}
              </span>
              <span className="sp-row__amount">{money(line.unitPriceCents * line.qty)}</span>
            </li>
          ))}
        </ul>
      )}
      {totals === undefined ? null : (
        <dl className="sp-totals">
          <div className="sp-row">
            <dt>{t.summarySubtotal}</dt>
            <dd className="sp-row__amount">{money(totals.itemsSubtotalCents)}</dd>
          </div>
          {pickup ? null : (
            <div className="sp-row">
              <dt>{t.summaryDelivery}</dt>
              <dd className="sp-row__amount">{money(totals.deliveryFeeCents)}</dd>
            </div>
          )}
          <div className="sp-row">
            <dt>{t.summaryService}</dt>
            <dd className="sp-row__amount">{money(totals.serviceFeeCents)}</dd>
          </div>
          <div className="sp-row">
            <dt>{t.summaryTax}</dt>
            <dd className="sp-row__amount">{money(totals.taxCents)}</dd>
          </div>
          <div className="sp-row sp-row--total">
            <dt>{t.summaryTotal}</dt>
            <dd className="sp-row__amount">{money(totals.totalCents)}</dd>
          </div>
        </dl>
      )}
    </section>
  );
}
