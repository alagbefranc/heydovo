import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import PaidPage from "../src/app/paid/page";
import NotFound from "../src/app/not-found";
import PayCancelledPage from "../src/app/pay-cancelled/page";
import PayReloadPage from "../src/app/pay/page";
import VaultReloadPage from "../src/app/vault/page";
import { BookingSummary } from "../src/components/BookingSummary";
import { OrderSummary } from "../src/components/OrderSummary";
import { FailureScreen } from "../src/components/SecurePage";
import { StatusTimeline } from "../src/components/StatusTimeline";
import {
  ActionBar,
  CodeField,
  LoadingScreen,
  MainButton,
  PinField,
  SKETCHES,
  Screen,
  StateScreen,
} from "../src/components/ui";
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
  const html = renderToStaticMarkup(
    <StateScreen title={en.expiredTitle} body={en.expiredBody} art="hourglass" />,
  );

  it("is a titled region with its message", () => {
    expect(html).toContain("<h1");
    expect(html).toContain(en.expiredTitle);
    expect(html).toContain(en.expiredBody);
  });

  it("shows its sketch, decorative, from this origin under /l/", () => {
    expect(html).toMatch(/<img[^>]*src="\/l\/sketches\/hourglass\.webp"/);
    expect(html).toMatch(/<img[^>]*alt=""/);
    expect(html).toContain("sp-screen--state");
  });

  it("puts its actions in the bottom bar", () => {
    const withAction = renderToStaticMarkup(
      <StateScreen title={en.retryTitle} body={en.retryBody} art="unplugged">
        <MainButton type="button" label={en.tryAgain} />
      </StateScreen>,
    );
    expect(withAction).toMatch(/class="sp-bar"[^>]*>.*Try again/s);
  });
});

