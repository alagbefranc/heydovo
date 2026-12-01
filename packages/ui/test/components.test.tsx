import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  BrandHeader,
  ConversationThread,
  Eyebrow,
  HeyDovoTheme,
  LanguageToggle,
  PhotoTile,
  type ThreadMessage,
  TwoToneHeading,
  Wordmark,
} from "../src/index";

/** The strict CSP has no 'unsafe-inline' for styles: server markup must carry no style attribute. */
function expectNoInlineStyle(html: string): void {
  expect(html).not.toMatch(/\sstyle=/);
}

describe("Wordmark", () => {
  it("is real text with a decorative mark", () => {
    const html = renderToStaticMarkup(<Wordmark />);
    expect(html).toContain(">hey dovo<");
    expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    expectNoInlineStyle(html);
  });
});

describe("LanguageToggle", () => {
  const html = renderToStaticMarkup(
    <LanguageToggle current="en" hrefs={{ en: "/", fr: "/fr" }} label="Language" />,
  );

  it("links to both language twins with hreflang", () => {
    expect(html).toContain('<nav class="hd-lang" aria-label="Language">');
    expect(html).toMatch(/href="\/" lang="en" hrefLang="en-CA" aria-current="page"/i);
    expect(html).toMatch(/href="\/fr" lang="fr" hrefLang="fr-CA"/i);
  });

  it("marks only the current language as the current page", () => {
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
  });

  it("names each link starting with its visible text (WCAG 2.5.3)", () => {
    expect(html).toContain('>FR<span class="hd-vh"> (Français)</span></a>');
    expect(html).toContain('>EN<span class="hd-vh"> (English)</span></a>');
  });

  it("switches the current language in French", () => {
    const fr = renderToStaticMarkup(
      <LanguageToggle current="fr" hrefs={{ en: "/", fr: "/fr" }} label="Langue" />,
    );
    expect(fr).toMatch(/href="\/fr"[^>]*aria-current="page"/);
    expect(fr).not.toMatch(/href="\/"[^>]*aria-current/);
  });
});

describe("Eyebrow", () => {
  it("is a paragraph with a hidden wayfinding dot", () => {
    const html = renderToStaticMarkup(<Eyebrow align="center">How it works</Eyebrow>);
    expect(html).toBe(
      '<p class="hd-eyebrow hd-eyebrow--center"><span class="hd-eyebrow__dot" aria-hidden="true"></span>How it works</p>',
    );
  });
});

describe("TwoToneHeading", () => {
  it("puts the grey phrase on its own line, separated by a space for screen readers", () => {
    const html = renderToStaticMarkup(
      <TwoToneHeading level={1} id="t" lead="Order by text." echo="Book a plumber the same way." />,
    );
    expect(html).toBe(
      '<h1 id="t" class="hd-two-tone">Order by text. <span class="hd-two-tone__echo hd-two-tone__echo--echo">Book a plumber the same way.</span></h1>',
    );
  });

  it("renders a one-colour heading at the level asked", () => {
    const html = renderToStaticMarkup(<TwoToneHeading level={2} lead="Questions" />);
    expect(html).toBe('<h2 class="hd-two-tone">Questions</h2>');
  });

  it("uses the muted tone on the tint", () => {
    const html = renderToStaticMarkup(
      <TwoToneHeading level={2} lead="a" echo="b" echoTone="muted" />,
    );
    expect(html).toContain("hd-two-tone__echo--muted");
  });
});

describe("PhotoTile", () => {
  const base = {
    src: "/images/a-264.webp",
    width: 264,
    height: 330,
    alt: "A woman lifts plantains out of a bag.",
  };

  it("is lazy by default with its intrinsic size set", () => {
    const html = renderToStaticMarkup(<PhotoTile {...base} />);
    expect(html).toContain('width="264"');
    expect(html).toContain('height="330"');
    expect(html).toContain('loading="lazy"');
    expect(html).not.toContain("fetchpriority");
    expectNoInlineStyle(html);
  });

  it("loads the first screen's image eagerly at high priority", () => {
    const html = renderToStaticMarkup(
      <PhotoTile
        {...base}
        priority
        srcSet="/images/a-264.webp 264w, /images/a-528.webp 528w"
        sizes="264px"
      />,
    );
    expect(html).toContain('loading="eager"');
    expect(html).toMatch(/fetchPriority="high"/i);
    expect(html).toMatch(/srcSet="\/images\/a-264.webp 264w, \/images\/a-528.webp 528w"/i);
  });

  it("refuses an empty alt text", () => {
    expect(() => renderToStaticMarkup(<PhotoTile {...base} alt="  " />)).toThrow(/alt text/);
  });
});

