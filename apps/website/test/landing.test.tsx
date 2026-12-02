import type { ThreadMessage } from "@heydovo/ui";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LandingPage } from "../src/components/landing/LandingPage";
import { DOVO_PHONE, LEGAL_NAME, MAILING_ADDRESS, VENDOR_PORTAL } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import type { LandingCopy } from "../src/content/types";

const pages: [string, LandingCopy][] = [
  ["en", en],
  ["fr", fr],
];

/** Cities and regions that must not be named as served before launch cities are decided (D-065). */
const PLACES = [
  "Toronto",
  "Ottawa",
  "Montreal",
  "Montréal",
  "Brampton",
  "Mississauga",
  "Scarborough",
  "Hamilton",
  "Calgary",
  "Edmonton",
  "Vancouver",
  "Winnipeg",
  "Halifax",
  "Québec City",
  "Ville de Québec",
  "Ontario",
  "Quebec",
  "GTA",
];

function receiptOf(messages: readonly ThreadMessage[]) {
  for (const m of messages) if ("receipt" in m) return m.receipt;
  throw new Error("no receipt");
}

describe.each(pages)("landing page (%s)", (_lang, copy) => {
  const html = renderToStaticMarkup(<LandingPage copy={copy} />);
  const text = html.replace(/<[^>]+>/g, " ");

  it("has exactly one h1, the two-tone headline", () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain(copy.hero.lead);
    expect(html).toContain(copy.hero.echo);
  });

  it("follows the heading outline of research.md §8.3 (no skipped level)", () => {
    const levels = [...html.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i += 1) {
      expect((levels[i] ?? 0) - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1);
    }
    expect(levels.filter((l) => l === 2)).toHaveLength(7);
  });

  it("renders no inline style attribute (style-src 'self' only)", () => {
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toContain("<style");
    expect(html).not.toContain("<script");
  });

  const imgs = html.match(/<img [^>]*>/g) ?? [];
  const photos = imgs.filter((img) => /class="hd-photo[ "]/.test(img));
  const drawings = imgs.filter((img) => img.includes(`class="drawing `));
  // The channel row's icons (D-071; test/channels.test.tsx checks them).
  const channelIcons = imgs.filter((img) => img.includes(`class="channels__icon `));

  it("gives every photograph alt text and its intrinsic size", () => {
    expect(channelIcons).toHaveLength(4);
    expect(imgs).toHaveLength(photos.length + drawings.length + channelIcons.length);
    expect(photos.map((img) => /\/images\/([a-z-]+)-\d+\.webp/.exec(img)?.[1])).toEqual([
      "saturday-kitchen",
      "market-morning",
      "under-the-sink",
      "down-the-hall",
      "weighing-the-dal",
      "bakery-tray",
    ]);
    for (const img of photos) {
      expect(img).toMatch(/ alt="[^"]{20,}"/);
      expect(img).toMatch(/ width="\d+"/);
      expect(img).toMatch(/ height="\d+"/);
    }
  });

  it("describes each photograph's scene, never a customer, vendor, staff member or name", () => {
    const alts = Object.values(copy.alt);
    expect(alts).toHaveLength(photos.length);
    for (const alt of alts) {
      expect(html).toContain(`alt="${alt.replace(/'/g, "&#x27;")}"`);
      expect(alt.length).toBeLessThanOrEqual(130);
      expect(alt).not.toMatch(
        /\b(our|Dovo|Hey Dovo|customer|vendor|staff|notre|nos|client|cliente)\b/i,
      );
      expect(alt).not.toMatch(/^(image|photo|picture)\b/i);
    }
  });

  it("marks every line drawing decorative: empty alt, hidden, sized and lazy", () => {
    expect(drawings.map((img) => /\/images\/(sketch-[a-z-]+)-\d+\.webp/.exec(img)?.[1])).toEqual([
      "sketch-ask",
      "sketch-price",
      "sketch-approve",
      "sketch-trades",
      "sketch-wallet-dark",
      "sketch-bag",
      "sketch-shopfront",
    ]);
    for (const img of drawings) {
      expect(img).toContain(' alt=""');
      expect(img).toContain(' aria-hidden="true"');
      expect(img).toContain(' loading="lazy"');
      expect(img).toMatch(/ width="\d+"/);
      expect(img).toMatch(/ height="\d+"/);
    }
  });

  it("loads only the hero's first-screen photographs eagerly", () => {
    const eager = (html.match(/<img [^>]*loading="eager"[^>]*>/g) ?? []).join("\n");
    expect(eager).toContain("saturday-kitchen");
    expect(eager).toContain("under-the-sink");
    expect(html.match(/loading="eager"/g)).toHaveLength(2);
    // The channel row's icons are in the first screen too: not lazy, but low priority.
    expect(html.match(/loading="lazy"/g)).toHaveLength(imgs.length - 2 - channelIcons.length);
    for (const icon of channelIcons) {
      expect(icon).not.toContain("loading=");
      expect(icon).toContain('fetchPriority="low"');
    }
  });

  it("says Dovo is an AI assistant", () => {
    expect(text).toMatch(
      copy.lang === "en" ? /Dovo is an AI assistant/ : /Dovo est un assistant IA/,
    );
  });

  it("names no city or province as served (launch cities are not decided)", () => {
    for (const place of PLACES) expect(text).not.toContain(place);
  });

  it("prints the phone number only from the one config value", () => {
    const shown = DOVO_PHONE.display.replace(" ", "\u00A0");
    expect(text).toContain(shown);
    const digits = text.match(/\(\d{3}\)[\s\u00A0]?\d{3}-\d{4}/g) ?? [];
    expect(new Set(digits)).toEqual(new Set([shown]));
  });

  it("marks every placeholder visibly wherever it appears, never as a real-looking fact", () => {
    const tag = `<span class="placeholder__tag">${copy.placeholder}</span>`;
    const marked = (kind: string, value?: string): string =>
      `<span class="placeholder" data-placeholder="${kind}">` +
      (value === undefined ? "" : `<span class="placeholder__value">${value}</span>`) +
      tag +
      "</span>";
    const phone = DOVO_PHONE.display.replace(" ", "\u00A0");
    const count = (needle: string): number => html.split(needle).length - 1;

    expect(
      DOVO_PHONE.isPlaceholder && LEGAL_NAME.isPlaceholder && MAILING_ADDRESS.isPlaceholder,
    ).toBe(true);
    expect(VENDOR_PORTAL.signUp.isPlaceholder).toBe(true);
    // The number: hero sentence and closing band, each marked, and nowhere unmarked.
    expect(count(marked("phone", phone))).toBe(2);
    expect(count(phone)).toBe(2);
    expect(count(marked("legal-name", LEGAL_NAME.value))).toBe(1);
    expect(count(marked("address", MAILING_ADDRESS.value))).toBe(1);
    // The vendor sign-up address: the callout's button and the footer link, each marked.
    expect(count(`href="${VENDOR_PORTAL.signUp.value}"`)).toBe(2);
    expect(count(marked("vendor-signup"))).toBe(2);
    expect(count(tag)).toBe(6);
  });

  it("labels the order as an example and keeps its arithmetic true", () => {
    const receipt = receiptOf(copy.thread.messages);
    const all = [...receipt.items, ...receipt.fees];
    expect(all.every((line) => Number.isSafeInteger(line.cents))).toBe(true);
    // The everyday order (docs/design/website/images-v2.md §3), in integer cents.
    expect(receipt.items.map((line) => line.cents)).toEqual([629, 479, 349, 189, 599]);
    expect(receipt.items.reduce((sum, line) => sum + line.cents, 0)).toBe(2245);
    const [delivery, service, tax] = receipt.fees;
    expect(delivery?.cents).toBe(799);
    // The service fee is the real business constant: 250 cents (CLAUDE.md).
    expect(service?.cents).toBe(250);
    // Groceries here are zero-rated: 13% on each fee, rounded half up per line
    // (docs/ALGORITHMS.md), 799 -> 104 and 250 -> 33, never once on their sum (which gives 136).
    const halfUp = (cents: number, percent: number): number =>
      Math.floor((cents * percent + 50) / 100);
    expect(halfUp(799, 13)).toBe(104);
    expect(halfUp(250, 13)).toBe(33);
    expect(tax?.cents).toBe(halfUp(799, 13) + halfUp(250, 13));
    expect(tax?.cents).toBe(137);
    expect(all.reduce((sum, line) => sum + line.cents, 0)).toBe(3431);
    expect(text).toContain(copy.thread.badge);
    // The total the page prints, formatted for the language.
    const total = copy.lang === "en" ? "<dd>$34.31</dd>" : "<dd>34,31\u00A0$</dd>";
    expect(html).toContain(`${receipt.totalLabel}</dt>${total}`);
    expect(html).toContain(copy.lang === "en" ? "<dd>$2.50</dd>" : "<dd>2,50\u00A0$</dd>");
    expect(html).toContain(copy.lang === "en" ? "<dd>$1.37</dd>" : "<dd>1,37\u00A0$</dd>");
  });

  it("shows an everyday order and requests, not one community's dishes (D-070)", () => {
    expect(text).not.toMatch(
      /jollof|garri|scotch bonnet|smoked fish|yam flour|plantain|igname|poisson fumé|piment/i,
    );
  });

  it("never links into the secure pages' or the API's paths, and sets no form", () => {
    expect(html).not.toMatch(/href="[^"]*\/l\//);
    expect(html).not.toMatch(/href="\/api\//);
    expect(html).not.toContain("<form");
  });

  it("sends every Text Dovo action to /start in the page's language with a placement tag", () => {
    const start = copy.lang === "fr" ? "/fr/start" : "/start";
    const starts = html.match(/href="(?:\/fr)?\/start\?src=[a-z]+"/g) ?? [];
    expect(starts).toEqual([
      `href="${start}?src=nav"`,
      `href="${start}?src=hero"`,
      `href="${start}?src=close"`,
    ]);
  });

  it("links the language toggle and footer to the twin page", () => {
    expect(html).toMatch(/hrefLang="fr-CA"/i);
    expect(html).toMatch(/hrefLang="en-CA"/i);
  });
});

describe("English and French say the same things", () => {
  it("have the same structure", () => {
    expect(fr.how.steps).toHaveLength(en.how.steps.length);
    expect(fr.money.facts).toHaveLength(en.money.facts.length);
    expect(fr.vendors.points).toHaveLength(en.vendors.points.length);
    expect(fr.faq.items).toHaveLength(6);
    expect(en.faq.items).toHaveLength(6);
    expect(fr.thread.messages.map((m) => m.from)).toEqual(en.thread.messages.map((m) => m.from));
    expect(receiptOf(fr.thread.messages).items.map((l) => l.cents)).toEqual(
      receiptOf(en.thread.messages).items.map((l) => l.cents),
    );
  });

  it("uses French typography: a no-break space (U+00A0) before ? and :, and inside « »", () => {
    const strings = JSON.stringify(fr);
    expect(strings).not.toMatch(/[^\u00A0]\?/);
    expect(strings).not.toMatch(/«[^\u00A0]/);
    expect(strings).not.toMatch(/[^\u00A0]»/);
  });
});
