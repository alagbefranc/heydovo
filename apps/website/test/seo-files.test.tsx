import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { AnalyticsBeacon, BEACON_SRC } from "../src/components/AnalyticsBeacon";
import { JsonLd, serializeJsonLd, structuredData } from "../src/components/JsonLd";
import { buildEnvironment, isIndexable, visitorOrigin } from "../src/config/environment";
import {
  DOVO_PHONE,
  LEGAL_NAME,
  MAILING_ADDRESS,
  SECURITY_TXT_EXPIRES,
  WEB_ANALYTICS_TOKEN,
} from "../src/config/site";
import { en } from "../src/content/en";
import { fr } from "../src/content/fr";
import { LEGAL_DOCUMENTS } from "../src/content/legal";
import { type LocalePaths, PATHS } from "../src/lib/paths";
import { robotsTxt, sitemapPages, sitemapUrl, sitemapXml } from "../src/lib/crawl";
import { nonceFromCsp } from "../src/lib/nonce";
import { OG_IMAGES, absoluteUrl, landingMetadata } from "../src/lib/seo";
import { securityTxt } from "../src/lib/security-txt";

const DAY = 24 * 60 * 60 * 1000;

/** A made-up 32-character site tag, built so no secret-shaped literal sits in the file. */
const FAKE_SITE_TAG = "f".repeat(32);

describe("security.txt (RFC 9116)", () => {
  const body = securityTxt();
  const fields = new Map(
    body
      .trim()
      .split("\n")
      .map((line) => {
        const at = line.indexOf(": ");
        return [line.slice(0, at), line.slice(at + 2)] as const;
      }),
  );

  it("has Contact, Expires, Preferred-Languages, Canonical and Policy", () => {
    expect(fields.get("Contact")).toBe("mailto:security@heydovo.com");
    expect(fields.get("Expires")).toBe(SECURITY_TXT_EXPIRES);
    expect(fields.get("Preferred-Languages")).toBe("en, fr");
    expect(fields.get("Canonical")).toBe("https://www.heydovo.com/.well-known/security.txt");
    expect(fields.get("Policy")).toBe("https://www.heydovo.com/security");
    expect(body.endsWith("\n")).toBe(true);
  });

  it("expires at an RFC 3339 time less than a year from now, and this test fails 30 days before it does", () => {
    expect(SECURITY_TXT_EXPIRES).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/);
    const expires = Date.parse(SECURITY_TXT_EXPIRES);
    const left = expires - Date.now();
    // Renew it (src/config/site.ts SECURITY_TXT_EXPIRES), to a date under a year ahead.
    expect(left, "security.txt expires within 30 days: renew it").toBeGreaterThan(30 * DAY);
    expect(left, "RFC 9116 recommends less than a year").toBeLessThanOrEqual(366 * DAY);
  });
});

