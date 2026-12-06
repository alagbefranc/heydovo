import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { LandingPage } from "../src/components/landing/LandingPage";
import { DOVO_PHONE, LEGAL_NAME, MAILING_ADDRESS, VENDOR_PORTAL } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import type { LandingCopy, PhoneMessage } from "../src/content/types";
import { CHAT_PHOTO, MASCOT } from "../src/lib/photos";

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

function orderCardOf(messages: readonly PhoneMessage[]) {
  for (const m of messages) if ("card" in m) return m.card;
  throw new Error("no order card");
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
  const mascots = imgs.filter((img) => /class="mascot[ "]/.test(img));
  // The channel row's icons (D-071; test/channels.test.tsx checks them).
  const channelIcons = imgs.filter((img) => img.includes(`class="channels__icon `));
  // Inside the example iPhone: Dovo's avatar in the header and the photo on the order card.
  const avatars = imgs.filter((img) => img.includes('class="ios-nav__avatar"'));
  const photos = imgs.filter((img) => img.includes('class="ios-card__media"'));

  it("shows Dovo the dove, and one photograph only inside the example conversation (D-155)", () => {
    expect(channelIcons).toHaveLength(4);
    expect(avatars).toHaveLength(1);
    expect(photos).toHaveLength(1);
    expect(imgs).toHaveLength(
      mascots.length + channelIcons.length + avatars.length + photos.length,
    );
    expect(html).not.toContain("hd-photo");
    expect(mascots.map((img) => /\/images\/(dovo-[a-z]+)-\d+\.webp/.exec(img)?.[1])).toEqual([
      "dovo-wave",
      "dovo-grocer",
      "dovo-trades",
      "dovo-texting",
      "dovo-receipt",
      "dovo-flying",
      "dovo-grocer",
      "dovo-trades",
      "dovo-flying",
    ]);
  });

  it("marks every mascot image decorative: empty alt, hidden and sized", () => {
    for (const img of mascots) {
      expect(img).toContain(' alt=""');
      expect(img).toContain(' aria-hidden="true"');
      expect(img).toMatch(/ width="\d+"/);
      expect(img).toMatch(/ height="\d+"/);
    }
  });

  it("gives the conversation's avatar and photo their files and sizes", () => {
    const [avatar = ""] = avatars;
    expect(avatar).toContain(`src="${MASCOT.avatar.src}"`);
    expect(avatar).toContain(` width="${String(MASCOT.avatar.width)}"`);
    expect(avatar).toContain(' alt=""');
    expect(avatar).toContain(' aria-hidden="true"');
    const [photo = ""] = photos;
    expect(photo).toContain(`src="${CHAT_PHOTO.src}"`);
    expect(photo).toContain(` width="${String(CHAT_PHOTO.width)}"`);
    expect(photo).toContain(` height="${String(CHAT_PHOTO.height)}"`);
    // The photo is part of the example, so it says what it shows.
    expect(photo).toContain(` alt="${copy.thread.photoAlt}"`);
    expect(copy.thread.photoAlt.length).toBeGreaterThan(10);
  });

  it("shows the example order as an iPhone's Messages over RCS: green and grey, a rich card", () => {
    const phone = /<figure class="phone-figure">(.*?)<\/figure>/s.exec(html)?.[1] ?? "";
    expect(phone).toContain('class="phone"');
    // The header names the channel the way Messages does, and Dovo as an AI assistant.
    expect(phone).toContain(copy.thread.channel);
    expect(phone).toContain(copy.thread.subtitle);
    // The customer's bubbles are on the right (green), Dovo's on the left (grey); senders are
    // named for screen readers, so the side is never the only cue.
    expect(phone.match(/class="ios-msg ios-msg--customer"/g)).toHaveLength(2);
    expect(phone).toContain(
      `<span class="visually-hidden">${copy.thread.senders.customer}: </span>`,
    );
    expect(phone).toContain(`<span class="visually-hidden">${copy.thread.senders.dovo}: </span>`);
    // The order card: photo, title, lines and total, then the suggested replies.
    const card = orderCardOf(copy.thread.messages);
    expect(phone).toContain(`<p class="ios-card__title">${card.title}</p>`);
    for (const reply of card.replies)
      expect(phone).toContain(`<li class="ios-replies__chip">${reply}</li>`);
    // Two of the summary's buttons (docs/CONVERSATION.md: "Place order", "Change", "Pickup instead").
    expect(card.replies).toEqual(
      copy.lang === "en" ? ["Place order", "Change"] : ["Passer la commande", "Modifier"],
    );
    // "Delivered" under the customer's message is the phone's chrome, like the status bar: hidden
    // from screen readers, so "yes go ahead" is never heard as the order delivered.
    expect(phone).toMatch(/<span class="ios-msg__status" aria-hidden="true">/);
    // The conversation scrolls inside the phone: a named region a keyboard can reach.
    expect(phone).toMatch(
      new RegExp(
        `<div class="ios-scroll" role="region" aria-label="${copy.thread.listLabel}" tabindex="0">`,
      ),
    );
    // The example is labelled under the phone.
    expect(phone).toMatch(
      new RegExp(
        `<figcaption class="phone-figure__caption"><span class="phone-figure__badge">${copy.thread.badge}</span>`,
      ),
    );
  });

  it("loads only the first screen's images without lazy loading, at low priority", () => {
    expect(html).not.toContain('loading="eager"');
    const [heroMascot] = mascots;
    for (const img of [heroMascot ?? "", ...channelIcons, ...avatars, ...photos]) {
      expect(img).not.toContain("loading=");
      expect(img).toContain('fetchPriority="low"');
    }
    expect(html.match(/loading="lazy"/g)).toHaveLength(mascots.length - 1);
  });

  it("reads the statement as one sentence, each dove kept on its word's line (D-155)", () => {
    const statement = /<p class="container statement__text">(.*?)<\/p>/.exec(html)?.[1] ?? "";
    const { lead, afterGroceries, afterTrades } = copy.statement;
    expect(statement.replace(/<[^>]+>/g, "")).toBe(lead + afterGroceries + afterTrades);
    // Each dove stays with the word before it and the punctuation after it, so no line starts
    // with a comma.
    const kept = [
      ...statement.matchAll(
        /<span class="nowrap">([^<]+)<img [^>]*class="mascot [^>]*>([^<]*)<\/span>/g,
      ),
    ];
    const punctuation = (s: string): string => /^[^\s\p{L}\p{N}]*/u.exec(s)?.[0] ?? "";
    expect(kept.map((m) => [m[1], m[2]])).toEqual([
      [lead.split(" ").at(-1), punctuation(afterGroceries)],
      [afterGroceries.split(" ").at(-1), punctuation(afterTrades)],
    ]);
  });

  it("says under the phone that its one photograph is an illustration", () => {
    const caption = /<figcaption class="phone-figure__caption">(.*?)<\/figcaption>/.exec(html)?.[1];
    expect(caption).toMatch(
      copy.lang === "en" ? /The photo is an illustration\./ : /La photo est une illustration\./,
    );
  });

  it("describes payment as the Vault does (D-089): a saved card, never a prepaid wallet", () => {
    expect(text).not.toMatch(/wallet|top[- ]?up|prepaid|portefeuille|recharge|prépayé/i);
    expect(text).toMatch(copy.lang === "en" ? /saved card/ : /carte enregistrée/);
    // The PIN approves a hold, charged when the order is fulfilled: nothing a customer reads on the
    // landing page says paid, alt and aria-label text included. The vendor panel is left out: its "paid orders" are the vendor's. (`u`: in French the
    // word can end on "é", which `\b` alone does not see as a letter.)
    const customerHtml = html.replace(/<section id="vendors".*?<\/section>/s, "");
    expect(customerHtml.length).toBeLessThan(html.length);
    expect(customerHtml).toContain('class="phone-figure"');
    const labels = [...customerHtml.matchAll(/ (?:alt|aria-label)="([^"]*)"/g)].map((m) => m[1]);
    const read = [customerHtml.replace(/<[^>]+>/g, " "), ...labels].join(" ");
    expect(read).not.toMatch(/\bpaid\b|\bpayée?s?(?!\p{L})/iu);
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
    const receipt = orderCardOf(copy.thread.messages);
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
    // The photo's alt text too: it says what the picture shows.
    const alts = [...html.matchAll(/ alt="([^"]*)"/g)].map((m) => m[1]).join(" ");
    for (const words of [text, alts]) {
      expect(words).not.toMatch(
        /jollof|garri|scotch bonnet|smoked fish|yam|plantain|igname|poisson fumé|piment/i,
      );
    }
  });

  it("never links into the secure pages' or the API's paths, and sets no form", () => {
    expect(html).not.toMatch(/href="[^"]*\/l\//);
    expect(html).not.toMatch(/href="\/api\//);
    expect(html).not.toContain("<form");
  });

  it("sends every Text Dovo and Ask Dovo action to /start in the page's language with a placement tag", () => {
    const start = copy.lang === "fr" ? "/fr/start" : "/start";
    const starts = html.match(/href="(?:\/fr)?\/start\?src=[a-z-]+"/g) ?? [];
    expect(starts).toEqual([
      `href="${start}?src=nav"`,
      `href="${start}?src=hero"`,
      // The channel row's Text link (its WhatsApp link adds `&ch=wa`; test/channels.test.tsx).
      `href="${start}?src=hero-row"`,
      `href="${start}?src=ask-groceries"`,
      `href="${start}?src=ask-trades"`,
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
    expect(orderCardOf(fr.thread.messages).items.map((l) => l.cents)).toEqual(
      orderCardOf(en.thread.messages).items.map((l) => l.cents),
    );
  });

  it("uses French typography: a no-break space (U+00A0) before ? and :, and inside « »", () => {
    const strings = JSON.stringify(fr);
    expect(strings).not.toMatch(/[^\u00A0]\?/);
    expect(strings).not.toMatch(/«[^\u00A0]/);
    expect(strings).not.toMatch(/[^\u00A0]»/);
  });
});
