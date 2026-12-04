import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { OrderSummary } from "../src/components/OrderSummary";
import { StatusTimeline } from "../src/components/StatusTimeline";
import { CodeField, PinField, StateScreen } from "../src/components/ui";
import { MESSAGES } from "../src/lib/i18n";

const en = MESSAGES.en;
const fr = MESSAGES.fr;
const noop = () => undefined;

function input(html: string): string {
  const m = /<input[^>]*>/.exec(html);
  if (m === null) throw new Error("no input");
  return m[0];
}

describe("PinField", () => {
  const html = renderToStaticMarkup(
    <PinField id="pin" label={en.pinLabel} hint={en.pinHint} onChange={noop} />,
  );
  const tag = input(html);

  it("is a masked numeric field with no autofill, labelled for screen readers", () => {
    expect(tag).toContain('type="password"');
    expect(tag).toContain('inputMode="numeric"');
    expect(tag).toContain('autoComplete="off"');
    expect(tag).toContain('maxLength="6"');
    expect(html).toContain(">PIN<");
    expect(html).toContain("4 to 6 digits.");
  });

  it("is uncontrolled, so React never mirrors the PIN into a value attribute", () => {
    expect(tag).not.toContain("value=");
  });
});

describe("CodeField", () => {
  it("lets the phone fill the texted code (one-time-code) and is numeric", () => {
    const tag = input(
      renderToStaticMarkup(<CodeField id="otp" label={en.otpLabel} onChange={noop} />),
    );
    expect(tag).toContain('autoComplete="one-time-code"');
    expect(tag).toContain('inputMode="numeric"');
    expect(tag).toContain('maxLength="6"');
  });
});

describe("StateScreen", () => {
  it("is a titled region with its message", () => {
    const html = renderToStaticMarkup(
      <StateScreen title={en.expiredTitle} body={en.expiredBody} />,
    );
    expect(html).toContain("<h1");
    expect(html).toContain(en.expiredTitle);
  });
});

const STATUS = {
  refType: "order",
  refId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
  ref: "D4821",
  status: "READY_FOR_PICKUP",
  vendorName:
    "Épicerie Fine Aleksandra Wiśniewska-Kowalczyk & Fils, Marché Jean-Talon (Petite-Patrie)",
  fulfilment: "pickup",
  lines: Array.from({ length: 50 }, (_, i) => ({
    productId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
    name:
      i === 0
        ? "Fromage à pâte molle et à croûte fleurie au lait cru, affiné 60 jours"
        : `Item ${String(i)}`,
    qty: i === 1 ? 99 : 1,
    unitPriceCents: i === 2 ? 1 : 250,
  })),
  totals: {
    itemsSubtotalCents: 99_999_00,
    itemsTaxCents: 0,
    feesTaxCents: 33,
    taxCents: 33,
    deliveryFeeCents: 0,
    serviceFeeCents: 250,
    totalCents: 99_999_00 + 33 + 250,
  },
  timeline: [
    { status: "CONFIRMED", at: "2026-12-03T15:00:00Z" },
    { status: "READY_FOR_PICKUP", at: "2026-12-03T15:40:00Z" },
  ],
  // Not in the contract: a test that a field like this is never shown, whatever arrives.
  pickupCode: "K7Q2",
} as const;

describe("OrderSummary", () => {
  const html = renderToStaticMarkup(<OrderSummary status={STATUS as never} t={en} locale="en" />);

  it("shows the store, every line and totals from integer cents, never truncating an amount", () => {
    expect(html).toContain("Wiśniewska-Kowalczyk");
    expect(html).toContain("Fromage à pâte molle");
    expect(html).toContain("$99,999.00");
    expect(html).toContain("$0.01");
    expect(html).toContain("$2.50");
    expect(html).toContain("$100,001.83");
    expect(html.match(/<li/g)?.length).toBe(50);
  });

  it("says pickup and shows no delivery line for a pickup order", () => {
    expect(html).toContain("Pickup");
    expect(html).not.toContain(">Delivery<");
  });

  it("formats French amounts", () => {
    const frHtml = renderToStaticMarkup(
      <OrderSummary status={STATUS as never} t={fr} locale="fr" />,
    );
    expect(frHtml).toContain("2,50 $");
  });

  it("works without lines or totals (a booking before its quote)", () => {
    const html2 = renderToStaticMarkup(
      <OrderSummary
        status={{ ...STATUS, lines: undefined, totals: undefined } as never}
        t={en}
        locale="en"
      />,
    );
    expect(html2).toContain("D4821");
  });
});

describe("StatusTimeline", () => {
  it("lists each status in order, the current one marked, and never a pickup code", () => {
    const html = renderToStaticMarkup(
      <StatusTimeline status={STATUS as never} t={en} locale="en" />,
    );
    expect(html).toContain("Confirmed");
    expect(html).toContain("Ready for pickup");
    expect(html).toContain('aria-current="step"');
    expect(html).not.toContain("K7Q2");
  });

  it("says there are no updates yet for an empty timeline", () => {
    const html = renderToStaticMarkup(
      <StatusTimeline status={{ ...STATUS, timeline: [] }} t={en} locale="en" />,
    );
    expect(html).toContain(en.trackEmpty);
  });
});
