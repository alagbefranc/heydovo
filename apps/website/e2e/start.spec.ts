import AxeBuilder from "@axe-core/playwright";
import { type Browser, type BrowserContext, type Page, expect, test } from "@playwright/test";

/**
 * `/start` and `/fr/start` on the built Worker (apps/website/CLAUDE.md "Routes" and "Rules";
 * services/messaging-gateway CLAUDE.md "Entry links"): the device matrix (iPhone, Android and
 * desktop user agents), `src` and `ch` handling, axe, the CSP, no cookie, and the layout at phone
 * size. The matrix makes its own browser contexts, so it runs once per engine (the 390 px
 * projects); the 1440 px projects check the desktop layout at their own size.
 */

const NUMBER = "+15550104471";
const ENCODED = "Hi%20Dovo%20(ref%20poster)";

const DEVICES = {
  iphone: {
    userAgent:
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
    viewport: { width: 390, height: 844 },
    mobile: true,
  },
  android: {
    userAgent:
      "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
    viewport: { width: 412, height: 915 },
    mobile: true,
  },
  desktop: {
    userAgent:
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    viewport: { width: 1440, height: 900 },
    mobile: false,
  },
} as const;

type DeviceName = keyof typeof DEVICES;

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

async function contextFor(
  browser: Browser,
  browserName: string,
  device: DeviceName,
): Promise<BrowserContext> {
  const d = DEVICES[device];
  return browser.newContext({
    userAgent: d.userAgent,
    viewport: d.viewport,
    // Firefox has no mobile emulation; the user agent is what the server reads anyway.
    ...(browserName === "firefox" ? {} : { isMobile: d.mobile, hasTouch: d.mobile }),
  });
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

function expectedMessages(device: "iphone" | "android", lang: "en" | "fr"): RegExp {
  const body = (lang === "fr" ? ENCODED.replace("Hi", "Bonjour") : ENCODED).replace(
    /[()]/g,
    "\\$&",
  );
  return device === "iphone"
    ? // iOS reads the body after "&".
      new RegExp(`^sms:\\${NUMBER}&body=${body}$`)
    : // Android: Google's RCS agent link, with Dovo's number as the SMS fallback.
      new RegExp(`^sms:\\${NUMBER}\\?service_id=[A-Za-z0-9_.-]+%40rbm\\.goog&body=${body}$`);
}

test.describe("the device matrix", () => {
  test.beforeEach(() => {
    test.skip(!test.info().project.name.endsWith("-390"), "the matrix runs once per engine");
  });

  for (const lang of ["en", "fr"] as const) {
    const path = lang === "fr" ? "/fr/start" : "/start";

    for (const device of ["iphone", "android"] as const) {
      test(`${path} on ${device}: Open Messages and Open WhatsApp, built from config`, async ({
        browser,
        browserName,
      }) => {
        const context = await contextFor(browser, browserName, device);
        const page = await context.newPage();
        const fromConsole = await watchCsp(page);
        const response = await page.goto(`${path}?src=poster`, { waitUntil: "load" });
        expect(response?.status()).toBe(200);
        expect(response?.headers()["location"]).toBeUndefined();
        await expect(page.locator("html")).toHaveAttribute(
          "lang",
          lang === "fr" ? "fr-CA" : "en-CA",
        );
        await expect(page.locator("h1")).toHaveCount(1);
        await expect(page.locator("main")).toHaveAttribute(
          "data-device",
          device === "iphone" ? "ios" : "android",
        );

        const messages = page.locator('[data-start="messages"]');
        const whatsapp = page.locator('[data-start="whatsapp"]');
        await expect(messages).toHaveAttribute("data-variant", "primary");
        await expect(messages).toHaveAttribute("href", expectedMessages(device, lang));
        const greeting = lang === "fr" ? "Bonjour%20Dovo" : "Hi%20Dovo";
        await expect(whatsapp).toHaveAttribute(
          "href",
          `https://wa.me/15550104471?text=${greeting}%20(ref%20poster)`,
        );
        await expect(page.locator(`a[href="tel:${NUMBER}"]`)).toBeVisible();
        await expect(page.locator(".qr__code")).toHaveCount(0);
        // No lime pill in the top bar.
        await expect(page.locator('.hd-header [data-variant="primary"]')).toHaveCount(0);

        // Both buttons, 48 px or taller, inside the first screen.
        for (const button of [messages, whatsapp]) {
          const box = await button.boundingBox();
          expect(box?.height ?? 0).toBeGreaterThanOrEqual(48);
          expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
            DEVICES[device].viewport.height,
          );
        }

        const results = await new AxeBuilder({ page })
          .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
          .analyze();
        expect(
          results.violations.map(
            (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
          ),
        ).toEqual([]);
        expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
        expect(fromConsole).toEqual([]);
        expect(await context.cookies()).toEqual([]);
        await context.close();
      });
    }

    test(`${path} on a computer: the QR code, the number and WhatsApp on the computer`, async ({
      browser,
      browserName,
    }) => {
      const context = await contextFor(browser, browserName, "desktop");
      const page = await context.newPage();
      const fromConsole = await watchCsp(page);
      const response = await page.goto(`${path}?src=poster&ch=wa`, { waitUntil: "load" });
      expect(response?.status()).toBe(200);
      await expect(page.locator("main")).toHaveAttribute("data-device", "desktop");
      const qr = page.locator("svg.qr__code");
      await expect(qr).toBeVisible();
      await expect(qr).toHaveAttribute("role", "img");
      await expect(qr).toHaveAttribute("aria-label", /QR/);
      const box = await qr.boundingBox();
      expect(Math.round(box?.width ?? 0)).toBe(200);
      await expect(page.locator('a[href^="sms:"]')).toHaveCount(0);
      await expect(page.locator('[data-start="whatsapp"]')).toHaveAttribute(
        "href",
        /^https:\/\/wa\.me\/15550104471\?text=/,
      );
      await expect(page.locator("#start-number")).toContainText("(555)");
      const results = await new AxeBuilder({ page })
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(results.violations.map((v) => v.id)).toEqual([]);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
      expect(fromConsole).toEqual([]);
      await context.close();
    });
  }

  test("ch=wa puts WhatsApp first; ch=sms gives Android a plain sms: link", async ({
    browser,
    browserName,
  }) => {
    const context = await contextFor(browser, browserName, "android");
    const page = await context.newPage();
    await page.goto("/start?ch=wa");
    await expect(page.locator(".start__buttons a").first()).toHaveAttribute(
      "data-start",
      "whatsapp",
    );
    await expect(page.locator('[data-start="whatsapp"]')).toHaveAttribute(
      "data-variant",
      "primary",
    );
    await page.goto("/start?ch=sms&src=flyer");
    await expect(page.locator('[data-start="messages"]')).toHaveAttribute(
      "href",
      `sms:${NUMBER}?body=Hi%20Dovo%20(ref%20flyer)`,
    );
    await context.close();
  });

  test("after a tap the page stays and offers the number (a link the phone cannot open)", async ({
    browser,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "only Chromium ignores an sms: link quietly when headless",
    );
    const context = await contextFor(browser, browserName, "iphone");
    const page = await context.newPage();
    await page.goto("/start?src=poster", { waitUntil: "networkidle" });
    const status = page.locator(".start__status");
    await expect(status).toHaveText("Your first message is ready to send.");
    await page.locator('[data-start="messages"]').click({ noWaitAfter: true });
    await expect(status).toHaveText("Didn’t open? Tap again, or text the number below yourself.");
    expect(new URL(page.url()).pathname).toBe("/start");
    await context.close();
  });

  test("Copy puts Dovo's number on the clipboard and says so", async ({ browser, browserName }) => {
    test.skip(browserName !== "chromium", "clipboard permissions are Chromium's");
    const context = await contextFor(browser, browserName, "android");
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    const page = await context.newPage();
    await page.goto("/start", { waitUntil: "networkidle" });
    const copy = page.getByRole("button", { name: "Copy the number" });
    await copy.click();
    await expect(page.locator(".start__copy-status")).toHaveText("Copied");
    await expect(page.locator(".start__copy-status")).toHaveAttribute("aria-live", "polite");
    // The button keeps its name.
    await expect(copy).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(NUMBER);
    await context.close();
  });
});

test.describe("src and ch from the query string", () => {
  const ATTACKS = [
    "<script>alert(1)</script>",
    '"><img src=x onerror=alert(1)>',
    "https://evil.example/phish",
    "//evil.example",
    "javascript:alert(1)",
    "Poster",
    "x".repeat(41),
    "café",
    "nav) (ref evil",
  ];

  for (const src of ATTACKS) {
    test(`drops ${JSON.stringify(src.slice(0, 30))}: no redirect, nothing of it in the page`, async ({
      request,
    }) => {
      for (const path of ["/start", "/fr/start"]) {
        const res = await request.get(
          `${path}?src=${encodeURIComponent(src)}&ch=${encodeURIComponent(src)}`,
          {
            maxRedirects: 0,
            headers: { "User-Agent": DEVICES.android.userAgent },
          },
        );
        expect(res.status()).toBe(200);
        expect(res.headers()["location"]).toBeUndefined();
        const html = await res.text();
        // Next.js's own router data repeats the request URL inside its nonced bootstrap
        // scripts, percent-encoded in JSON (never raw markup): leave those out, check the page.
        const markup = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/g, "<script></script>");
        expect(markup).not.toContain("evil");
        expect(markup).not.toContain("alert");
        expect(markup).not.toContain("onerror");
        expect(markup).not.toContain("(ref");
        expect(markup).not.toContain("ref%20");
        // Nowhere, scripts included, does the value appear as it was sent.
        if (/[<>"]|:\/\//.test(src)) expect(html).not.toContain(src);
      }
    });
  }

  test("keeps a valid tag only inside the pre-filled message", async ({ request }) => {
    const html = await (
      await request.get("/start?src=shop-12_b", {
        headers: { "User-Agent": DEVICES.iphone.userAgent },
      })
    ).text();
    expect(html).toContain(`href="sms:${NUMBER}&amp;body=Hi%20Dovo%20(ref%20shop-12_b)"`);
    expect(html).toContain('href="/fr/start?src=shop-12_b"');
    // Canonical without the query (research.md §8.1).
    expect(html).toContain('<link rel="canonical" href="https://www.heydovo.com/start"/>');
  });

  test("is indexed only in production, and never shared by a cache", async ({ request }) => {
    const res = await request.get("/start?src=nav", {
      headers: { "User-Agent": DEVICES.iphone.userAgent },
    });
    if (process.env["ENVIRONMENT"] === "production") {
      expect(res.headers()["x-robots-tag"]).toBeUndefined();
    } else {
      expect(res.headers()["x-robots-tag"]).toBe("noindex, nofollow");
    }
    expect(res.headers()["cache-control"]).toBe("private, no-store");
    const vary = (res.headers()["vary"] ?? "").split(",").map((v) => v.trim().toLowerCase());
    for (const name of ["user-agent", "sec-ch-ua-mobile", "sec-ch-ua-platform"]) {
      expect(vary).toContain(name);
    }
  });
});

test.describe("at each project's own size", () => {
  for (const path of ["/start", "/fr/start"]) {
    test(`${path} fits the screen and its controls are 44 px`, async ({ page }) => {
      await page.goto(`${path}?src=nav`);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);
      for (const control of await page
        .locator("main a:visible, main button:visible, .start__lang")
        .all()) {
        const box = await control.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
    });
  }

  test("the landing page's Text Dovo actions open /start", async ({ page }) => {
    await page.goto("/");
    await page.locator('a[href="/start?src=hero"]').click();
    await expect(page).toHaveURL(/\/start\?src=hero$/);
    await expect(page.locator("h1")).toHaveCount(1);
  });
});

test("at 360 by 640 both phone buttons are in the first screen", async ({
  browser,
  browserName,
}, testInfo) => {
  test.skip(!testInfo.project.name.endsWith("-390"), "phone check");
  const context = await browser.newContext({
    userAgent: DEVICES.android.userAgent,
    viewport: { width: 360, height: 640 },
    ...(browserName === "firefox" ? {} : { isMobile: true, hasTouch: true }),
  });
  const page = await context.newPage();
  await page.goto("/fr/start");
  for (const button of await page.locator(".start__buttons a").all()) {
    const box = await button.boundingBox();
    expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(640);
  }
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth - window.innerWidth,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await context.close();
});
