import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect, test } from "@playwright/test";

import { decodePng } from "../test/png";

/**
 * The ways to reach Dovo (D-071; docs/design/website/channels-v1.md): the hero's channel row on `/`
 * and `/fr` at each project's size, and the same icons on `/start`. Local and staging builds show
 * all four channels (src/config/launch.ts `channelsFor`); production shows only the ready ones, so
 * the four-item checks run outside production only.
 *
 * The third-party marks are checked as the browser paints them, under the static files' CSP
 * (`default-src 'none'`): WhatsApp's glyph in its own green, Muse's mark in its own blue.
 */

const PRODUCTION = process.env["ENVIRONMENT"] === "production";
const STATIC_CSP = "default-src 'none'; frame-ancestors 'none'";
/** Muse's mark alone keeps its own style attributes (public/_headers; src/lib/security-headers.ts). */
const MUSE_MARK_CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'";

const PAGES = [
  { path: "/", labels: ["Text", "WhatsApp", "Muse", "Call"], start: "/start" },
  { path: "/fr", labels: ["Texto", "WhatsApp", "Muse", "Appel"], start: "/fr/start" },
] as const;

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

/** The share of an element's painted pixels that match `test` (from a screenshot, so as painted). */
async function shareOf(
  element: Locator,
  test: (r: number, g: number, b: number) => boolean,
): Promise<number> {
  const image = decodePng(await element.screenshot({ animations: "disabled" }));
  let hits = 0;
  const pixels = image.width * image.height;
  for (let i = 0; i < pixels; i += 1) {
    const [r = 0, g = 0, b = 0] = image.data.subarray(i * 4, i * 4 + 3);
    if (test(r, g, b)) hits += 1;
  }
  return hits / pixels;
}

/** WhatsApp's green, #25D366, give or take anti-aliasing and colour management. */
const isWhatsAppGreen = (r: number, g: number, b: number): boolean =>
  Math.abs(r - 37) <= 24 && Math.abs(g - 211) <= 24 && Math.abs(b - 102) <= 24;
/** Muse's blues, #0040DC to #0082FB along its gradient. */
const isMuseBlue = (r: number, g: number, b: number): boolean =>
  r <= 40 && g >= 40 && g <= 160 && b >= 190;
/** Near black: what an SVG whose colour was stripped would paint. */
const isNearBlack = (r: number, g: number, b: number): boolean => r + g + b < 120;

