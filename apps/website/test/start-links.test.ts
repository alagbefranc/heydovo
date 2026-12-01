import { describe, expect, it } from "vitest";

import { DOVO_PHONE, RCS_AGENT, WHATSAPP_NUMBER } from "../src/config/site";
import {
  SRC_PATTERN,
  buildStartLinks,
  cleanQuery,
  detectDevice,
  messagesKind,
  parseChannel,
  countableSrc,
  parseSrc,
  rcsHref,
  smsHref,
  startMessage,
  telHref,
  whatsappHref,
} from "../src/lib/start-links";
import { startView } from "../src/lib/start-page";

const UA = {
  iphone:
    "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
  ipad: "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
  android:
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  androidFirefox: "Mozilla/5.0 (Android 14; Mobile; rv:131.0) Gecko/131.0 Firefox/131.0",
  kaios:
    "Mozilla/5.0 (Mobile; LYF/F300B/LYF-F300B-001-01-15-130718-i;Android; rv:48.0) Gecko/48.0 Firefox/48.0 KAIOS/2.5",
  windows:
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
  mac: "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15",
} as const;

describe("parseSrc: kept only when it matches ^[a-z0-9_-]{1,40}$, dropped otherwise", () => {
  it.each([
    "nav",
    "hero",
    "poster_12",
    "shop-mama-kitchen",
    "a",
    "0",
    "-",
    "x".repeat(40),
    "flyer-2026-12",
    "a123456",
  ])("keeps %s", (src) => {
    expect(parseSrc(src)).toBe(src);
  });

  it.each([
    ["too long (41)", "x".repeat(41)],
    ["empty", ""],
    ["uppercase", "Poster"],
    ["all caps", "NAV"],
    ["script injection", "<script>alert(1)</script>"],
    ["attribute injection", 'nav" onclick="x'],
    ["external URL", "https://evil.example/phish"],
    ["protocol-relative URL", "//evil.example"],
    ["a different tag shape", "nav) (ref evil"],
    ["spaces", "my poster"],
    ["unicode letter", "café"],
    ["unicode lookalike (Cyrillic a)", "n\u0430v"],
    ["full-width letters", "ｎａｖ"],
    ["dotless i", "\u0131nstagram"],
    ["zero-width space", "nav\u200B"],
    ["emoji", "nav🙂"],
    ["trailing newline", "nav\n"],
    ["leading space", " nav"],
    ["percent-encoding left in", "nav%20x"],
    ["path traversal", "../nav"],
    ["dot", "a.b"],
  ])("drops %s", (_name, src) => {
    expect(parseSrc(src)).toBeNull();
  });

  it.each([
    ["a phone number", "4165550123"],
    ["a phone number inside a tag", "call-6475551234"],
    ["seven digits in a row", "a1234567"],
  ])(
    "keeps %s for the first message (the pattern is the contract) but never counts it",
    (_name, src) => {
      expect(parseSrc(src)).toBe(src);
      expect(countableSrc(parseSrc(src))).toBeNull();
    },
  );

  it("counts an ordinary tag, and a tag with six digits", () => {
    expect(countableSrc("poster-12")).toBe("poster-12");
    expect(countableSrc("shop-202612")).toBe("shop-202612");
    expect(countableSrc(null)).toBeNull();
  });

  it("drops a repeated src (ambiguous) and a missing one", () => {
    expect(parseSrc(["nav", "hero"])).toBeNull();
    expect(parseSrc(undefined)).toBeNull();
  });

  it("is the exact shape messaging-gateway accepts", () => {
    expect(SRC_PATTERN.source).toBe("^[a-z0-9_-]{1,40}$");
    expect(SRC_PATTERN.flags).toBe("");
  });
});

describe("parseChannel: rcs, sms or wa; anything else means device detection", () => {
  it.each(["rcs", "sms", "wa"] as const)("keeps %s", (ch) => {
    expect(parseChannel(ch)).toBe(ch);
  });

  it.each([
    "",
    "RCS",
    "whatsapp",
    "tel",
    "javascript:alert(1)",
    "https://wa.me/1",
    "wa ",
    ["wa", "sms"],
  ])("ignores %j", (ch) => {
    expect(parseChannel(ch)).toBeNull();
  });
});

describe("detectDevice", () => {
  it.each([
    [UA.iphone, "ios"],
    [UA.ipad, "ios"],
    [UA.android, "android"],
    [UA.androidFirefox, "android"],
    [UA.kaios, "android"],
    [UA.windows, "desktop"],
    [UA.mac, "desktop"],
    ["", "desktop"],
  ] as const)("%s -> %s", (ua, device) => {
    expect(detectDevice(ua)).toBe(device);
  });

  it("uses Chromium's low-entropy client hints when the user agent says nothing", () => {
    expect(detectDevice(null, { mobile: "?1", platform: '"Android"' })).toBe("android");
    expect(detectDevice("", { mobile: "?1", platform: '"Unknown"' })).toBe("phone");
    expect(detectDevice("", { mobile: "?0", platform: '"Windows"' })).toBe("desktop");
  });
});

describe("the pre-filled message", () => {
  it("carries the tag in the one fixed shape `(ref <src>)`, at the end", () => {
    expect(startMessage("en", "poster")).toBe("Hi Dovo (ref poster)");
    expect(startMessage("fr", "poster")).toBe("Bonjour Dovo (ref poster)");
    expect(startMessage("en", null)).toBe("Hi Dovo");
  });

  it("refuses a tag that was not validated", () => {
    expect(() => startMessage("en", "<b>")).toThrow();
  });
});

