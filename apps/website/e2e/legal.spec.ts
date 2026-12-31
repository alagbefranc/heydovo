import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

/**
 * The legal pages and their French twins, the security note, and the plain-text files
 * (security.txt, robots.txt, sitemap.xml) on the built Worker: until approved text arrives, the
 * not-in-effect banner and noindex (D-066; the drafts are not in this repository), the version row, hreflang, axe, the CSP, and the headers.
 */

const STATIC_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
} as const;

const NON_HTML_CSP = "default-src 'none'; frame-ancestors 'none'";

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

async function watchCsp(page: Page): Promise<string[]> {
  const fromConsole: string[] = [];
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (msg) => {
    if (/Content[- ]Security[- ]Policy|Refused to (load|execute|apply)/i.test(msg.text())) {
      fromConsole.push(msg.text());
    }
  });
  return fromConsole;
}

async function axe(page: Page): Promise<string[]> {
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  return results.violations.map(
    (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
  );
}

/**
 * What the server under test was built for: ENVIRONMENT=local when Playwright builds it (the
 * default), or set ENVIRONMENT with E2E_BASE_URL (staging, production). Only production is indexed,
 * and only production has approved legal text (the launch gate).
 */
const ENVIRONMENT = process.env["ENVIRONMENT"] ?? "local";
const INDEXABLE = ENVIRONMENT === "production";

async function expectIndexing(page: Page, headers: Record<string, string>): Promise<void> {
  if (INDEXABLE) {
    expect(headers["x-robots-tag"]).toBeUndefined();
    await expect(page.locator('meta[name="robots"]')).toHaveCount(0);
  } else {
    expect(headers["x-robots-tag"]).toBe("noindex, nofollow");
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);
  }
}

const LEGAL = [
  { slug: "terms", en: "Terms of Service", fr: "Conditions d’utilisation" },
  { slug: "privacy", en: "Privacy Policy", fr: "Politique de confidentialité" },
  {
    slug: "refunds",
    en: "Refund and Cancellation Policy",
    fr: "Politique de remboursement et d’annulation",
  },
  { slug: "vendor-terms", en: "Vendor Terms", fr: "Conditions des commerçants" },
] as const;

const PENDING = {
  en: {
    lang: "en-CA",
    banner: "DRAFT, not in effect",
    version: "Under legal review",
    notInEffect: "Not in effect",
    appears: "will appear here",
  },
  fr: {
    lang: "fr-CA",
    banner: "ÉBAUCHE, pas en vigueur",
    version: "En cours de revue juridique",
    notInEffect: "Pas en vigueur",
    appears: "sera publié ici",
  },
} as const;