describe("ConversationThread", () => {
  const messages: ThreadMessage[] = [
    { from: "customer", text: "milk and rice please" },
    {
      from: "dovo",
      receipt: {
        intro: "Here's the order:",
        items: [
          { label: "Long-grain rice, 5 kg", cents: 1499 },
          { label: "Milk × 2", cents: 398 },
        ],
        fees: [
          { label: "Service fee", cents: 250 },
          { label: "Tax", cents: 36 },
        ],
        totalLabel: "Total, from your wallet",
        question: "Want me to place it?",
      },
    },
    { from: "system", text: "PIN entered on heydovo.com" },
    { from: "dovo", text: "Paid and placed." },
  ];
  const props = {
    name: "Dovo",
    subtitle: "AI assistant · by text",
    badge: "Example order",
    listLabel: "Example order, as a conversation",
    senders: { customer: "You", dovo: "Dovo" },
    messages,
    caption: "Amounts are examples.",
  };

  it("labels the example and each sender, and computes the total from the lines", () => {
    const html = renderToStaticMarkup(<ConversationThread locale="en-CA" {...props} />);
    expect(html).toContain('aria-label="Example order, as a conversation"');
    expect(html).toContain("Example order");
    expect(html).toContain('<span class="hd-msg__sender">You</span>');
    expect(html).toContain('<span class="hd-msg__sender">Dovo</span>');
    expect(html).toContain("<dd>$14.99</dd>");
    expect(html).toContain("<dt>Total, from your wallet</dt><dd>$21.83</dd>");
    expect(html).toContain('<li class="hd-thread__system">PIN entered on heydovo.com</li>');
    expectNoInlineStyle(html);
  });

  it("formats French amounts", () => {
    const html = renderToStaticMarkup(<ConversationThread locale="fr-CA" {...props} />);
    expect(html).toContain("<dd>14,99\u00A0$</dd>");
    expect(html).toContain("21,83\u00A0$");
  });
});

describe("BrandHeader", () => {
  const html = renderToStaticMarkup(
    <HeyDovoTheme>
      <BrandHeader
        homeHref="/"
        homeSuffix=", home"
        links={[{ href: "#how", label: "How it works" }]}
        linksLabel="Main"
        languageToggle={
          <LanguageToggle current="en" hrefs={{ en: "/", fr: "/fr" }} label="Language" />
        }
        cta={{ href: "/start?src=nav", label: "Text Dovo" }}
        skipLink={{ href: "#main", label: "Skip to content" }}
      />
    </HeyDovoTheme>,
  );

  it("starts with a skip link", () => {
    expect(html.indexOf("Skip to content")).toBeLessThan(html.indexOf("<header"));
    expect(html).toContain('<a class="hd-skip" href="#main">');
  });

  it("names the home link by its visible wordmark", () => {
    expect(html).toMatch(/<a class="hd-header__home" href="\/">.*hey dovo.*, home/);
  });

  it("renders the lime Text Dovo action as an Astryx primary button link", () => {
    expect(html).toMatch(
      /<a class="astryx-button[^"]*"[^>]*data-variant="primary"[^>]*href="\/start\?src=nav"/,
    );
  });

  it("renders no empty navigation when there are no in-page links", () => {
    const bare = renderToStaticMarkup(
      <BrandHeader
        homeHref="/"
        homeSuffix=", home"
        links={[]}
        linksLabel="Main"
        languageToggle={null}
        cta={{ href: "/start?src=nav", label: "Text Dovo" }}
        skipLink={{ href: "#main", label: "Skip to content" }}
      />,
    );
    expect(bare).not.toContain('aria-label="Main"');
    expect(bare).toContain('<span class="hd-header__links" aria-hidden="true"></span>');
  });

  it("leaves the lime action out on a page whose own main button is lime (/start)", () => {
    const noCta = renderToStaticMarkup(
      <BrandHeader
        homeHref="/"
        homeSuffix=", home"
        links={[]}
        linksLabel="Main"
        languageToggle={<a href="/fr/start">Français</a>}
        skipLink={{ href: "#main", label: "Skip to content" }}
      />,
    );
    expect(noCta).not.toContain('data-variant="primary"');
    expect(noCta).toContain('<a href="/fr/start">Français</a>');
  });

  it("is themed by the built Hey Dovo theme in light mode with no inline styles", () => {
    expect(html).toContain('data-astryx-theme="heydovo"');
    expect(html).toContain('data-theme="light"');
    expectNoInlineStyle(html);
  });
});