for (const target of PAGES) {
  test.describe(`the hero's channel row on ${target.path}`, () => {
    test.skip(PRODUCTION, "production shows only the channels that are ready");

    test("shows all four ways in order, each a 44 px target, without overflow, under the main action", async ({
      page,
    }) => {
      const fromConsole = await watchCsp(page);
      await page.goto(target.path, { waitUntil: "load" });
      const row = page.locator(".hero ul.channels");
      await expect(row).toBeVisible();
      await expect(row.locator(".channels__label")).toHaveText([...target.labels]);

      const viewport = page.viewportSize() ?? { width: 0, height: 0 };
      const width = await page.evaluate(() => document.documentElement.clientWidth);
      const tops = new Set<number>();
      for (const item of await row.locator(".channels__link").all()) {
        const box = await item.boundingBox();
        if (box === null) throw new Error("a channel is not rendered");
        expect(box.height).toBeGreaterThanOrEqual(44);
        expect(box.width).toBeGreaterThanOrEqual(44);
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width + 0.5);
        tops.add(Math.round(box.y));
      }
      // One line on wide screens; on phones two at most.
      expect(tops.size).toBe(viewport.width >= 768 ? 1 : 2);
      const overflow = await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      );
      expect(overflow).toBeLessThanOrEqual(0);

      // The main action (the lime Text Dovo) stays above the row and in the first screen.
      const main = page.locator(".hero__actions a").first();
      const mainBox = await main.boundingBox();
      const rowBox = await row.boundingBox();
      expect((mainBox?.y ?? 0) + (mainBox?.height ?? 0)).toBeLessThanOrEqual(viewport.height);
      expect((mainBox?.y ?? 0) + (mainBox?.height ?? 0)).toBeLessThanOrEqual(rowBox?.y ?? 0);
      // The row itself is in the first screen too.
      expect((rowBox?.y ?? 0) + (rowBox?.height ?? 0)).toBeLessThanOrEqual(viewport.height);

      // Every icon loaded, decorative, and the marks no larger than our own icons.
      const icons = await row.locator("img").evaluateAll((imgs) =>
        (imgs as HTMLImageElement[]).map((img) => ({
          src: img.getAttribute("src") ?? "",
          mark: img.classList.contains("channels__icon--mark"),
          alt: img.getAttribute("alt"),
          hidden: img.getAttribute("aria-hidden"),
          loaded: img.complete && img.naturalWidth > 0,
          width: img.getBoundingClientRect().width,
          height: img.getBoundingClientRect().height,
        })),
      );
      expect(icons).toHaveLength(4);
      const drawn = Math.min(...icons.filter((i) => !i.mark).map((i) => i.width));
      for (const icon of icons) {
        expect(icon.loaded, icon.src).toBe(true);
        expect(icon.alt, icon.src).toBe("");
        expect(icon.hidden, icon.src).toBe("true");
        if (icon.mark) {
          expect(icon.width, icon.src).toBeLessThan(drawn);
          expect(icon.height, icon.src).toBeLessThan(drawn);
        }
      }

      // One square box for every icon, so the names start on one line: in the two-by-two grid on
      // phones, each column's names share their left edge.
      const boxes = await row.locator(".channels__box").evaluateAll((els) =>
        els.map((el) => {
          const box = el.getBoundingClientRect();
          return { width: box.width, height: box.height };
        }),
      );
      expect(boxes).toHaveLength(4);
      for (const box of boxes) {
        expect(box.width).toBe(viewport.width >= 768 ? 36 : 32);
        expect(box.height).toBe(box.width);
      }
      const labelsByColumn = new Map<number, number[]>();
      for (const item of await row.locator(".channels__link").all()) {
        const link = await item.boundingBox();
        const label = await item.locator(".channels__label").boundingBox();
        const column = Math.round(link?.x ?? 0);
        labelsByColumn.set(column, [...(labelsByColumn.get(column) ?? []), label?.x ?? 0]);
      }
      if (viewport.width < 768) {
        expect(labelsByColumn.size).toBe(2);
        for (const xs of labelsByColumn.values()) {
          expect(xs).toHaveLength(2);
          expect(Math.abs((xs[0] ?? 0) - (xs[1] ?? 0))).toBeLessThan(0.5);
        }
      }

      // Muse is not a link yet: its name is quieter and nothing suggests a tap.
      const looks = await row.locator(".channels__label").evaluateAll((labels) =>
        labels.map((label) => ({
          color: getComputedStyle(label).color,
          cursor: getComputedStyle(label).cursor,
        })),
      );
      const [text, whatsapp, muse, call] = looks;
      expect(muse?.color).not.toBe(text?.color);
      expect(whatsapp?.color).toBe(text?.color);
      expect(call?.color).toBe(text?.color);
      expect(muse?.cursor).toBe("default");
      expect(text?.cursor).toBe("pointer");

      // Each mark sits right beside its word.
      for (const id of ["whatsapp", "muse"]) {
        const item = row.locator(`[data-channel="${id}"]`);
        const icon = await item.locator("img").boundingBox();
        const label = await item.locator(".channels__label").boundingBox();
        const gap = (label?.x ?? 0) - ((icon?.x ?? 0) + (icon?.width ?? 0));
        expect(gap).toBeGreaterThanOrEqual(0);
        expect(gap).toBeLessThanOrEqual(20);
      }

      // Links from config: /start in the page's language, and tel:.
      await expect(row.locator('[data-channel="text"] a')).toHaveAttribute(
        "href",
        `${target.start}?src=hero-row`,
      );
      await expect(row.locator('[data-channel="whatsapp"] a')).toHaveAttribute(
        "href",
        `${target.start}?src=hero-row&ch=wa`,
      );
      await expect(row.locator('[data-channel="call"] a')).toHaveAttribute(
        "href",
        "tel:+15550104471",
      );
      await expect(row.locator('[data-channel="muse"] a')).toHaveCount(0);

      const results = await new AxeBuilder({ page })
        .include(".hero")
        .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
        .analyze();
      expect(
        results.violations.map(
          (v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`,
        ),
      ).toEqual([]);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
      expect(fromConsole).toEqual([]);
    });

    test("paints WhatsApp's glyph in its own green and Muse's mark in its own blue", async ({
      page,
      request,
    }) => {
      const fromConsole = await watchCsp(page);
      await page.goto(target.path, { waitUntil: "load" });
      const glyph = page.locator('.hero [data-channel="whatsapp"] img');
      const muse = page.locator('.hero [data-channel="muse"] img');
      await expect(glyph).toBeVisible();
      await expect(muse).toBeVisible();

      const glyphFile = await request.get((await glyph.getAttribute("src")) ?? "");
      expect(glyphFile.headers()["content-type"]).toBe("image/png");
      expect(glyphFile.headers()["content-security-policy"]).toBe(STATIC_CSP);
      const museFile = await request.get((await muse.getAttribute("src")) ?? "");
      expect(museFile.headers()["content-type"]).toMatch(/^image\/svg\+xml/);
      expect(museFile.headers()["content-security-policy"]).toBe(MUSE_MARK_CSP);

      expect(await shareOf(glyph, isWhatsAppGreen)).toBeGreaterThan(0.15);
      expect(await shareOf(glyph, isNearBlack)).toBeLessThan(0.02);
      expect(await shareOf(muse, isMuseBlue)).toBeGreaterThan(0.15);
      expect(await shareOf(muse, isNearBlack)).toBeLessThan(0.02);
      expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
      expect(fromConsole).toEqual([]);
    });
  });
}

test.describe("the row with three channels (production while Muse is left out)", () => {
  test.skip(PRODUCTION, "production renders its own channels; this check reshapes the local row");
  test.beforeEach(() => {
    test.skip(!test.info().project.name.endsWith("-390"), "runs once per engine, at phone sizes");
  });

  for (const target of PAGES) {
    for (const size of [
      { width: 360, height: 640 },
      { width: 390, height: 844 },
    ]) {
      test(`${target.path} at ${String(size.width)} x ${String(size.height)}: one line, no overflow, the main action in the first screen`, async ({
        browser,
        browserName,
      }) => {
        const context = await browser.newContext({
          viewport: size,
          ...(browserName === "firefox" ? {} : { isMobile: true, hasTouch: true }),
        });
        const page = await context.newPage();
        await page.goto(target.path, { waitUntil: "load" });
        // Reshape the row only once React has hydrated it: an edit made earlier can be undone when
        // hydration renders the row again. Since the hero has no eager photographs (D-155), `load`
        // often comes before hydration, and the edit raced it (about one run in four).
        await page.waitForFunction(() =>
          Object.keys(document.querySelector(".hero ul.channels") ?? {}).some((key) =>
            key.startsWith("__react"),
          ),
        );
        // What ChannelRow renders for three channels: the same items, the three-item class.
        await page.evaluate(() => {
          const row = document.querySelector(".hero ul.channels");
          row?.querySelector('[data-channel="muse"]')?.remove();
          row?.classList.replace("channels--4", "channels--3");
          row?.setAttribute("data-count", "3");
        });
        const row = page.locator(".hero ul.channels");
        await expect(row.locator(".channels__item")).toHaveCount(3);
        const tops = new Set<number>();
        for (const item of await row.locator(".channels__link").all()) {
          const box = await item.boundingBox();
          expect(box?.height ?? 0).toBeGreaterThanOrEqual(44);
          expect((box?.x ?? -1) >= 0 && (box?.x ?? 0) + (box?.width ?? 0) <= size.width).toBe(true);
          tops.add(Math.round(box?.y ?? 0));
        }
        expect(tops.size).toBe(1);
        const overflow = await page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        );
        expect(overflow).toBeLessThanOrEqual(0);
        const main = await page.locator(".hero__actions a").first().boundingBox();
        expect((main?.y ?? 0) + (main?.height ?? 0)).toBeLessThanOrEqual(size.height);
        await context.close();
      });
    }
  }
});

test.describe("/start leads each way in with its icon", () => {
  test.skip(PRODUCTION, "production shows only the channels that are ready");

  test("on a phone: Open Messages, Open WhatsApp and Call, icons loaded, the glyph green", async ({
    browser,
    browserName,
  }, testInfo) => {
    test.skip(!testInfo.project.name.endsWith("-390"), "phone layout");
    const context = await browser.newContext({
      userAgent:
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2,
      ...(browserName === "firefox" ? {} : { isMobile: true, hasTouch: true }),
    });
    const page = await context.newPage();
    const fromConsole = await watchCsp(page);
    await page.goto("/start?src=poster", { waitUntil: "load" });
    const icons = {
      messages: page.locator('[data-start="messages"] img'),
      whatsapp: page.locator('[data-start="whatsapp"] img'),
      call: page.locator('main a[href^="tel:"] img'),
    };
    await expect(icons.messages).toHaveAttribute("src", "/images/icon-text-line-72.webp");
    await expect(icons.whatsapp).toHaveAttribute("src", "/images/whatsapp-glyph-56.png");
    await expect(icons.call).toHaveAttribute("src", "/images/icon-call-72.webp");
    for (const icon of Object.values(icons)) {
      await expect(icon).toBeVisible();
      expect(await icon.evaluate((img: HTMLImageElement) => img.naturalWidth > 0)).toBe(true);
      // The icon sits before the label, not over it (the Button's icon slot fits it).
      const overlap = await icon.evaluate((img) => {
        const label = img.parentElement?.nextElementSibling;
        if (!label) return Number.NaN;
        return img.getBoundingClientRect().right - label.getBoundingClientRect().left;
      });
      expect(overlap).toBeLessThanOrEqual(0.5);
    }
    // The glyph is no larger than the Text icon beside it.
    const glyphBox = await icons.whatsapp.boundingBox();
    const textBox = await icons.messages.boundingBox();
    expect(glyphBox?.width ?? 0).toBeLessThan(textBox?.width ?? 0);
    expect(await shareOf(icons.whatsapp, isWhatsAppGreen)).toBeGreaterThan(0.15);
    for (const button of await page.locator(".start__buttons a").all()) {
      const box = await button.boundingBox();
      expect(box?.height ?? 0).toBeGreaterThanOrEqual(48);
      expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(844);
    }
    const results = await new AxeBuilder({ page })
      .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
      .analyze();
    expect(results.violations.map((v) => v.id)).toEqual([]);
    expect(await page.evaluate(() => window.__cspViolations ?? [])).toEqual([]);
    expect(fromConsole).toEqual([]);
    await context.close();
  });
});