describe("robots.txt and the sitemap", () => {
  it("every page the site can list, published or not, passes the sitemap's URL check", () => {
    const keys: (keyof LocalePaths)[] = [
      "home",
      "start",
      "terms",
      "privacy",
      "refunds",
      "vendorTerms",
      "security",
      "stop",
    ];
    const paths: string[] = [
      ...(["en", "fr"] as const).flatMap((lang) => keys.map((key) => PATHS[lang][key])),
      ...LEGAL_DOCUMENTS.flatMap((doc) => [doc.paths.en, doc.paths.fr]),
    ];
    expect(paths.length).toBeGreaterThan(8);
    for (const path of paths) expect(() => sitemapUrl(absoluteUrl(path)), path).not.toThrow();
  });

  it("accepts only plain https URLs in the sitemap, and throws on anything else", () => {
    expect(sitemapUrl("https://www.heydovo.com/fr/terms")).toBe("https://www.heydovo.com/fr/terms");
    for (const bad of [
      "http://www.heydovo.com/",
      "https://www.heydovo.com/a&b",
      "https://www.heydovo.com/<x>",
      'https://www.heydovo.com/"',
      "https://www.heydovo.com/?q=1",
      "javascript:alert(1)",
      "https://WWW.heydovo.com/",
    ]) {
      expect(() => sitemapUrl(bad)).toThrow(/refusing a URL/);
    }
  });

  it("lets crawlers fetch staging and local pages, so they read the noindex, and names no sitemap", () => {
    for (const env of ["staging", "local"] as const) {
      const robots = robotsTxt(env);
      expect(robots).toContain("User-agent: *\nAllow: /\n");
      expect(robots).not.toContain("Disallow");
      expect(robots).not.toContain("Sitemap:");
    }
  });

  it("allows everything on production and names the sitemap", () => {
    expect(robotsTxt("production")).toBe(
      "User-agent: *\nAllow: /\n\nSitemap: https://www.heydovo.com/sitemap.xml\n",
    );
    expect(isIndexable("production")).toBe(true);
    expect(isIndexable("staging")).toBe(false);
  });

  it("lists both languages with hreflang alternates, and no draft or pending page", () => {
    const xml = sitemapXml();
    const paths = sitemapPages().map((p) => p.path);
    expect(paths).toEqual([
      "/",
      "/fr",
      "/start",
      "/fr/start",
      "/security",
      "/fr/security",
      "/stop",
      "/fr/stop",
    ]);
    for (const legal of ["/terms", "/privacy", "/refunds", "/vendor-terms"]) {
      expect(xml).not.toContain(`https://www.heydovo.com${legal}<`);
      expect(xml).not.toContain(`https://www.heydovo.com/fr${legal}<`);
    }
    expect(xml.match(/<url>/g)).toHaveLength(8);
    expect(xml.match(/hreflang="en-CA"/g)).toHaveLength(8);
    expect(xml.match(/hreflang="fr-CA"/g)).toHaveLength(8);
    expect(xml.match(/hreflang="x-default"/g)).toHaveLength(8);
    expect(xml).toContain(
      '<loc>https://www.heydovo.com/fr/start</loc>\n    <xhtml:link rel="alternate" hreflang="en-CA" href="https://www.heydovo.com/start"/>',
    );
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>')).toBe(true);
  });
});

describe("the build environment", () => {
  it("defaults to local (never production) when nothing was inlined", () => {
    expect(buildEnvironment()).toBe("local");
  });

  it("sends a staging visitor's QR code to staging, everyone else's to www", () => {
    expect(visitorOrigin("staging")).toBe("https://www-staging.heydovo.com");
    expect(visitorOrigin("production")).toBe("https://www.heydovo.com");
    expect(visitorOrigin("local")).toBe("https://www.heydovo.com");
  });
});

describe("JSON-LD (research.md §8.4)", () => {
  it.each(["en", "fr"] as const)(
    "%s: Organization and WebSite only, no placeholder stated as fact",
    (lang) => {
      const data = structuredData(lang);
      const graph = data["@graph"] as Record<string, unknown>[];
      expect(graph.map((n) => n["@type"])).toEqual(["Organization", "WebSite"]);
      const json = JSON.stringify(data);
      expect(json).not.toMatch(/FAQPage|LocalBusiness|HowTo|AggregateRating|Review|SearchAction/);
      expect(LEGAL_NAME.isPlaceholder).toBe(true);
      expect(json).not.toContain("legalName");
      expect(json).not.toContain(LEGAL_NAME.value);
      expect(json).not.toContain(MAILING_ADDRESS.value);
      expect(json).not.toContain(DOVO_PHONE.e164);
      expect(json).not.toContain("telephone");
      expect(json).not.toContain("logo");
      expect(json).not.toContain("sameAs");
      expect(graph[1]?.["inLanguage"]).toBe(lang === "fr" ? "fr-CA" : "en-CA");
    },
  );

  it("is serialised so it can never close its script element", () => {
    const out = serializeJsonLd({
      a: "</script><script>alert(1)</script>",
      b: "x & y",
      c: "\u2028",
    });
    expect(out).not.toMatch(/[<>&\u2028]/);
    expect(JSON.parse(out)).toEqual({
      a: "</script><script>alert(1)</script>",
      b: "x & y",
      c: "\u2028",
    });
  });

  it("renders as a data block carrying the request's nonce", () => {
    const html = renderToStaticMarkup(<JsonLd lang="en" nonce="m6ohQmUsqKkvw71gbIekzg==" />);
    expect(html).toMatch(
      /^<script type="application\/ld\+json" nonce="m6ohQmUsqKkvw71gbIekzg==">\{.*\}<\/script>$/,
    );
    const inner = html.replace(/^<script[^>]*>/, "").replace(/<\/script>$/, "");
    expect(JSON.parse(inner)).toEqual(structuredData("en"));
  });
});

