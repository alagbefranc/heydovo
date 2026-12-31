import { renderToStaticMarkup } from "react-dom/server";
import { encode } from "uqr";
import { describe, expect, it, vi } from "vitest";

import { StartPage } from "../src/components/start/StartPage";
import { qrPath } from "../src/components/start/QrCode";
import { CLAIMS } from "../src/config/launch";
import { DOVO_PHONE } from "../src/config/site";
import { LEGAL_UI, SECURITY, START, STOP } from "../src/content/pages";
import { startView } from "../src/lib/start-page";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1";
const ANDROID =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
const DESKTOP =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

function render(lang: "en" | "fr", ua: string, query: Record<string, string> = {}): string {
  const view = startView(lang, query, new Headers({ "user-agent": ua }));
  return renderToStaticMarkup(<StartPage lang={lang} {...view} />);
}

const plain = (html: string): string => html.replace(/<[^>]+>/g, " ");

describe.each([
  ["en", "phone", IPHONE],
  ["en", "phone", ANDROID],
  ["en", "desktop", DESKTOP],
  ["fr", "phone", ANDROID],
  ["fr", "desktop", DESKTOP],
] as const)("/start (%s, %s: %s)", (lang, layout, ua) => {
  const html = render(lang, ua, { src: "poster" });
  const copy = START[lang];

  it("has one h1, the layout's two-tone heading", () => {
    expect(html.match(/<h1[\s>]/g)).toHaveLength(1);
    expect(html).toContain(copy[layout].lead);
    expect(html).toContain(copy[layout].echo);
  });

  it("renders no inline style, style element, form or script of its own", () => {
    expect(html).not.toMatch(/\sstyle=/);
    expect(html).not.toContain("<style");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<form");
    expect(html).not.toContain("dangerouslySetInnerHTML");
  });

  it("shows Dovo's number from config, marked as a placeholder, with copy and the small print", () => {
    expect(html).toContain('data-placeholder="phone"');
    expect(plain(html)).toContain(DOVO_PHONE.display.replace(" ", "\u00A0"));
    expect(plain(html)).toContain(copy.smallPrint);
    // Copy keeps one visible label and one accessible name; its result is announced politely.
    expect(html).toContain(`aria-label="${copy.copyName}"`);
    expect(copy.copyName.startsWith(copy.copy)).toBe(true);
    expect(html).toContain('<p class="start__copy-status" aria-live="polite"></p>');
  });

  it("puts no lime pill in the top bar: the page's own main button is the screen's one", () => {
    const header = html.slice(html.indexOf("<header"), html.indexOf("</header>"));
    expect(header).not.toContain('data-variant="primary"');
    expect(header).toContain(`>${copy.otherLanguage}</a>`);
    expect((html.match(/data-variant="primary"/g) ?? []).length).toBe(layout === "phone" ? 1 : 0);
  });

  it("carries only the validated tag to the language switch", () => {
    expect(html).toMatch(/class="start__lang" href="\/(fr\/)?start\?src=poster"/);
  });

  if (layout === "phone") {
    it("offers Open Messages first (lime) and Open WhatsApp (outline), and a Call link", () => {
      const buttons = [
        ...html.matchAll(/data-variant="(\w+)"[^>]*data-start="(\w+)"[^>]*href="([^"]+)"/g),
      ].map((m) => [m[1], m[2], m[3]]);
      expect(buttons.map(([variant, id]) => [variant, id])).toEqual([
        ["primary", "messages"],
        ["ghost", "whatsapp"],
      ]);
      expect(html).toContain(`href="tel:${DOVO_PHONE.e164}"`);
      expect(html).not.toContain('class="qr__code"');
      expect(html).toContain(`role="status">${copy.ready}</p>`);
    });
  } else {
    it("shows a QR code to this page (with the tag) and WhatsApp on the computer, no sms: link", () => {
      expect(html).toMatch(/<svg class="qr__code" role="img" aria-label="[^"]+"/);
      expect(html).toContain(`aria-label="${copy.desktop.qrAlt}"`);
      expect(html).toContain(`>${copy.desktop.whatsapp}</a>`);
      expect(html).not.toContain('href="sms:');
      expect(html).not.toContain('href="tel:');
    });

    it("says what scanning does: it opens this page on the phone, then one tap opens the messages", () => {
      expect(copy.desktop.intro).toMatch(
        lang === "fr"
          ? /ouvre cette page sur votre téléphone, et une touche/
          : /opens this page on your phone, and one tap/,
      );
    });
  }
});

