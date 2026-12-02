import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { ChannelRow, ROW_SRC, channelHref } from "../src/components/landing/ChannelRow";
import { LandingPage } from "../src/components/landing/LandingPage";
import { StartPage } from "../src/components/start/StartPage";
import { CHANNELS, type ChannelDefinition } from "../src/config/channels";
import { DOVO_PHONE, WHATSAPP_NUMBER } from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import type { LandingCopy } from "../src/content/types";
import { ICONS, MARKS } from "../src/lib/photos";
import { startView } from "../src/lib/start-page";
import { SRC_PATTERN, whatsappHref } from "../src/lib/start-links";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

/**
 * The ways to reach Dovo (D-071; docs/design/website/channels-v1.md): the hero's channel row and
 * the icons on `/start`. The launch gate's cases (what production shows) are in launch.test.tsx.
 */

const pages: [string, LandingCopy][] = [
  ["en", en],
  ["fr", fr],
];

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

/** Each `<li>` of the row, by channel. */
function itemsOf(html: string): Map<string, string> {
  return new Map(
    [...html.matchAll(/<li class="channels__item" data-channel="(\w+)">(.*?)<\/li>/g)].map((m) => [
      m[1] ?? "",
      m[2] ?? "",
    ]),
  );
}

const decode = (href: string): string => href.replaceAll("&amp;", "&");

