import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import { StopPage } from "../src/components/StopPage";
import { DOVO_PHONE } from "../src/config/site";
import { STOP } from "../src/content/pages";
import type { Device } from "../src/lib/start-links";

vi.mock("next/font/local", () => ({
  default: () => ({ className: "font", variable: "font-variable", style: {} }),
}));

const page = (lang: "en" | "fr", device: Device): string =>
  renderToStaticMarkup(<StopPage lang={lang} device={device} />);
const links = (html: string): string[] =>
  [...html.matchAll(/href="([^"]+)"/g)].map((m) => (m[1] ?? "").replaceAll("&amp;", "&"));

describe("/stop, where the STOP reply sends people (D-111 item 3)", () => {
  it.each(["en", "fr"] as const)(
    "%s: on a phone, one button that writes START and nothing else, to Dovo's number",
    (lang) => {
      const href = (device: Device) =>
        links(page(lang, device)).filter((h) => h.startsWith("sms:"));
      expect(href("ios")).toEqual([`sms:${DOVO_PHONE.e164}&body=START`]);
      expect(href("android")).toEqual([`sms:${DOVO_PHONE.e164}?body=START`]);
      expect(href("phone")).toEqual([`sms:${DOVO_PHONE.e164}?body=START`]);
      // A computer cannot text: the words say what to do.
      expect(href("desktop")).toEqual([]);
    },
  );

  it.each(["en", "fr"] as const)("%s: the number is there to read on every device", (lang) => {
    for (const device of ["ios", "android", "phone", "desktop"] as const) {
      const html = page(lang, device).replaceAll("\u00A0", " ");
      expect(html, device).toContain(DOVO_PHONE.display);
    }
  });

  it.each(["en", "fr"] as const)(
    '%s: no way in that writes "Hi Dovo", which would not bring the texts back',
    (lang) => {
      for (const device of ["ios", "desktop"] as const) {
        const html = page(lang, device);
        expect(links(html).filter((h) => /\/start\b|wa\.me/.test(h))).toEqual([]);
      }
    },
  );

  it.each(["en", "fr"] as const)(
    "%s: says START is the word, that a lone CANCEL counts as STOP, and how to reach a person",
    (lang) => {
      const html = page(lang, "ios");
      expect(html).toContain("<strong>START</strong>");
      expect(html).toMatch(/CANCEL, END, QUIT/);
      expect(links(html)).toContain("mailto:support@heydovo.com");
      expect(links(html)).toContain("https://vendors.heydovo.com/");
      // Printed bold where it is the word to send, and the address a link: each found in its text.
      expect(STOP[lang].lead.split("START")).toHaveLength(2);
      expect(STOP[lang].person.text.split("support@heydovo.com")).toHaveLength(2);
      expect(html.match(/<h1/g)).toHaveLength(1);
    },
  );

  it("French never offers REPRENDRE as the word: only START brings the texts back (D-114)", () => {
    expect(JSON.stringify(STOP.fr)).toContain("«\u00A0Reprendre\u00A0» ne fonctionne pas");
  });
});
