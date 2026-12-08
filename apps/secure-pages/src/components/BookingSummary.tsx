import { Divider } from "@astryxdesign/core/Divider";
import type { Locale } from "@heydovo/contracts";
import type { ReactNode } from "react";

import { formatSlot } from "../lib/booking";
import { formatCad } from "../lib/flow";
import { fill, type Messages } from "../lib/i18n";
import type { OrderStatusView } from "./OrderSummary";

/** Label and amount rows, then a divider and the last row in bold (the order summary's markup). */
export function Rows({
  rows,
  total,
}: {
  rows: readonly (readonly [string, string])[];
  total?: readonly [string, string];
}): ReactNode {
  return (
    <div className="sp-fees">
      <dl className="sp-fees__list">
        {rows.map(([label, value]) => (
          <div key={label} className="sp-fee">
            <dt>{label}</dt>
            <dd className="sp-amount">{value}</dd>
          </div>
        ))}
      </dl>
      {total === undefined ? null : (
        <>
          <Divider />
          <dl className="sp-fees__list">
            <div className="sp-fee sp-fee--total">
              <dt>{total[0]}</dt>
              <dd className="sp-amount">{total[1]}</dd>
            </div>
          </dl>
        </>
      )}
    </div>
  );
}

/**
 * A booking as getStatus gives it (the tracking page, the late cancel): the service, the pro and
 * the slot as label rows (Refero: Fresha's appointment details, 7a22416a…), then its price. Never
 * the address, notes or photos (getStatus does not carry them). Without the booking's details
 * (an older answer) only the pro is shown.
 */
export function BookingSummary({
  status,
  t,
  locale,
}: {
  status: OrderStatusView;
  t: Messages;
  locale: Locale;
}): ReactNode {
  const money = (cents: number) => formatCad(cents, locale);
  const b = status.booking;
  const details: [string, string][] =
    b === undefined
      ? [[t.bookingPro, status.vendorName]]
      : [
          [t.bookingService, b.serviceName],
          [t.bookingPro, status.vendorName],
          [t.bookingWhen, formatSlot(b.slotStart, b.slotEnd, locale)],
        ];
  // An approved final price is what is charged, not the call-out (review M3).
  const totals = b?.finalQuote?.state === "approved" ? b.finalQuote.totals : status.totals;
  return (
    <section className="sp-summary" aria-label={fill(t.bookingKicker, { ref: status.ref })}>
      <dl className="sp-details">
        {details.map(([label, value]) => (
          <div key={label} className="sp-detail">
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      {totals === undefined ? null : (
        <Rows
          rows={[
            [t.bookingPrice, money(totals.itemsSubtotalCents)],
            [t.summaryService, money(totals.serviceFeeCents)],
            [t.summaryTax, money(totals.taxCents)],
          ]}
          total={[t.summaryTotal, money(totals.totalCents)]}
        />
      )}
    </section>
  );
}