describe.each(pages)("the hero's channel row (%s)", (lang, copy) => {
  const html = renderToStaticMarkup(<ChannelRow copy={copy} channels={CHANNELS} />);
  const items = itemsOf(html);
  const { labels, names, listLabel } = copy.hero.channels;

  it("lists Text, WhatsApp, Muse and Call, in that order, as a named list", () => {
    expect(html).toMatch(new RegExp(`^<ul class="channels channels--4" aria-label="${listLabel}"`));
    expect([...items.keys()]).toEqual(["text", "whatsapp", "muse", "call"]);
    expect(labels.whatsapp).toBe("WhatsApp");
    expect(labels.muse).toBe("Muse");
    for (const [id, item] of items) {
      expect(item).toContain(
        `<span class="channels__label">${labels[id as keyof typeof labels]}</span>`,
      );
    }
  });

  it("gives every item an icon beside its name, decorative and sized", () => {
    const expected: Record<string, { src: string; kind: string }> = {
      text: { src: ICONS.text.src, kind: "drawn" },
      whatsapp: { src: MARKS.whatsapp.src, kind: "mark" },
      muse: { src: MARKS.muse.src, kind: "mark" },
      call: { src: ICONS.call.src, kind: "drawn" },
    };
    for (const [id, item] of items) {
      const imgs = item.match(/<img [^>]*>/g) ?? [];
      expect(imgs, id).toHaveLength(1);
      const img = imgs[0] ?? "";
      expect(img).toContain(`src="${expected[id]?.src ?? ""}"`);
      expect(img).toContain(`class="channels__icon channels__icon--${expected[id]?.kind ?? ""}"`);
      expect(img).toContain(' alt=""');
      expect(img).toContain(' aria-hidden="true"');
      expect(img).toMatch(/ width="\d+" height="\d+"/);
      expect(img).not.toContain("loading=");
      // Every icon, ours or a mark, in the same square box, so the names start on one line.
      expect(item).toContain(`<span class="channels__box">${img}</span>`);
      // The icon comes first, then the name.
      expect(item.indexOf("<img")).toBeLessThan(item.indexOf("channels__label"));
    }
  });

  it("builds every link from config: /start in the page's language, and tel: with Dovo's number", () => {
    const hrefOf = (id: string): string =>
      decode(/<a [^>]*href="([^"]+)"/.exec(items.get(id) ?? "")?.[1] ?? "");
    const start = lang === "fr" ? "/fr/start" : "/start";
    expect(hrefOf("text")).toBe(`${start}?src=${ROW_SRC}`);
    expect(hrefOf("whatsapp")).toBe(`${start}?src=${ROW_SRC}&ch=wa`);
    expect(hrefOf("call")).toBe(`tel:${DOVO_PHONE.e164}`);
    expect(SRC_PATTERN.test(ROW_SRC)).toBe(true);
    for (const id of ["text", "whatsapp", "call"] as const) {
      expect(hrefOf(id)).toBe(channelHref(id, copy.lang));
    }
    // What `/start` then builds from that address: WhatsApp's link from the configured number.
    const query = Object.fromEntries(new URLSearchParams(hrefOf("whatsapp").split("?")[1]));
    const view = startView(copy.lang, query, new Headers({ "user-agent": IPHONE }));
    expect(view.links.order[0]).toBe("whatsapp");
    expect(view.links.whatsapp).toBe(whatsappHref(view.links.message));
    expect(view.links.whatsapp).toContain(`https://wa.me/${WHATSAPP_NUMBER.e164.slice(1)}?`);
  });

  it("names each link with its visible word in it (WCAG 2.5.3)", () => {
    const nameOf = (id: string): string =>
      /<a [^>]*aria-label="([^"]+)"/.exec(items.get(id) ?? "")?.[1] ?? "";
    expect(nameOf("text")).toBe(names.text);
    expect(nameOf("whatsapp")).toBe(names.whatsapp);
    expect(nameOf("call")).toBe(`${names.call} ${DOVO_PHONE.display}`);
    for (const id of ["text", "whatsapp", "call"] as const) {
      // As a whole word, as axe's label-content-name-mismatch reads it ("Appeler" has no "Appel").
      expect(nameOf(id)).toMatch(new RegExp(`(^|\\s)${labels[id]}(\\s|$)`, "i"));
    }
  });

  it("shows Muse as a plain item: not a link, and no 'soon' chip or badge", () => {
    const muse = items.get("muse") ?? "";
    expect(muse).not.toContain("<a ");
    expect(muse).toContain('class="channels__link channels__link--plain"');
    expect(html).not.toMatch(/soon|bientôt|coming|à venir|badge/i);
    expect(channelHref("muse", copy.lang)).toBeNull();
  });

  it("is left out with fewer than two channels, and keeps the order with fewer", () => {
    const only = (ids: string[]): ChannelDefinition[] => CHANNELS.filter((c) => ids.includes(c.id));
    expect(renderToStaticMarkup(<ChannelRow copy={copy} channels={only(["text"])} />)).toBe("");
    expect(renderToStaticMarkup(<ChannelRow copy={copy} channels={[]} />)).toBe("");
    const three = renderToStaticMarkup(
      <ChannelRow copy={copy} channels={only(["call", "text", "whatsapp"])} />,
    );
    expect(three).toContain('class="channels channels--3"');
    expect([...itemsOf(three).keys()]).toEqual(["text", "whatsapp", "call"]);
  });

  it("shows a channel by its name alone when it has no icon", () => {
    const wordOnly = CHANNELS.map((c) =>
      c.id === "whatsapp" ? { ...c, icon: { kind: "none" } as const } : c,
    );
    const item = itemsOf(renderToStaticMarkup(<ChannelRow copy={copy} channels={wordOnly} />)).get(
      "whatsapp",
    );
    expect(item).not.toContain("<img");
    expect(item).toContain(">WhatsApp</span>");
  });
});

