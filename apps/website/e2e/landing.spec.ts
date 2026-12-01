import AxeBuilder from "@axe-core/playwright";
import { type Page, type Response, expect, test } from "@playwright/test";

/**
 * The landing pages, English and French, at every project's width: they render, pass axe
 * (WCAG 2.2 AA) with zero violations, raise no CSP violation, set no cookie, register no service
 * worker, give every image alt text and a size, and send the decided headers and hreflang links.
 */

const ORIGIN = "https://www.heydovo.com";

const PAGES = [
  {
    path: "/",
    lang: "en-CA",
    h1: "Order from your African grocer by text. Book a plumber the same way.",
    canonical: ORIGIN,
    twin: "/fr",
  },
  {
    path: "/fr",
    lang: "fr-CA",
    h1: "Commandez à votre épicerie africaine par texto. Réservez un plombier de la même façon.",
    canonical: `${ORIGIN}/fr`,
    twin: "/",
  },
] as const;

const STATIC_HEADERS = {
  "strict-transport-security": "max-age=31536000; includeSubDomains",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "strict-origin-when-cross-origin",
  "permissions-policy": "camera=(), microphone=(), geolocation=(), payment=()",
} as const;

interface Watch {
  violations: string[];
  consoleProblems: string[];
}

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

/** Records CSP violations (the DOM event and the console) and console errors from the first byte. */
async function watch(page: Page): Promise<Watch> {
  const w: Watch = { violations: [], consoleProblems: [] };
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations?.push(
        `${e.violatedDirective} ${e.blockedURI} ${e.sourceFile}:${String(e.lineNumber)}`,
      );
    });
  });
  page.on("console", (msg) => {
    const text = msg.text();
    if (/Content[- ]Security[- ]Policy|Refused to (load|execute|apply)/i.test(text)) {
      w.violations.push(`console: ${text}`);
    } else if (msg.type() === "error") {
      w.consoleProblems.push(text);
    }
  });
  page.on("pageerror", (error) => w.consoleProblems.push(`pageerror: ${error.message}`));
  return w;
}