describe("links: built from config only", () => {
  const body = "Hi Dovo (ref poster)";
  const encoded = "Hi%20Dovo%20(ref%20poster)";

  it("sms: uses iOS's `&body=` on iPhones and RFC 5724's `?body=` elsewhere", () => {
    expect(smsHref("ios", body)).toBe(`sms:${DOVO_PHONE.e164}&body=${encoded}`);
    expect(smsHref("android", body)).toBe(`sms:${DOVO_PHONE.e164}?body=${encoded}`);
    expect(smsHref("phone", body)).toBe(`sms:${DOVO_PHONE.e164}?body=${encoded}`);
  });

  it("RCS: Google's agent deep link with Dovo's number as the SMS fallback", () => {
    expect(rcsHref(body)).toBe(
      `sms:${DOVO_PHONE.e164}?service_id=${encodeURIComponent(RCS_AGENT.id)}&body=${encoded}`,
    );
    expect(RCS_AGENT.id).toMatch(/@rbm\.goog$/);
  });

  it("WhatsApp: wa.me with the number's digits and the text", () => {
    expect(whatsappHref(body)).toBe(
      `https://wa.me/${WHATSAPP_NUMBER.e164.slice(1)}?text=${encoded}`,
    );
    expect(telHref()).toBe(`tel:${DOVO_PHONE.e164}`);
  });

  it("are all placeholders today, and flagged as such (the launch gate refuses production)", () => {
    expect(
      DOVO_PHONE.isPlaceholder && RCS_AGENT.isPlaceholder && WHATSAPP_NUMBER.isPlaceholder,
    ).toBe(true);
  });

  it("Open Messages: RCS on Android or when asked, plain sms: on iPhones, other phones or when asked", () => {
    expect(messagesKind("android", null)).toBe("rcs");
    expect(messagesKind("android", "sms")).toBe("sms");
    expect(messagesKind("android", "wa")).toBe("rcs");
    expect(messagesKind("ios", null)).toBe("sms");
    expect(messagesKind("ios", "rcs")).toBe("sms");
    expect(messagesKind("phone", null)).toBe("sms");
    expect(messagesKind("phone", "rcs")).toBe("rcs");
  });

  it("puts WhatsApp first only when ch=wa", () => {
    const wa = buildStartLinks({ lang: "en", device: "android", src: null, channel: "wa" });
    expect(wa.order).toEqual(["whatsapp", "messages"]);
    const none = buildStartLinks({ lang: "en", device: "android", src: null, channel: null });
    expect(none.order).toEqual(["messages", "whatsapp"]);
  });

  it("carries only the validated tags into the language switch and the QR code", () => {
    expect(cleanQuery("poster", "wa")).toBe("?src=poster&ch=wa");
    expect(cleanQuery(null, "sms")).toBe("?ch=sms");
    expect(cleanQuery(null, null)).toBe("");
  });
});

describe("startView: from the request to the page", () => {
  const ATTACKS = [
    "https://evil.example/",
    "//evil.example",
    "javascript:alert(1)",
    "<script>alert(1)</script>",
    '"><img src=x onerror=alert(1)>',
    "EVIL",
    "x".repeat(41),
    "évite",
  ];

  it.each(ATTACKS)("never lets %j reach a link, the QR code or the language switch", (src) => {
    for (const ua of [UA.iphone, UA.android, UA.windows]) {
      const { links, qrUrl } = startView("en", { src, ch: src }, new Headers({ "user-agent": ua }));
      const everything = [
        links.messages.href,
        links.whatsapp,
        links.tel,
        links.query,
        links.message,
        qrUrl,
      ].join(" ");
      expect(links.src).toBeNull();
      expect(links.channel).toBeNull();
      expect(everything).not.toContain("evil");
      expect(everything).not.toContain("script");
      expect(everything).not.toContain("onerror");
      expect(everything).not.toContain("(ref");
      expect(links.message).toBe("Hi Dovo");
      expect(qrUrl).toBe("https://www.heydovo.com/start");
    }
  });

  it("builds every phone link from config, with the tag only inside the message", () => {
    const iphone = startView("en", { src: "poster" }, new Headers({ "user-agent": UA.iphone }));
    expect(iphone.links.device).toBe("ios");
    expect(iphone.links.messages).toEqual({
      kind: "sms",
      href: `sms:${DOVO_PHONE.e164}&body=Hi%20Dovo%20(ref%20poster)`,
    });

    const android = startView(
      "fr",
      { src: "poster", ch: "sms" },
      new Headers({ "user-agent": UA.android }),
    );
    expect(android.links.messages.href).toBe(
      `sms:${DOVO_PHONE.e164}?body=Bonjour%20Dovo%20(ref%20poster)`,
    );
    expect(android.qrUrl).toBe("https://www.heydovo.com/fr/start?src=poster&ch=sms");

    for (const view of [iphone, android]) {
      for (const href of [view.links.messages.href, view.links.whatsapp, view.links.tel]) {
        expect(href).toMatch(
          /^(sms:\+1\d{10}[?&]|https:\/\/wa\.me\/1\d{10}\?text=|tel:\+1\d{10}$)/,
        );
      }
    }
  });

  it("lays a computer out with the QR code to this page and its validated tags", () => {
    const desktop = startView(
      "en",
      { src: "flyer", ch: "wa" },
      new Headers({ "user-agent": UA.mac }),
    );
    expect(desktop.links.device).toBe("desktop");
    expect(desktop.qrUrl).toBe("https://www.heydovo.com/start?src=flyer&ch=wa");
  });
});
