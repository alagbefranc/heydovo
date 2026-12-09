import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  CardChoice,
  PayingWith,
  VaultCards,
  VaultPoints,
  ViewOnlyNote,
} from "../src/components/VaultParts";
import { MESSAGES } from "../src/lib/i18n";

const en = MESSAGES.en;
const fr = MESSAGES.fr;
const noop = () => undefined;
const NOW = new Date("2026-12-07T15:00:00Z");

const id = (n: number) => `01936b2e-7c4a-7d3e-9f21-${String(n).padStart(12, "0")}`;

/** The worst case the wallet can answer: 10 cards, an unknown brand, an expired card. */
const CARDS = [
  { cardId: id(1), brand: "visa", last4: "4242", expMonth: 8, expYear: 2028, isDefault: true },
  {
    cardId: id(2),
    brand: "mastercard",
    last4: "5100",
    expMonth: 11,
    expYear: 2026,
    isDefault: false,
  },
  {
    cardId: id(3),
    brand: "cartes_bancaires_future",
    last4: "0005",
    expMonth: 1,
    expYear: 2030,
    isDefault: false,
  },
  ...Array.from({ length: 7 }, (_, i) => ({
    cardId: id(4 + i),
    brand: "amex",
    last4: String(1000 + i),
    expMonth: 12,
    expYear: 2031,
    isDefault: false,
  })),
];

const count = (html: string, pattern: RegExp) => html.match(pattern)?.length ?? 0;

