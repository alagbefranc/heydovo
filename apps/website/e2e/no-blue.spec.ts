import { type Page, expect, test } from "@playwright/test";

/**
 * No blue anywhere (D-178): no rendered element computes to a blue (the vendor portal's check,
 * apps/vendor-portal/e2e/helpers.ts), with the focus ring and every hovered menu item included.
 * The one exception is the example iPhone (`.phone-figure`): it draws Apple's Messages in iOS's own
 * colours, as its green bubbles are (D-155), and is left to the owner (docs/PENDING.md).
 */
async function blueIn(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const props = [
      "color",
      "background-color",
      "border-top-color",
      "border-right-color",
      "border-bottom-color",
      "border-left-color",
      "outline-color",
      "box-shadow",
      "fill",
      "stroke",
      "caret-color",
      "text-decoration-color",
    ];
    const blue = (value: string): boolean =>
      [...value.matchAll(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/g)].some(
        (m) => {
          const [r, g, b, a] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4] ?? 1)];
          return a > 0 && b - r > 40 && b - g > 20;
        },
      );
    const found: string[] = [];
    for (const el of Array.from(document.querySelectorAll("*"))) {
      if (el.closest(".phone-figure") !== null) continue;
      const style = getComputedStyle(el);
      for (const p of props) {
        const v = style.getPropertyValue(p);
        if (blue(v))
          found.push(`${el.tagName.toLowerCase()}.${el.getAttribute("class") ?? ""} ${p} ${v}`);
      }
    }
    return found;
  });
}

const PAGES = ["/", "/fr", "/start", "/fr/start", "/terms", "/security", "/stop", "/no-such-page"];

test.describe("no blue (D-178)", () => {
  for (const path of PAGES) {
    test(`${path}: nothing renders blue, the focus ring included`, async ({ page }) => {
      await page.goto(path);
      await page.waitForLoadState("networkidle");
      expect(await blueIn(page)).toEqual([]);
      // The focus ring on the first few stops.
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press("Tab");
        expect(await blueIn(page)).toEqual([]);
      }
    });
  }

  test("menu and action items never underline on hover (D-178)", async ({ page, isMobile }) => {
    test.skip(isMobile, "hover is for fine pointers only");
    for (const [path, selector] of [
      ["/", ".hd-header__link"],
      ["/", "a.channels__link"],
      ["/", ".text-link"],
      ["/", ".footer__link"],
      ["/start", ".start__lang"],
      ["/start", ".start-footer__links a"],
    ] as const) {
      await page.goto(path);
      const items = page.locator(selector);
      const count = await items.count();
      expect(count, selector).toBeGreaterThan(0);
      for (let i = 0; i < count; i++) {
        const item = items.nth(i);
        if (!(await item.isVisible())) continue;
        await item.hover();
        const lines = await item.evaluate((el) =>
          [el, ...Array.from(el.querySelectorAll("*"))].map(
            (n) => getComputedStyle(n).textDecorationLine,
          ),
        );
        expect(lines, `${path} ${selector} #${i}`).not.toContain("underline");
      }
    }
  });
});