describe("the closed Vault (its page off, D-156 owner amendment 2026-12-07, item 4)", () => {
  it.each([
    ["en", en],
    ["fr", fr],
  ] as const)(
    "%s: its title and line with the wallet sketch, and no field or button: no PIN is asked",
    (_locale, t) => {
      const html = renderToStaticMarkup(
        <FailureScreen state="vault_closed" t={t} purpose="vault" />,
      );
      expect(html).toContain(t.vaultClosedTitle.replace(/'/g, "&#x27;"));
      expect(html).toContain(t.vaultClosedBody.replace(/'/g, "&#x27;"));
      expect(html).toMatch(/<img[^>]*src="\/l\/sketches\/wallet\.webp"/);
      expect(html).not.toContain("<input");
      expect(html).not.toContain("<button");
      expect(html).not.toContain("<form");
    },
  );
});

describe("Screen", () => {
  it("shows the kicker, the title as the only h1, the sub line and the sketch beside them", () => {
    const html = renderToStaticMarkup(
      <Screen kicker="Order D4821" title={en.approveTitle} lede={en.approveBody} art="bag">
        <ActionBar>
          <MainButton label="Approve $40.69" />
        </ActionBar>
      </Screen>,
    );
    expect(html.match(/<h1/g)?.length).toBe(1);
    expect(html).toContain("Order D4821");
    expect(html).toContain(en.approveBody);
    expect(html).toContain("sp-hero--art");
    expect(html).toMatch(/src="\/l\/sketches\/bag\.webp"/);
  });

  it("has no sketch when none is given", () => {
    const html = renderToStaticMarkup(<Screen title={en.consentTitle} />);
    expect(html).not.toContain("<img");
  });
});

describe("sketches", () => {
  it.each(SKETCHES)("%s is shipped in public/sketches", (name) => {
    const file = fileURLToPath(new URL(`../public/sketches/${name}.webp`, import.meta.url));
    expect(existsSync(file)).toBe(true);
  });
});

describe("LoadingScreen", () => {
  const html = renderToStaticMarkup(<LoadingScreen label={en.loading} />);

  it("tells screen readers the page is loading", () => {
    expect(html).toContain('role="status"');
    expect(html).toContain(en.loading);
  });

  it("puts no skeleton in the server's HTML (their style attribute breaks the CSP)", () => {
    expect(html).not.toContain("sp-sk");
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

  it("shows no picture per line (order lines carry no image yet)", () => {
    expect(html).not.toContain("<img");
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
  it("shows the four customer steps, the current one marked, and never a pickup code", () => {
    const html = renderToStaticMarkup(
      <StatusTimeline status={STATUS as never} t={en} locale="en" />,
    );
    expect(html).toContain(">Paid<");
    expect(html).toContain(">Ready for pickup<");
    expect(html).toContain(">Picked up<");
    expect(html).not.toContain("Confirmed");
    expect(html).toContain('aria-current="step"');
    expect(html).not.toContain("K7Q2");
  });

  it("says there are no updates yet for an empty timeline", () => {
    const html = renderToStaticMarkup(
      <StatusTimeline
        status={{ ...STATUS, status: "AWAITING_PAYMENT", timeline: [] } as never}
        t={en}
        locale="en"
      />,
    );
    expect(html).toContain(en.trackEmpty);
  });

  it("ticks every step of a delivered order and names how a stopped one ended", () => {
    const done = renderToStaticMarkup(
      <StatusTimeline
        status={
          {
            ...STATUS,
            status: "COMPLETED",
            fulfilment: "delivery",
            timeline: [
              { status: "CONFIRMED", at: "2026-12-03T15:00:00Z" },
              { status: "DELIVERED", at: "2026-12-03T15:40:00Z" },
              { status: "COMPLETED", at: "2026-12-03T15:40:00Z" },
            ],
          } as never
        }
        t={en}
        locale="en"
      />,
    );
    expect(done.match(/data-progress="completed"/g)?.length).toBeGreaterThanOrEqual(4);
    expect(done).not.toContain('aria-current="step"');
    const stopped = renderToStaticMarkup(
      <StatusTimeline
        status={
          {
            ...STATUS,
            status: "CANCELLED",
            fulfilment: "delivery",
            timeline: [
              { status: "CONFIRMED", at: "2026-12-03T15:00:00Z" },
              { status: "CANCELLED", at: "2026-12-03T15:10:00Z" },
            ],
          } as never
        }
        t={en}
        locale="en"
      />,
    );
    expect(stopped).toContain(">Paid<");
    expect(stopped).toContain(">Cancelled<");
    expect(stopped).not.toContain(">Delivered<");
    expect(stopped).toContain('data-color="error"');
    expect(stopped).not.toContain('aria-current="step"');
  });
});

describe("Stripe return pages and not-found", () => {
  it.each([
    ["/l/paid", <PaidPage key="p" />, "paidTitle", "paidBody", "approve"],
    [
      "/l/pay-cancelled",
      <PayCancelledPage key="c" />,
      "payCancelledTitle",
      "payCancelledBody",
      "wallet",
    ],
    // The pay page's token-free address after a reload (D-152 owner amendment): no payment button.
    ["/l/pay", <PayReloadPage key="r" />, "payReloadTitle", "payReloadBody", "wallet"],
    // The Vault's token-free address after a reload while adding a card (D-156): nothing to change.
    ["/l/vault", <VaultReloadPage key="v" />, "vaultReloadTitle", "vaultReloadBody", "wallet"],
    ["not-found", <NotFound key="n" />, "invalidTitle", "invalidBody", "unplugged"],
  ] as const)(
    "%s is a state screen in the app's shell, in both languages, with no style attribute",
    (_p, el, t, b, art) => {
      const html = renderToStaticMarkup(el);
      for (const text of [en[t], en[b], fr[t], fr[b]]) {
        expect(html).toContain(text.replace(/'/g, "&#x27;"));
      }
      // The shell: the header with the wordmark, then the centred state screen with its sketch.
      expect(html).toContain('class="sp-shell"');
      expect(html).toMatch(/<header class="sp-header">(?:(?!<\/header>).)*hd-wordmark/);
      expect(html).toContain('class="sp-screen sp-screen--state"');
      expect(html).toContain(`src="/l/sketches/${art}.webp"`);
      expect(html.match(/<img /g)).toHaveLength(1);
      // English first, then French, each block marked with its language.
      expect(html.indexOf('lang="en-CA"')).toBeGreaterThan(-1);
      expect(html.indexOf('lang="fr-CA"')).toBeGreaterThan(html.indexOf('lang="en-CA"'));
      expect(html).toMatch(/<h1[^>]*>[^<]*<\/h1>/);
      expect(html.match(/<h1/g)).toHaveLength(1);
      expect(html).toMatch(/<h2[^>]*class="[^"]*sp-title--second/);
      // Both languages' legal links in the footer.
      expect(html).toContain('href="https://www.heydovo.com/terms"');
      expect(html).toContain('href="https://www.heydovo.com/fr/terms"');
      expect(html).not.toMatch(/\sstyle="/);
      // A state only: nothing here can start a payment (or anything else).
      expect(html).not.toMatch(/<button|<form/);
    },
  );
});

describe("no inline styles", () => {
  // The CSP (style-src 'self') refuses style attributes in the server's HTML. StatusTimeline
  // (Astryx Stepper) sets custom properties through the style object: it is drawn only in the
  // browser, after getStatus answers, where React sets them through the CSSOM, which the CSP
  // allows (the E2E CSP watch checks it on the track page).
  it.each([
    ["StateScreen", <StateScreen key="s" title="t" body="b" art="padlock" />],
    ["Screen", <Screen key="c" kicker="k" title="t" lede="l" art="key" />],
    ["OrderSummary", <OrderSummary key="o" status={STATUS as never} t={en} locale="en" />],
    ["LoadingScreen", <LoadingScreen key="l" label={en.loading} />],
  ])("%s renders no style attribute", (_name, element) => {
    expect(renderToStaticMarkup(element)).not.toMatch(/\sstyle="/);
  });
});

describe("BookingSummary (D-166)", () => {
  const booking = {
    refType: "booking" as const,
    refId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
    ref: "B2210",
    status: "BOOKED" as const,
    vendorName: "Plomberie Aleksandra Wiśniewska-Kowalczyk & Fils, Rosemont–La Petite-Patrie",
    totals: {
      itemsSubtotalCents: 12000,
      itemsTaxCents: 1560,
      feesTaxCents: 33,
      taxCents: 1593,
      deliveryFeeCents: 0,
      serviceFeeCents: 250,
      totalCents: 13843,
    },
    booking: {
      serviceName: "Leaking kitchen tap",
      slotStart: "2026-12-09T14:00:00Z",
      slotEnd: "2026-12-09T16:00:00Z",
      emergency: false,
      calloutFeeCents: 12000,
    },
    timeline: [{ status: "BOOKED" as const, at: "2026-12-08T15:00:00Z" }],
  };
  it("names the service, the pro and the time, then the price; never a delivery fee", () => {
    const html = renderToStaticMarkup(<BookingSummary status={booking} t={en} locale="en" />);
    expect(html).toContain("Leaking kitchen tap");
    expect(html).toContain("Wiśniewska-Kowalczyk");
    expect(html).toContain(en.bookingWhen);
    expect(html).toContain("$138.43");
    expect(html).not.toContain(en.summaryDelivery);
    expect(html).not.toMatch(/\sstyle="/);
  });
  it("shows only the pro when the view has no booking details", () => {
    const { booking: _omitted, ...older } = booking;
    const html = renderToStaticMarkup(<BookingSummary status={older} t={fr} locale="fr" />);
    expect(html).toContain(fr.bookingPro);
    expect(html).not.toContain(fr.bookingWhen);
    expect(html).toContain("138,43");
  });
});
