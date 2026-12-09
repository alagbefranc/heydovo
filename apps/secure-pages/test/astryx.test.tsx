import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { BookingSummary, Rows } from "../src/components/BookingSummary";
import { OrderSummary } from "../src/components/OrderSummary";
import { SecurePage } from "../src/components/SecurePage";
import { StatusTimeline } from "../src/components/StatusTimeline";
import { AstryxLocale, LegalLinks, LoadingScreen, Notice, PinField } from "../src/components/ui";
import { PayingWith, VaultCards, VaultPoints, ViewOnlyNote } from "../src/components/VaultParts";
import { MESSAGES } from "../src/lib/i18n";

/**
 * Astryx used to its full potential (D-192, the owner's instruction of 2026-12-08): every piece the
 * secure pages drew by hand is an Astryx component now. Astryx marks each component's root with
 * its stable class (`astryx-<name>`), so each test names the component it expects. Nothing here
 * may write a style attribute (the CSP, style-src 'self').
 */
const en = MESSAGES.en;
const fr = MESSAGES.fr;
const noop = () => undefined;
const NOW = new Date("2026-12-07T15:00:00Z");

const ORDER = {
  refType: "order",
  ref: "D4821",
  status: "PREPARING",
  vendorName: "Épicerie Fine",
  fulfilment: "delivery",
  lines: [{ productId: "p1", name: "Brie", qty: 2, unitPriceCents: 1450 }],
  totals: {
    itemsSubtotalCents: 2900,
    itemsTaxCents: 0,
    feesTaxCents: 120,
    taxCents: 120,
    deliveryFeeCents: 799,
    serviceFeeCents: 250,
    totalCents: 4069,
  },
  timeline: [{ status: "CONFIRMED", at: "2026-12-04T15:01:00Z" }],
};

const BOOKING = {
  ...ORDER,
  refType: "booking",
  status: "BOOKED",
  booking: {
    serviceName: "Leaking tap",
    slotStart: "2026-12-09T19:00:00Z",
    slotEnd: "2026-12-09T21:00:00Z",
    emergency: false,
    calloutFeeCents: 12000,
  },
};

const CARD = {
  cardId: "c1",
  brand: "visa",
  last4: "4242",
  expMonth: 8,
  expYear: 2028,
  isDefault: true,
};
const OTHER = { ...CARD, cardId: "c2", brand: "mastercard", last4: "5100", isDefault: false };

