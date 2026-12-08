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
    h1: "Order from your local store by text. Book a plumber the same way.",
    canonical: ORIGIN,
    twin: "/fr",
    total: "$34.31",
  },
  {
    path: "/fr",
    lang: "fr-CA",
    h1: "Commandez à votre épicerie de quartier par texto. Réservez un plombier de la même façon.",
    canonical: `${ORIGIN}/fr`,
    twin: "/",
    total: "34,31\u00A0$",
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
      await expect(page.locator(".phone-figure")).toBeVisible();
      await expect(page.locator(".ios-card__total dd")).toHaveText(target.total);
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
          kind: img.classList.contains("mascot")
            ? "mascot"
            : img.classList.contains("channels__icon")
              ? "icon"
              : img.classList.contains("ios-nav__avatar")
                ? "avatar"
                : img.classList.contains("ios-card__media")
                  ? "photo"
                  : "other",
          alt: img.getAttribute("alt"),
          hidden: img.getAttribute("aria-hidden"),
          width: img.getAttribute("width"),
          height: img.getAttribute("height"),
          visible: img.getClientRects().length > 0,
          loaded: img.complete && img.naturalWidth > 0,
        })),
      );
      // Dovo the dove, nine times, and its face as the conversation's avatar; one photograph,
      // inside the example conversation only (D-155).
      expect(images.filter((img) => img.kind === "mascot")).toHaveLength(9);
      expect(images.filter((img) => img.kind === "avatar")).toHaveLength(1);
      const photos = images.filter((img) => img.kind === "photo");
      expect(photos).toHaveLength(1);
      // The hero's channel row (D-071): four outside production, the ready ones in it.
      const icons = images.filter((img) => img.kind === "icon").length;
      if (process.env["ENVIRONMENT"] === "production") expect(icons).toBeLessThanOrEqual(4);
      else expect(icons).toBe(4);
      expect(images.filter((img) => img.kind === "other")).toEqual([]);
      for (const img of images) {
        if (img.kind === "photo") {
          // The order card's photo is part of the example: it says what it shows.
          expect(img.alt?.length ?? 0, img.src).toBeGreaterThan(10);
          expect(img.hidden, img.src).toBeNull();
        } else {
          // The dove and the channel icons are decorative (research.md §8.6).
          expect(img.alt, img.src).toBe("");
          expect(img.hidden, img.src).toBe("true");
        }
        expect(Number(img.width), img.src).toBeGreaterThan(0);
        expect(Number(img.height), img.src).toBeGreaterThan(0);
        if (img.visible) expect(img.loaded, img.src).toBe(true);
      }
    });

    test("loads the first screen's images at low priority and everything below it lazily", async ({
      page,
    }) => {
      await expect(page.locator('img[loading="eager"]')).toHaveCount(0);
      await expect(page.locator('img[fetchpriority="high"]')).toHaveCount(0);
      await expect(page.locator(".hero__dove")).toHaveAttribute("fetchpriority", "low");
      await expect(page.locator(".ios-nav__avatar")).toHaveAttribute("fetchpriority", "low");
      await expect(page.locator(".ios-card__media")).toHaveAttribute("fetchpriority", "low");
      const lazyBelow = await page
        .locator('img[loading="lazy"]')
        .evaluateAll((imgs) =>
          imgs
            .filter((img) => img.getClientRects().length > 0)
            .map((img) => ({ src: img.getAttribute("src"), top: img.getBoundingClientRect().top })),
        );
      expect(lazyBelow).toHaveLength(8);
      for (const img of lazyBelow) {
        expect(img.top, String(img.src)).toBeGreaterThan(page.viewportSize()?.height ?? 0);
      }
    });

    test("sets Dovo inside its wells, its sentence and the closing band, with no frame", async ({
      page,
    }) => {
      await exercise(page);
      const phone = (page.viewportSize()?.width ?? 0) < 768;
      const doves = await page.locator("img.mascot").evaluateAll((imgs) =>
        imgs.map((img) => {
          const css = getComputedStyle(img);
          return {
            src: img.getAttribute("src") ?? "",
            border: css.borderTopWidth,
            shadow: css.boxShadow,
            background: css.backgroundColor,
          };
        }),
      );
      for (const d of doves) {
        expect(d.border, d.src).toBe("0px");
        expect(d.shadow, d.src).toBe("none");
        expect(d.background, d.src).toBe("rgba(0, 0, 0, 0)");
      }
      // Each card's dove stands inside its well; the closing dove inside the band.
      const inside = async (child: string, parent: string): Promise<void> => {
        for (const box of await page.locator(parent).all()) {
          const outer = await box.boundingBox();
          const inner = await box.locator(child).boundingBox();
          if (outer === null || inner === null) throw new Error(`${child} or ${parent} missing`);
          expect(inner.x).toBeGreaterThanOrEqual(outer.x - 0.5);
          expect(inner.y).toBeGreaterThanOrEqual(outer.y - 0.5);
          expect(inner.x + inner.width).toBeLessThanOrEqual(outer.x + outer.width + 0.5);
          expect(inner.y + inner.height).toBeLessThanOrEqual(outer.y + outer.height + 0.5);
        }
      };
      await inside(".steps__dove", ".steps__well");
      await inside(".ask__dove", ".ask__well");
      await inside(".close__dove", ".close__panel");
      // In the statement the dove is punctuation: about one and a half capitals tall.
      for (const img of await page.locator(".statement__dove").all()) {
        const size = await img.evaluate((el) => ({
          height: el.getBoundingClientRect().height,
          font: parseFloat(getComputedStyle(el.parentElement ?? el).fontSize),
        }));
        expect(size.height).toBeLessThanOrEqual(size.font * 1.55);
        expect(size.height).toBeGreaterThanOrEqual(size.font * 1.2);
      }
      // The service-area sentence keeps to three lines on phones and two on wide screens.
      const where = await page.locator(".where__title").evaluate((el) => ({
        height: el.getBoundingClientRect().height,
        lineHeight: parseFloat(getComputedStyle(el).lineHeight),
      }));
      expect(Math.round(where.height / where.lineHeight)).toBeLessThanOrEqual(phone ? 3 : 2);
      // The example order sits in the phone, and on wide screens the dove waves beside it.
      const stage = await page.locator(".phone").boundingBox();
      const dove = await page.locator(".hero__dove").boundingBox();
      if (stage === null || dove === null) throw new Error("phone or hero dove missing");
      if (!phone) expect(dove.x + dove.width).toBeLessThanOrEqual(stage.x);
      expect(dove.x).toBeGreaterThanOrEqual(0);
    });

    test("uses the brand's colours: a white page, hairline cards, a light grey band", async ({
      page,
    }) => {
      // D-065's palette (the owner chose it again over D-155's warm one, 2026-12-06).
      await expect(page.locator("body")).toHaveCSS("background-color", "rgb(255, 255, 255)");
      // White cards on the white page, and the light blue request bubbles, keep their edge with the
      // brand's 1 px hairline (research.md §4.0).
      for (const card of [
        ".steps__item",
        ".ask__card",
        ".ask__quote",
        ".vendors__panel",
        ".faq__item",
      ]) {
        const edges = await page
          .locator(card)
          .evaluateAll((els) =>
            els.map(
              (el) =>
                `${getComputedStyle(el).borderTopWidth} ${getComputedStyle(el).borderTopColor}`,
            ),
          );
        expect(edges.length, card).toBeGreaterThan(0);
        for (const edge of edges) expect(edge, card).toBe("1px rgba(0, 0, 0, 0.14)");
      }
      // The closing band is the brand's soft surface ("quiet bands").
      await expect(page.locator(".close__panel")).toHaveCSS(
        "background-color",
        "rgb(239, 239, 239)",
      );
      // The money panel is the brand's dark set: near-black, white text.
      await expect(page.locator(".money")).toHaveCSS("background-color", "rgb(15, 15, 15)");
      await expect(page.locator(".money")).toHaveCSS("color", "rgb(255, 255, 255)");
      // Lime is the top bar's "Text Dovo" and no other button or pill on the page.
      const lime = "rgb(220, 245, 143)";
      await expect(page.locator(".hd-header__actions .astryx-button")).toHaveCSS(
        "background-color",
        lime,
      );
      const others = await page
        .locator("main .astryx-button, main .pill, footer .astryx-button, footer .pill")
        .evaluateAll((els) => els.map((el) => getComputedStyle(el).backgroundColor));
      expect(others.length).toBeGreaterThanOrEqual(5);
      expect(others).not.toContain(lime);
    });

    test("shows the example order in an iPhone's Messages that scrolls inside its screen", async ({
      page,
    }) => {
      const screen = await page.locator(".phone__screen").boundingBox();
      if (screen === null) throw new Error("phone screen missing");
      // An iPhone's proportions (402 by 874 points).
      expect(screen.height / screen.width).toBeCloseTo(874 / 402, 1);
      // The customer's bubbles are green on the right, Dovo's grey on the left.
      const customer = await page.locator(".ios-msg--customer .ios-bubble").first().boundingBox();
      const dovo = await page.locator(".ios-msg--dovo .ios-bubble").first().boundingBox();
      if (customer === null || dovo === null) throw new Error("bubbles missing");
      expect(customer.x + customer.width).toBeGreaterThan(screen.x + screen.width * 0.8);
      expect(dovo.x).toBeLessThan(screen.x + screen.width * 0.2);
      const background = (selector: string): Promise<string> =>
        page
          .locator(selector)
          .first()
          .evaluate((el) => getComputedStyle(el).backgroundColor);
      const colours = {
        customer: await background(".ios-msg--customer .ios-bubble"),
        dovo: await background(".ios-msg--dovo .ios-bubble"),
      };
      expect(colours).toEqual({ customer: "rgb(29, 129, 57)", dovo: "rgb(233, 233, 235)" });
      // The conversation is longer than the screen: it scrolls inside, and a keyboard reaches it.
      const scroll = page.locator(".ios-scroll");
      const overflow = await scroll.evaluate((el) => el.scrollHeight - el.clientHeight);
      expect(overflow).toBeGreaterThan(0);
      // Only up and down: nothing in it is wider than the screen.
      expect(await scroll.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
      await expect(scroll).toHaveCSS("overflow-x", "hidden");
      await scroll.focus();
      await page.keyboard.press("End");
      await expect
        .poll(() => scroll.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop))
        .toBeLessThanOrEqual(1);
      // At the end, the fade lies under the last message, not over it.
      const box = await scroll.boundingBox();
      const last = await page.locator(".ios-thread > li").last().boundingBox();
      if (box === null || last === null) throw new Error("conversation missing");
      expect(last.y + last.height).toBeLessThanOrEqual(box.y + box.height - 18 + 1);
      await expect(page.locator(".ios-card__media")).toHaveJSProperty("complete", true);
    });

    test("keeps the doves whole and clear between 768 and 1023 px", async ({ page }) => {
      test.skip(!test.info().project.name.endsWith("-1440"), "one run per engine, wide project");
      for (const width of [768, 860, 1023, 1024]) {
        await page.setViewportSize({ width, height: 1000 });
        const dove = await page.locator(".hero__dove").boundingBox();
        if (dove === null) throw new Error("hero dove missing");
        expect(dove.x, `hero dove at ${String(width)}`).toBeGreaterThanOrEqual(0);
        expect(dove.x + dove.width, `hero dove at ${String(width)}`).toBeLessThanOrEqual(width);
        // The number never runs out of its own box (its box is what is compared below).
        expect(
          await page.locator(".close__number").evaluate((el) => el.scrollWidth - el.clientWidth),
          `closing number fits its box at ${String(width)}`,
        ).toBeLessThanOrEqual(0);
        const number = await page.locator(".close__number").boundingBox();
        const flying = await page.locator(".close__dove").boundingBox();
        if (number === null || flying === null) throw new Error("closing band missing");
        const overlaps =
          number.x < flying.x + flying.width &&
          flying.x < number.x + number.width &&
          number.y < flying.y + flying.height &&
          flying.y < number.y + number.height;
        expect(overlaps, `closing number over the dove at ${String(width)}`).toBe(false);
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
      // A phone's emulated viewport can widen to fit wide content, so also check that nothing
      // reaches past the layout width.
      const past = await page.evaluate(() => {
        const width = document.documentElement.clientWidth;
        return [...document.querySelectorAll("body *")]
          .filter((el) => {
            const box = el.getBoundingClientRect();
            return box.width > 0 && box.right > width + 0.5;
          })
          .map((el) => `${el.tagName.toLowerCase()}.${String(el.getAttribute("class"))}`);
      });
      expect(past).toEqual([]);
      for (const control of await page.locator(".hd-header a:visible").all()) {
        const box = await control.boundingBox();
        expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
      }
    });
  });
}

test("/start, a legal page and the 404 are on the brand's white page too (D-155 item 4)", async ({
  page,
}) => {
  for (const [path, status] of [
    ["/start", 200],
    ["/terms", 200],
    ["/fr/nothing-here", 404],
  ] as const) {
    const response = await page.goto(path, { waitUntil: "load" });
    expect(response?.status(), path).toBe(status);
    await expect(page.locator("body"), path).toHaveCSS("background-color", "rgb(255, 255, 255)");
  }
});