for (const doc of LEGAL) {
  for (const lang of ["en", "fr"] as const) {
    const path = lang === "fr" ? `/fr/${doc.slug}` : `/${doc.slug}`;
    test(`${path}: the page's layout, its version row and, until approved, the not-in-effect banner`, async ({
      page,
    }) => {
      const fromConsole = await watchCsp(page);
      const response = await page.goto(path, { waitUntil: "load" });
      expect(response?.status()).toBe(200);
      const headers = response?.headers() ?? {};
      for (const [name, value] of Object.entries(STATIC_HEADERS))
        expect(headers[name], name).toBe(value);
      expect(headers["content-security-policy"]).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
      await expectIndexing(page, headers);

      const expected = PENDING[lang];
      await expect(page.locator("html")).toHaveAttribute("lang", expected.lang);
      await expect(page.locator("h1")).toHaveText(doc[lang]);
      await expect(page.locator(".legal__meta")).toBeVisible();
      if (INDEXABLE) {
        await expect(page.locator(".legal__draft")).toHaveCount(0);
        await expect(page.locator("h2[id^=section-]").first()).toBeVisible();
      } else {
        await expect(page.locator(".legal__draft")).toBeVisible();
        await expect(page.locator(".legal__draft")).toContainText(expected.banner);
        await expect(page.locator(".legal__draft")).toContainText(expected.appears);
        await expect(page.locator(".legal__meta")).toContainText(expected.version);
        await expect(page.locator(".legal__meta")).toContainText(expected.notInEffect);
        await expect(page.locator("[data-version]")).toHaveAttribute("data-version", "pending");
        await expect(page.locator(".legal__contact a")).toHaveAttribute(
          "href",
          "mailto:support@heydovo.com",
        );
      }

      // hreflang to the twin, canonical to itself.
      await expect(page.locator('link[rel="canonical"]')).toHaveAttribute(
        "href",
        `https://www.heydovo.com${path}`,
      );
      await expect(page.locator('link[rel="alternate"][hreflang="fr-CA"]')).toHaveAttribute(
        "href",
        `https://www.heydovo.com/fr/${doc.slug}`,
      );

      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      expect(await axe(page)).toEqual([]);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
      expect(fromConsole).toEqual([]);
      const body = (await response?.text()) ?? "";
      expect(body).not.toMatch(/\sstyle="/);
      expect(body).not.toContain("<style");
      // No draft's open points ever reach a page.
      expect(body).not.toMatch(/\[(OWNER|LAWYER|ACCOUNTANT)/);
    });
  }
}

test("a legal page prints as the document alone", async ({ page }) => {
  await page.goto("/terms");
  await page.emulateMedia({ media: "print" });
  await expect(page.locator(".hd-header")).toBeHidden();
  await expect(page.locator("footer.footer")).toBeHidden();
  await expect(page.locator("h1")).toBeVisible();
  if (!INDEXABLE) await expect(page.locator(".legal__draft")).toBeVisible();
});

for (const path of ["/security", "/fr/security"]) {
  test(`${path}: the disclosure note security.txt points to`, async ({ page }) => {
    const fromConsole = await watchCsp(page);
    const response = await page.goto(path, { waitUntil: "load" });
    expect(response?.status()).toBe(200);
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator('a[href="mailto:security@heydovo.com"]')).toBeVisible();
    await expect(page.locator('a[href="/.well-known/security.txt"]')).toBeVisible();
    expect(await axe(page)).toEqual([]);
    expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    expect(fromConsole).toEqual([]);
  });
}

for (const path of ["/stop", "/fr/stop"]) {
  test(`${path}: where the reply to STOP sends people (D-111)`, async ({ page }) => {
    const fromConsole = await watchCsp(page);
    const response = await page.goto(path, { waitUntil: "load" });
    expect(response?.status()).toBe(200);
    expect(response?.headers()["cache-control"]).toBe("private, no-store");
    await expect(page.locator("h1")).toHaveCount(1);
    await expect(page.locator('a[href="mailto:support@heydovo.com"]')).toBeVisible();
    // On a phone, one button that writes START; on a computer, the words alone.
    const agent = await page.evaluate(() => navigator.userAgent);
    const texts = page.locator('main a[href^="sms:"]');
    if (/iPhone|iPad|Android/.test(agent)) {
      await expect(texts).toHaveCount(1);
      await expect(texts).toHaveAttribute("href", /body=START$/);
      expect((await texts.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(44);
    } else {
      await expect(texts).toHaveCount(0);
    }
    // The page never scrolls sideways.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
      ),
    ).toBeLessThanOrEqual(0);
    expect(await axe(page)).toEqual([]);
    expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    expect(fromConsole).toEqual([]);
  });
}

test.describe("the plain-text files", () => {
  test("security.txt is served, RFC 9116, not expired, with the locked-down CSP", async ({
    request,
  }) => {
    const res = await request.get("/.well-known/security.txt");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toBe("text/plain; charset=utf-8");
    expect(res.headers()["content-security-policy"]).toBe(NON_HTML_CSP);
    for (const [name, value] of Object.entries(STATIC_HEADERS))
      expect(res.headers()[name], name).toBe(value);
    const body = await res.text();
    expect(body).toContain("Contact: mailto:security@heydovo.com\n");
    expect(body).toContain("Preferred-Languages: en, fr\n");
    expect(body).toContain("Canonical: https://www.heydovo.com/.well-known/security.txt\n");
    expect(body).toContain("Policy: https://www.heydovo.com/security\n");
    const expires = /^Expires: (.+)$/m.exec(body)?.[1] ?? "";
    expect(Date.parse(expires) - Date.now()).toBeGreaterThan(30 * 24 * 60 * 60 * 1000);
  });

  test("robots.txt lets crawlers in, so they read noindex outside production", async ({
    request,
  }) => {
    const res = await request.get("/robots.txt");
    expect(res.status()).toBe(200);
    const robots = await res.text();
    expect(robots).toContain("User-agent: *\nAllow: /\n");
    expect(robots).not.toContain("Disallow");
    if (INDEXABLE) {
      expect(robots).toContain("Sitemap: https://www.heydovo.com/sitemap.xml");
      expect(res.headers()["x-robots-tag"]).toBeUndefined();
    } else {
      expect(robots).not.toContain("Sitemap:");
      expect(res.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    }
    expect(res.headers()["content-security-policy"]).toBe(NON_HTML_CSP);
  });

  test("sitemap.xml lists both languages with hreflang", async ({ request }) => {
    const res = await request.get("/sitemap.xml");
    expect(res.status()).toBe(200);
    expect(res.headers()["content-type"]).toBe("application/xml; charset=utf-8");
    const xml = await res.text();
    expect(xml).toContain("<loc>https://www.heydovo.com/fr</loc>");
    expect(xml).toContain('hreflang="fr-CA" href="https://www.heydovo.com/fr/start"');
    expect(xml).not.toContain("/terms<");
  });
});

test.describe("the home page's structured data and card", () => {
  for (const path of ["/", "/fr"]) {
    test(`${path}: Organization and WebSite JSON-LD with the nonce, and a large card image`, async ({
      page,
    }) => {
      const response = await page.goto(path);
      const csp = response?.headers()["content-security-policy"] ?? "";
      const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
      const html = (await response?.text()) ?? "";
      const tag = /<script type="application\/ld\+json" nonce="([^"]+)">([^<]*)<\/script>/.exec(
        html,
      );
      expect(tag?.[1]).toBe(nonce);
      const data = JSON.parse(tag?.[2] ?? "{}") as { "@graph": { "@type": string }[] };
      expect(data["@graph"].map((n) => n["@type"])).toEqual(["Organization", "WebSite"]);
      await expect(page.locator('meta[property="og:image"]')).toHaveAttribute(
        "content",
        path === "/"
          ? "https://www.heydovo.com/images/og-en.jpg"
          : "https://www.heydovo.com/images/og-fr.jpg",
      );
      await expect(page.locator('meta[name="twitter:card"]')).toHaveAttribute(
        "content",
        "summary_large_image",
      );
      // Analytics is off until a site token is configured.
      await expect(page.locator('script[src*="cloudflareinsights"]')).toHaveCount(0);
    });
  }
});