describe("Cloudflare Web Analytics (off unless configured)", () => {
  const NONCE = "m6ohQmUsqKkvw71gbIekzg==";

  it("is off today: no site token is configured", () => {
    expect(WEB_ANALYTICS_TOKEN).toBeNull();
    expect(
      renderToStaticMarkup(<AnalyticsBeacon token={WEB_ANALYTICS_TOKEN} nonce={NONCE} />),
    ).toBe("");
  });

  it("when a token is set, renders the beacon with this request's nonce", () => {
    const html = renderToStaticMarkup(<AnalyticsBeacon token={FAKE_SITE_TAG} nonce={NONCE} />);
    expect(html).toBe(
      `<script defer="" src="${BEACON_SRC}" nonce="${NONCE}" data-cf-beacon="{&quot;token&quot;:&quot;${FAKE_SITE_TAG}&quot;,&quot;spa&quot;:false}"></script>`,
    );
    expect(BEACON_SRC).toBe("https://static.cloudflareinsights.com/beacon.min.js");
  });

  it("never renders without a nonce (it could not run) or with a malformed token", () => {
    expect(renderToStaticMarkup(<AnalyticsBeacon token={FAKE_SITE_TAG} nonce={null} />)).toBe("");
    expect(
      renderToStaticMarkup(<AnalyticsBeacon token={'x" onload="alert(1)'} nonce={NONCE} />),
    ).toBe("");
  });

  it("reads the nonce from the request's CSP", () => {
    expect(nonceFromCsp(`script-src 'self' 'nonce-${NONCE}' 'strict-dynamic'`)).toBe(NONCE);
    expect(nonceFromCsp("script-src 'self'")).toBeNull();
    expect(nonceFromCsp(null)).toBeNull();
  });
});

/** A JPEG's pixel size, from its first start-of-frame marker. */
function jpegSize(bytes: Buffer): { width: number; height: number } {
  let at = 2;
  while (at < bytes.length) {
    const marker = bytes[at + 1] ?? 0;
    const length = bytes.readUInt16BE(at + 2);
    if (marker >= 0xc0 && marker <= 0xc3) {
      return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
    }
    at += 2 + length;
  }
  throw new Error("no frame");
}

describe("Open Graph and Twitter cards", () => {
  it.each(["en", "fr"] as const)("%s: the image file is a 1200 x 630 JPEG under 200 KB", (lang) => {
    const bytes = readFileSync(
      fileURLToPath(new URL(`../public${OG_IMAGES[lang].url}`, import.meta.url)),
    );
    expect(jpegSize(bytes)).toEqual({ width: 1200, height: 630 });
    expect(bytes.length).toBeLessThan(200 * 1024);
  });

  it.each([en, fr])("$lang: a 1200 x 630 image with the headline, as a large card", (copy) => {
    const meta = landingMetadata(copy);
    const image = OG_IMAGES[copy.lang];
    expect(image).toMatchObject({ width: 1200, height: 630 });
    expect(image.alt).toContain(copy.hero.lead);
    expect(image.alt).toContain(copy.hero.echo);
    expect(meta.openGraph).toMatchObject({
      images: [{ url: `https://www.heydovo.com${image.url}`, width: 1200, height: 630 }],
    });
    expect(meta.twitter).toMatchObject({ card: "summary_large_image" });
    expect(meta.robots).toBeUndefined();
  });
});