describe.each(pages)("the hero with its channel row (%s)", (_lang, copy) => {
  const html = renderToStaticMarkup(<LandingPage copy={copy} />);
  const hero = html.slice(html.indexOf('<section class="hero"'), html.indexOf("</section>"));

  it("drops the old eyebrow above the headline: the row says it now", () => {
    expect(html).not.toMatch(/Text, WhatsApp or call|Texto, WhatsApp ou appel/);
    expect(hero.indexOf("<h1")).toBeLessThan(hero.indexOf('class="channels'));
    expect(hero).not.toMatch(/<p class="hd-eyebrow/);
  });

  it("puts the row under the actions and above the AI line, once", () => {
    expect(html.match(/<ul class="channels /g)).toHaveLength(1);
    const actions = hero.indexOf('class="hero__actions"');
    const row = hero.indexOf('class="channels ');
    const ai = hero.indexOf('class="hero__ai"');
    expect(actions).toBeGreaterThan(-1);
    expect(row).toBeGreaterThan(actions);
    expect(ai).toBeGreaterThan(row);
  });

  it("keeps lime for the one Text Dovo action: the row is not a button", () => {
    const row = hero.slice(hero.indexOf('<ul class="channels '), hero.indexOf("</ul>") + 5);
    expect(row).not.toContain("data-variant");
    expect(row).not.toContain("astryx-button");
  });
});

describe.each([
  ["en", "phone", IPHONE],
  ["fr", "phone", IPHONE],
  ["en", "desktop", DESKTOP],
  ["fr", "desktop", DESKTOP],
] as const)("/start's icons (%s, %s)", (lang, layout, ua) => {
  const view = startView(lang, { src: "poster" }, new Headers({ "user-agent": ua }));
  const html = renderToStaticMarkup(<StartPage lang={lang} {...view} />);
  const imgs = html.match(/<img [^>]*>/g) ?? [];

  it("marks every icon decorative and sized", () => {
    expect(imgs.length).toBeGreaterThan(0);
    for (const img of imgs) {
      expect(img).toContain(' alt=""');
      expect(img).toContain(' aria-hidden="true"');
      expect(img).toMatch(/ width="\d+" height="\d+"/);
      expect(img).toContain('class="start-icon start-icon--');
    }
  });

  /** The markup of the link carrying `data-start`, or the Call button. */
  const linkOf = (pattern: RegExp): string => pattern.exec(html)?.[0] ?? "";

  if (layout === "phone") {
    it("leads Open Messages with the Text icon's ink-only cut, Open WhatsApp with the official glyph, and Call with the call icon", () => {
      const messages = linkOf(/<a [^>]*data-start="messages".*?<\/a>/);
      const whatsapp = linkOf(/<a [^>]*data-start="whatsapp".*?<\/a>/);
      const call = linkOf(/<a [^>]*href="tel:[^"]+".*?<\/a>/);
      expect(messages).toContain(`src="${ICONS.textLine.src}"`);
      // Nothing coloured on the lime pill: not the washed icon.
      expect(messages).not.toContain(`src="${ICONS.text.src}"`);
      expect(whatsapp).toContain(`src="${MARKS.whatsapp.src}"`);
      expect(call).toContain(`src="${ICONS.call.src}"`);
      expect(imgs).toHaveLength(3);
      // Muse has no way in on /start yet.
      expect(html).not.toContain(MARKS.muse.src);
    });

    it("lays each icon and label out in its own markup (no :has()), the label still the name", () => {
      for (const link of [
        linkOf(/<a [^>]*data-start="messages".*?<\/a>/),
        linkOf(/<a [^>]*data-start="whatsapp".*?<\/a>/),
        linkOf(/<a [^>]*href="tel:[^"]+".*?<\/a>/),
      ]) {
        const name = /aria-label="([^"]+)"/.exec(link)?.[1] ?? "";
        expect(name.length).toBeGreaterThan(0);
        expect(link).toMatch(
          /<span class="start-icon-label( start-icon-label--small)?"><span class="start-icon-box"><img [^>]*><\/span><span class="start-icon-label__text">([^<]+)<\/span><\/span>/,
        );
        expect(/start-icon-label__text">([^<]+)</.exec(link)?.[1]).toBe(name);
      }
    });
  } else {
    it("leads WhatsApp on the computer with the official glyph", () => {
      const whatsapp = linkOf(/<a [^>]*data-start="whatsapp".*?<\/a>/);
      expect(whatsapp).toContain(`src="${MARKS.whatsapp.src}"`);
      expect(imgs).toHaveLength(1);
    });
  }
});

describe("the stylesheets", () => {
  it("use no :has(), so browsers without it lay the icons out the same", () => {
    for (const file of ["landing.css", "start.css"]) {
      const css = readFileSync(
        fileURLToPath(new URL(`../src/app/${file}`, import.meta.url)),
        "utf8",
      );
      expect(css, file).not.toContain(":has(");
    }
  });
});