describe("VaultCards", () => {
  const html = renderToStaticMarkup(
    <VaultCards cards={CARDS} t={en} now={NOW} onMakeDefault={noop} onRemove={noop} />,
  );

  it("lists every card as its brand in text and the last 4, never a logo or a card number", () => {
    expect(html).toContain("Visa •••• 4242");
    expect(html).toContain("Mastercard •••• 5100");
    expect(html).toContain("Card •••• 0005");
    expect(html).not.toContain("cartes_bancaires_future");
    expect(count(html, /<li/g)).toBe(10);
    expect(html).not.toContain("<img");
    expect(html).not.toMatch(/\d{12,}/);
  });

  it("a screen reader hears 'Visa ending in 4242', never the dots, which stay on screen", () => {
    // The spoken form is Astryx's VisuallyHidden (D-192).
    expect(html).toMatch(
      /<span aria-hidden="true">Visa •••• 4242<\/span><span class="[^"]+">Visa ending in 4242<\/span>/,
    );
    expect(count(html, /<span class="[^"]+">[^<]* ending in \d{4}<\/span>/g)).toBe(10);
  });

  it("shows the expiry, and says so when a card has expired", () => {
    expect(html).toContain("Expires 08/28");
    expect(html).toContain("Expired 11/26");
  });

  it("marks only the default, in words", () => {
    expect(count(html, />Default</g)).toBe(1);
  });

  it("offers remove on every card and make default on the others, each named for a screen reader", () => {
    expect(count(html, /<button/g)).toBe(19);
    expect(html).toContain('aria-label="Remove Visa ending in 4242"');
    expect(html).not.toContain('aria-label="Make default: Visa ending in 4242"');
    expect(html).toContain('aria-label="Make default: Mastercard ending in 5100"');
    expect(html).toContain('aria-label="Remove Card ending in 0005"');
  });

  it("each action's spoken name starts with its visible words (WCAG 2.5.3, label in name), in both languages", () => {
    for (const t of [en, fr]) {
      const out = renderToStaticMarkup(
        <VaultCards cards={CARDS} t={t} now={NOW} onMakeDefault={noop} onRemove={noop} />,
      );
      // Astryx Buttons: the visible words are the button's text once its tags are stripped.
      const buttons = [
        ...out.matchAll(/<button[^>]*aria-label="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g),
      ].map(([, name, inner]) => [name, (inner ?? "").replace(/<[^>]+>/g, "")] as const);
      expect(buttons).toHaveLength(19);
      for (const [name, visible] of buttons) {
        expect(name?.startsWith(visible), `${name ?? ""} / ${visible}`).toBe(true);
      }
    }
  });

  it("offers no change while the Vault is read-only (no handlers)", () => {
    const readOnly = renderToStaticMarkup(<VaultCards cards={CARDS} t={en} now={NOW} />);
    expect(readOnly).not.toContain("<button");
    expect(readOnly).toContain("Visa •••• 4242");
  });

  it("says so when no card is saved", () => {
    const empty = renderToStaticMarkup(<VaultCards cards={[]} t={en} now={NOW} />);
    expect(empty).toContain(en.vaultCardsEmpty);
    expect(empty).not.toContain("<li");
  });

  it("reads in French", () => {
    const frHtml = renderToStaticMarkup(
      <VaultCards cards={CARDS} t={fr} now={NOW} onMakeDefault={noop} onRemove={noop} />,
    );
    expect(frHtml).toContain("Carte •••• 0005");
    expect(frHtml).toContain(fr.vaultDefault);
    expect(frHtml).toContain('aria-label="Retirer la carte Visa se terminant par 4242"');
    expect(frHtml).toContain('aria-label="Retirer la carte se terminant par 0005"');
  });

  it("carries no style attribute (the CSP refuses them in the server's HTML)", () => {
    expect(html).not.toMatch(/\sstyle="/);
  });
});

describe("VaultPoints", () => {
  it("says there are none yet when the balance is zero and nothing is arriving", () => {
    const html = renderToStaticMarkup(
      <VaultPoints points={{ balance: 0, arriving: [] }} t={en} locale="en" />,
    );
    expect(html).toContain(en.vaultPointsHeading);
    expect(html).toContain(en.vaultPointsNone);
  });

  it("shows the balance as a big number and the points still arriving, with their day", () => {
    const html = renderToStaticMarkup(
      <VaultPoints
        points={{ balance: 7, arriving: [{ points: 2, arrivesAt: "2026-12-09T17:00:00Z" }] }}
        t={en}
        locale="en"
      />,
    );
    expect(html).toMatch(/class="[^"]*sp-points__balance[^"]*"[^>]*>7</);
    expect(html).toMatch(/2 arriving on Dec\.? 9/);
    expect(html).not.toContain(en.vaultPointsNone);
  });

  it("explains a balance below zero (points taken back after a refund, D-089)", () => {
    const html = renderToStaticMarkup(
      <VaultPoints points={{ balance: -2, arriving: [] }} t={en} locale="en" />,
    );
    expect(html).toMatch(/[-−]2</);
    expect(html).toContain(en.vaultPointsBelowZero);
  });

  it("lists up to 50 arrivals (the contract's most)", () => {
    const arriving = Array.from({ length: 50 }, (_, i) => ({
      points: 1,
      arrivesAt: `2027-01-${String((i % 28) + 1).padStart(2, "0")}T12:00:00Z`,
    }));
    const html = renderToStaticMarkup(
      <VaultPoints points={{ balance: 10000, arriving }} t={fr} locale="fr" />,
    );
    expect(count(html, /<li/g)).toBe(50);
    expect(html).toMatch(/10[\u00a0\u202f ]000/);
  });
});

describe("PayingWith (the approve page, D-156 item 8)", () => {
  const card = { cardId: id(1), brand: "visa", last4: "4242", isDefault: true };

  it("names the card the PIN will approve, with Change when there is a choice", () => {
    const html = renderToStaticMarkup(<PayingWith card={card} t={en} onChange={noop} />);
    expect(html).toContain(en.approvePayingWith);
    expect(html).toContain("Visa •••• 4242");
    expect(html).toContain(`aria-label="${en.approveChangeLabel}"`);
    expect(html).toContain(`>${en.approveChange}<`);
  });

  it("says the card's name to a screen reader without the dots", () => {
    const html = renderToStaticMarkup(<PayingWith card={card} t={fr} />);
    expect(html).toMatch(/<span class="[^"]+">la carte Visa se terminant par 4242<\/span>/);
    expect(html).toContain('<span aria-hidden="true">Visa •••• 4242</span>');
  });

  it("offers no Change with one card", () => {
    const html = renderToStaticMarkup(<PayingWith card={card} t={en} />);
    expect(html).not.toContain("<button");
  });
});

describe("CardChoice (for this order only)", () => {
  const choices = CARDS.slice(0, 3).map(({ cardId, brand, last4, isDefault }) => ({
    cardId,
    brand,
    last4,
    isDefault,
  }));

  it("is one radio per saved card, the chosen one checked, the default marked, no expiry", () => {
    const html = renderToStaticMarkup(
      <CardChoice cards={choices} chosen={id(2)} t={en} onChange={noop} />,
    );
    expect(count(html, /type="radio"/g)).toBe(3);
    expect(html).toMatch(new RegExp(`value="${id(2)}"[^>]*checked|checked[^>]*value="${id(2)}"`));
    // On screen "Visa •••• 4242"; the dots in their own span (the next test).
    expect(html.replace(/<\/?span[^>]*>/g, "")).toContain("Visa •••• 4242");
    expect(count(html, />Default</g)).toBe(1);
    expect(html).not.toMatch(/\d\d\/\d\d/);
  });

  it("each radio's name is its visible words without the dots (WCAG 2.5.3: 'Visa 4242')", () => {
    const html = renderToStaticMarkup(
      <CardChoice cards={choices} chosen={id(1)} t={en} onChange={noop} />,
    );
    expect(html).toContain('Visa <span aria-hidden="true">••••</span> 4242');
    expect(count(html, /<span aria-hidden="true">••••<\/span>/g)).toBe(3);
    // Nothing said that is not on screen: a voice user says what they see.
    expect(html).not.toContain("sp-visually-hidden");
    expect(html).not.toContain("ending in");
  });
});

describe("ViewOnlyNote (a freeze or the 24 hours after a PIN reset; owner, 2026-12-07)", () => {
  it.each([
    ["frozen", en.vaultReadOnlyFrozen],
    ["hold", en.vaultReadOnlyHold],
  ] as const)("says why the Vault is view-only (%s), as a status", (reason, words) => {
    const html = renderToStaticMarkup(<ViewOnlyNote reason={reason} t={en} />);
    // Astryx's info Banner (D-192), still a status.
    expect(html).toMatch(/^<div class="astryx-banner-frame[^"]*"[^>]* role="status"/);
    expect(html).toContain(`>${en.vaultReadOnlyTitle}</div>`);
    // React writes an apostrophe as &#x27; in HTML.
    expect(html).toContain(words.replaceAll("'", "&#x27;"));
  });

  it("is the info Banner, ink on the soft grey in this theme (D-178), with no style attribute", () => {
    const html = renderToStaticMarkup(<ViewOnlyNote reason="frozen" t={fr} />);
    expect(html).toContain(fr.vaultReadOnlyTitle);
    expect(html).toContain(fr.vaultReadOnlyFrozen);
    expect(html).toContain('data-status="info"');
    expect(html).not.toMatch(/style=/i);
  });
});
