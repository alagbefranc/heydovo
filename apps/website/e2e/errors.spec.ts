import AxeBuilder from "@axe-core/playwright";
import { type Page, expect, test } from "@playwright/test";

/**
 * Missing pages and paths the site does not serve: a themed 404 in the path's language under the
 * same nonce CSP, with every security header, and the unused image optimizer closed.
 */

const STATIC_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
} as const;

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

const MISSING = [
  {
    path: "/does-not-exist",
    lang: "en-CA",
    h1: "We can’t find that page. Dovo can still help by text.",
  },
  {
    path: "/fr/page-introuvable",
    lang: "fr-CA",
    h1: "Cette page est introuvable. Dovo peut quand même vous aider par texto.",
  },
  {
    path: "/terms/old-version",
    lang: "en-CA",
    h1: "We can’t find that page. Dovo can still help by text.",
  },
] as const;

for (const target of MISSING) {
  test(`a missing page (${target.path}) is a themed 404 in its language`, async ({ page }) => {
    const fromConsole = await watchCsp(page);
    const response = await page.goto(target.path, { waitUntil: "networkidle" });
    expect(response?.status()).toBe(404);

    const headers = response?.headers() ?? {};
    for (const [name, value] of Object.entries(STATIC_HEADERS))
      expect(headers[name], name).toBe(value);
    const csp = headers["content-security-policy"] ?? "";
    expect(csp).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
    expect(csp).not.toContain("unsafe");

    await expect(page.locator("html")).toHaveAttribute("lang", target.lang);
    await expect(page.locator("html")).toHaveAttribute("data-astryx-theme", "heydovo");
    await expect(page.locator("h1")).toHaveText(target.h1);
    // Styled: the theme's display face and the sticky header are applied.
    expect(await page.locator("h1").evaluate((h) => getComputedStyle(h).fontWeight)).toBe("500");
    expect(await page.locator(".hd-header").evaluate((h) => getComputedStyle(h).position)).toBe(
      "sticky",
    );
    await expect(page.locator('meta[name="robots"]')).toHaveCount(1);
    await expect(page.locator('meta[name="robots"]')).toHaveAttribute("content", /noindex/);

    expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    expect(fromConsole).toEqual([]);
    // No style attribute or <style> in the server's HTML. (Next.js's route announcer gets one from
    // script at runtime, through the CSSOM, which the CSP allows.)
    const body = (await response?.text()) ?? "";
    expect(body).not.toMatch(/\sstyle="/);
    expect(body).not.toContain("<style");

    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations.map((v) => v.id)).toEqual([]);
  });
}

test("the unused image optimizer answers 404 with every security header", async ({ request }) => {
  for (const path of [
    "/_next/image?url=%2Fimages%2Fsaturday-kitchen-264.webp&w=640&q=75",
    "/_next/image",
  ]) {
    const res = await request.get(path);
    expect(res.status(), path).toBe(404);
    for (const [name, value] of Object.entries(STATIC_HEADERS)) {
      expect(res.headers()[name], `${name} on ${path}`).toBe(value);
    }
    expect(res.headers()["content-security-policy"], path).toBe(
      "default-src 'none'; frame-ancestors 'none'",
    );
  }
});

test("a router prefetch (RSC) carries the page CSP and every security header", async ({
  request,
}) => {
  const res = await request.get("/fr", { headers: { rsc: "1", "next-router-prefetch": "1" } });
  expect(res.status()).toBe(200);
  for (const [name, value] of Object.entries(STATIC_HEADERS))
    expect(res.headers()[name], name).toBe(value);
  expect(res.headers()["content-security-policy"]).toMatch(/'nonce-[A-Za-z0-9+/=]+'/);
});