/** Scrolls through the page so every lazy image loads, and opens every question. */
async function exercise(page: Page): Promise<void> {
  await page.evaluate(async () => {
    for (let y = 0; y < document.body.scrollHeight; y += 400) {
      window.scrollTo(0, y);
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
    window.scrollTo(0, 0);
  });
  const closed = page.locator("details:not([open]) > summary");
  while ((await closed.count()) > 0) {
    await closed.first().click();
  }
  await page.waitForLoadState("networkidle");
}

async function cspViolations(page: Page, w: Watch): Promise<string[]> {
  const fromDom = await page.evaluate(() => window.__cspViolations ?? []);
  return [...fromDom, ...w.violations];
}

for (const target of PAGES) {
  test.describe(`landing page ${target.path}`, () => {
    let response: Response | null;
    let w: Watch;

    test.beforeEach(async ({ page }) => {
      w = await watch(page);
      response = await page.goto(target.path, { waitUntil: "load" });
    });

    test("renders in its language", async ({ page }) => {
      expect(response?.status()).toBe(200);
      await expect(page.locator("html")).toHaveAttribute("lang", target.lang);
      await expect(page.locator("h1")).toHaveCount(1);
      await expect(page.locator("h1")).toHaveText(target.h1);
      await expect(page.locator("h1")).toBeVisible();
      await expect(page.locator(".hd-thread")).toBeVisible();
      await expect(page.getByText(/AI assistant|assistant IA/).first()).toBeVisible();
      expect(w.consoleProblems).toEqual([]);
    });

    test("passes axe (WCAG 2.2 AA) with zero violations", async ({ page }) => {
      await exercise(page);
      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      const summary = results.violations.map(
        (v) => `${v.id}: ${v.help} -> ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
      );
      expect(summary).toEqual([]);
    });

    test("raises no CSP violation", async ({ page }) => {
      await exercise(page);
      expect(await cspViolations(page, w)).toEqual([]);
      expect(w.consoleProblems).toEqual([]);
    });

    test("sets no cookie and registers no service worker", async ({ page, context }) => {
      await exercise(page);
      expect(response?.headers()["set-cookie"]).toBeUndefined();
      expect(await context.cookies()).toEqual([]);
      expect(await page.evaluate(() => document.cookie)).toBe("");
      const registrations = await page.evaluate(async () =>
        "serviceWorker" in navigator
          ? (await navigator.serviceWorker.getRegistrations()).length
          : 0,
      );
      expect(registrations).toBe(0);
      expect(response?.headers()["service-worker-allowed"]).toBeUndefined();
    });

    test("gives every image alt text and dimensions, and every visible image loads", async ({
      page,
    }) => {
      await exercise(page);
      const images = await page.locator("img").evaluateAll((imgs) =>
        (imgs as HTMLImageElement[]).map((img) => ({
          src: img.currentSrc || img.src,
          alt: img.getAttribute("alt"),
          width: img.getAttribute("width"),
          height: img.getAttribute("height"),
          visible: img.getClientRects().length > 0,
          loaded: img.complete && img.naturalWidth > 0,
        })),
      );
      expect(images.length).toBeGreaterThanOrEqual(4);
      for (const img of images) {
        expect(img.alt?.trim().length ?? 0, img.src).toBeGreaterThan(10);
        expect(Number(img.width), img.src).toBeGreaterThan(0);
        expect(Number(img.height), img.src).toBeGreaterThan(0);
        if (img.visible) expect(img.loaded, img.src).toBe(true);
      }
    });

    test("sends the security headers, with a fresh nonce on every request", async ({ request }) => {
      const headers = response?.headers() ?? {};
      for (const [name, value] of Object.entries(STATIC_HEADERS))
        expect(headers[name], name).toBe(value);

      const csp = headers["content-security-policy"] ?? "";
      expect(csp).not.toContain("unsafe-inline");
      expect(csp).not.toContain("unsafe-eval");
      expect(csp).toContain("style-src 'self';");
      expect(csp).toContain("frame-ancestors 'none'");
      const nonce = /'nonce-([A-Za-z0-9+/=]+)'/.exec(csp)?.[1];
      expect(nonce).toBeTruthy();

      // Every script the server sent carries this response's nonce. (Scripts that Next.js adds at
      // run time carry none and need none: 'strict-dynamic' trusts what a nonced script loads, and
      // the CSP-violation checks in this file catch anything the browser refuses. Reading the live
      // DOM here would race with them.)
      const html = (await response?.text()) ?? "";
      const scriptTags = html.match(/<script\b[^>]*>/g) ?? [];
      expect(scriptTags.length).toBeGreaterThan(0);
      for (const tag of scriptTags) expect(tag, tag).toContain(`nonce="${String(nonce)}"`);

      const again = await request.get(target.path);
      const nonceAgain = /'nonce-([A-Za-z0-9+/=]+)'/.exec(
        again.headers()["content-security-policy"] ?? "",
      )?.[1];
      expect(nonceAgain).toBeTruthy();
      expect(nonceAgain).not.toBe(nonce);
    });

    test("serves its static files with the same security headers", async ({ page, request }) => {
      const urls = await page.evaluate(() => [
        ...new Set([
          ...[...document.querySelectorAll<HTMLScriptElement>("script[src]")]
            .map((s) => s.src)
            .slice(0, 1),
          ...[...document.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')]
            .map((l) => l.href)
            .slice(0, 1),
          ...[...document.querySelectorAll<HTMLLinkElement>('link[rel="preload"][as="font"]')]
            .map((l) => l.href)
            .slice(0, 1),
          ...[...document.querySelectorAll<HTMLImageElement>("img")].map((i) => i.src).slice(0, 1),
        ]),
      ]);
      expect(urls).toHaveLength(4);
      for (const url of urls) {
        const res = await request.get(url);
        expect(res.status(), url).toBe(200);
        for (const [name, value] of Object.entries(STATIC_HEADERS)) {
          expect(res.headers()[name], `${name} on ${url}`).toBe(value);
        }
        expect(res.headers()["content-security-policy"], url).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
        expect(res.headers()["set-cookie"], url).toBeUndefined();
      }
    });

    test("links its language twin with hreflang and a canonical", async ({ page }) => {
      const head = page.locator("head");
      await expect(head.locator('link[rel="canonical"]')).toHaveAttribute("href", target.canonical);
      const alternates = await head
        .locator('link[rel="alternate"][hreflang]')
        .evaluateAll((links): Record<string, string | null> =>
          Object.fromEntries(
            links.map((l) => [l.getAttribute("hreflang") ?? "", l.getAttribute("href")]),
          ),
        );
      expect(alternates).toEqual({
        "en-CA": ORIGIN,
        "fr-CA": `${ORIGIN}/fr`,
        "x-default": ORIGIN,
      });
    });

    test("switches to the other language with the toggle", async ({ page }) => {
      const other = target.lang === "en-CA" ? "fr" : "en";
      const toggle = page.locator(`.hd-lang a[lang="${other}"]`);
      const box = await toggle.boundingBox();
      expect(box?.width ?? 0).toBeGreaterThanOrEqual(44);
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      await toggle.click();
      await expect(page).toHaveURL(target.twin === "/" ? /\/$/ : /\/fr$/);
      await expect(page.locator("html")).toHaveAttribute(
        "lang",
        other === "fr" ? "fr-CA" : "en-CA",
      );
    });

    test("fits the screen: no horizontal scroll, 44 px controls in the header", async ({
      page,
    }) => {
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      for (const control of await page.locator(".hd-header a:visible").all()) {
        const box = await control.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
    });
  });
}