const render = (node: Parameters<typeof renderToStaticMarkup>[0]) => renderToStaticMarkup(node);
const noStyle = (html: string) => {
  expect(html).not.toMatch(/\sstyle="/);
};

describe("fee, total and detail rows are an Astryx MetadataList", () => {
  it("the order summary: the store a Heading, the fees and the total MetadataLists", () => {
    const html = render(<OrderSummary status={ORDER as never} t={en} locale="en" />);
    expect(html.match(/astryx-metadata-list[ "]/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(html).toMatch(/<h2[^>]*astryx-heading/);
    expect(html).not.toContain('class="sp-fee"');
    expect(html).toContain("$40.69");
    noStyle(html);
  });

  it("a booking's details and its price", () => {
    const html = render(<BookingSummary status={BOOKING as never} t={en} locale="en" />);
    expect(html.match(/astryx-metadata-list[ "]/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(html).not.toContain('class="sp-detail"');
    expect(html).toContain("Leaking tap");
    noStyle(html);
  });

  it("Rows keep the total in its own list, so the total's label and amount sit together", () => {
    const html = render(<Rows rows={[["Job", "$1.00"]]} total={["Total", "$2.00"]} />);
    expect(html).toMatch(/sp-fees__list--total[^>]*>[\s\S]*Total[\s\S]*\$2\.00/);
  });
});

describe("errors are an Astryx FieldStatus", () => {
  it("the PIN field's error, still describing the field (the input stays native, D6)", () => {
    const html = render(
      <PinField id="pin" label={en.pinLabel} error={en.pinIncorrect} onChange={noop} />,
    );
    expect(html).toMatch(
      /<div[^>]*id="pin-error"[^>]*astryx-field-status|astryx-field-status[^>]*id="pin-error"/,
    );
    expect(html).toContain('aria-describedby="pin-error"');
    expect(html).not.toContain("sp-error");
    expect(html).toMatch(/<input[^>]*type="password"/);
    noStyle(html);
  });
});

describe("notes are an Astryx Banner", () => {
  it("a status line (Notice) keeps its status role", () => {
    const html = render(<Notice>{en.payRedirecting}</Notice>);
    expect(html).toContain("astryx-banner");
    expect(html).toContain('role="status"');
    noStyle(html);
  });

  it("the Vault's view-only note", () => {
    const html = render(<ViewOnlyNote reason="frozen" t={en} />);
    expect(html).toContain("astryx-banner");
    expect(html).toContain('role="status"');
    expect(html).toContain(en.vaultReadOnlyTitle);
    expect(html).not.toContain("sp-ink-note");
  });
});

describe("links are an Astryx Link", () => {
  it("the footer's legal links open in a new tab, named so", () => {
    const html = render(<LegalLinks locale="en" />);
    expect(html.match(/astryx-link/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(html).toContain('target="_blank"');
    expect(html).toContain("noopener");
    noStyle(html);
  });
});

describe("the Vault's actions are Astryx Buttons, headings Astryx Headings, empties EmptyStates", () => {
  it("Make default and Remove: ghost buttons named for the card", () => {
    const html = render(
      <VaultCards cards={[CARD, OTHER]} t={en} now={NOW} onMakeDefault={noop} onRemove={noop} />,
    );
    expect(html).not.toMatch(/<button type="button" class="sp-text-action"/);
    expect(html.match(/astryx-button/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(html).toContain('aria-label="Remove Visa ending in 4242"');
    expect(html).toMatch(/<h2[^>]*astryx-heading/);
    noStyle(html);
  });

  it("no cards, no points: EmptyStates", () => {
    const cards = render(<VaultCards cards={[]} t={en} now={NOW} />);
    const points = render(<VaultPoints points={{ balance: 0, arriving: [] }} t={en} locale="en" />);
    expect(cards).toContain("astryx-empty-state");
    expect(cards).toContain(en.vaultCardsEmpty);
    expect(points).toContain("astryx-empty-state");
  });

  it("the approve page's Change is an Astryx Button", () => {
    const html = render(<PayingWith card={CARD} t={en} onChange={noop} />);
    expect(html).toContain("astryx-button");
    expect(html).toContain(`aria-label="${en.approveChangeLabel}"`);
  });

  it("a card's spoken form is Astryx's VisuallyHidden", () => {
    const html = render(<VaultCards cards={[CARD]} t={en} now={NOW} />);
    expect(html).not.toContain("sp-visually-hidden");
    expect(html).toContain("Visa ending in 4242");
  });
});

describe("the tracking timeline with nothing yet is an EmptyState", () => {
  it("shows the empty words in an EmptyState", () => {
    const html = render(
      <StatusTimeline
        status={{ ...ORDER, status: "AWAITING_PAYMENT", timeline: [] } as never}
        t={en}
        locale="en"
      />,
    );
    expect(html).toContain("astryx-empty-state");
    expect(html).toContain(en.trackEmpty);
  });
});

describe("loading words are Astryx's VisuallyHidden", () => {
  it("no hand-rolled hidden class", () => {
    const html = render(<LoadingScreen label={en.loading} />);
    expect(html).not.toContain("sp-visually-hidden");
    expect(html).toContain(en.loading);
  });
});

describe("Astryx speaks the page's language (InternationalizationProvider, fr-FR)", () => {
  it("the Stepper's own words are French on a French page", () => {
    const at = {
      ...ORDER,
      status: "DELIVERED",
      timeline: [{ status: "DELIVERED", at: "2026-12-04T16:00:00Z" }],
    };
    const english = render(
      <AstryxLocale locale="en">
        <StatusTimeline status={at as never} t={en} locale="en" />
      </AstryxLocale>,
    );
    const french = render(
      <AstryxLocale locale="fr">
        <StatusTimeline status={at as never} t={fr} locale="fr" />
      </AstryxLocale>,
    );
    expect(english).toContain(">completed<");
    expect(french).toContain(">terminé<");
    expect(french).not.toContain(">completed<");
  });
});

describe("the page header's language switch is an Astryx Button", () => {
  it("named in the other language", () => {
    const html = render(<SecurePage initialLocale="en" vaultPage />);
    expect(html).toMatch(/<button[^>]*sp-lang[^>]*>|<button[^>]*astryx-button[^>]*sp-lang/);
    expect(html).toMatch(/astryx-button[^"]*sp-lang|sp-lang[^"]*astryx-button/);
    expect(html).toContain('lang="fr"');
    noStyle(html);
  });
});