describe("the order follows ch", () => {
  it("puts WhatsApp first (lime) when ch=wa", () => {
    const html = render("en", ANDROID, { ch: "wa" });
    const ids = [...html.matchAll(/data-start="(\w+)"/g)].map((m) => m[1]);
    expect(ids).toEqual(["whatsapp", "messages"]);
    expect(html).toMatch(/data-variant="primary"[^>]*data-start="whatsapp"/);
  });
});

describe("the QR code", () => {
  it("is drawn from uqr's matrix: only path commands and integers reach the markup", () => {
    const { size, d } = qrPath("https://www.heydovo.com/start?src=poster");
    expect(size).toBeGreaterThanOrEqual(29);
    expect(d).toMatch(/^(M\d+ \d+h\d+v1h-\d+z)+$/);
    // The quiet zone (four modules) is empty.
    expect(d).not.toMatch(/M[0-3] /);
  });

  it("draws exactly uqr's dark modules, no more and no fewer", () => {
    const url = "https://www-staging.heydovo.com/fr/start?src=shop-12_b&ch=wa";
    const { size, d } = qrPath(url);
    const matrix = encode(url, { ecc: "M", border: 4 }).data;
    const drawn = new Set<string>();
    for (const m of d.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
      const [x, y, run] = [Number(m[1]), Number(m[2]), Number(m[3])];
      for (let i = 0; i < run; i += 1) drawn.add(`${String(x + i)},${String(y)}`);
    }
    const dark = new Set<string>();
    matrix.forEach((row, y) => {
      row.forEach((cell, x) => {
        if (cell) dark.add(`${String(x)},${String(y)}`);
      });
    });
    expect(matrix).toHaveLength(size);
    expect(drawn).toEqual(dark);
  });

  it("changes with the address, so it really encodes it", () => {
    expect(qrPath("https://www.heydovo.com/start").d).not.toBe(
      qrPath("https://www.heydovo.com/start?src=poster").d,
    );
  });
});

describe("the claims the /start page makes are in the launch register", () => {
  const ids = new Set(CLAIMS.map((c) => c.id));

  it.each(["en", "fr"] as const)("%s", (lang) => {
    const words = JSON.stringify(START[lang]);
    if (words.includes("WhatsApp")) expect(ids.has("whatsapp")).toBe(true);
    if (/Call|Appeler/.test(words)) expect(ids.has("phone-calls")).toBe(true);
    if (words.includes("STOP")) expect(ids.has("stop-messages")).toBe(true);
    if (words.includes("RCS")) expect(ids.has("order-by-text")).toBe(true);
  });
});

/** Every string in a copy object. */
function leaves(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(leaves);
  if (typeof value === "object" && value !== null) return Object.values(value).flatMap(leaves);
  return [];
}

describe("French typography in the new pages' copy", () => {
  it("uses a no-break space (U+00A0, which the fonts have) before ? : ! ; and inside « »", () => {
    const strings = leaves([START.fr, LEGAL_UI.fr, SECURITY.fr, STOP.fr]).join("\n");
    expect(strings).not.toMatch(/[^\u00A0][?!;:]/);
    expect(strings).not.toMatch(/«[^\u00A0]/);
    expect(strings).not.toMatch(/[^\u00A0]»/);
  });
});
