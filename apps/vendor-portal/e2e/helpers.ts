import AxeBuilder from "@axe-core/playwright";
import { type Page, expect } from "@playwright/test";

/**
 * Shared checks for both Playwright suites: axe (WCAG 2.2 AA, docs/TESTING.md), CSP violations
 * (none, ever), and the owner's no-blue rule (D-167): no element on the page is drawn in a blue.
 */

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

export async function watchCsp(page: Page): Promise<string[]> {
  const fromConsole: string[] = [];
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (msg) => {
    // Our pages only: Turnstile's frame reports its own policy's refusals.
    const from = URL.parse(msg.location().url);
    if (from !== null && from.origin !== URL.parse(page.url())?.origin) return;
    if (/Content[- ]Security[- ]Policy|Refused to (load|execute|apply)/i.test(msg.text())) {
      fromConsole.push(msg.text());
    }
  });
  return fromConsole;
}

export async function expectNoCspViolations(page: Page, fromConsole: string[]): Promise<void> {
  const inPage = await page.evaluate(() => window.__cspViolations ?? []);
  expect([...inPage, ...fromConsole]).toEqual([]);
}

export async function expectAccessible(page: Page): Promise<void> {
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
}

/**
 * Every colour each element is drawn with (text, background, borders, outline, SVG fill and
 * stroke), as computed: none may be a blue (the owner's rule, D-167). A colour counts as blue when
 * its blue channel clearly leads both others; greys and the lime do not.
 */
export async function expectNoBlue(page: Page): Promise<void> {
  const blues = await page.evaluate(() => {
    const props = [
      "color",
      "background-color",
      "border-top-color",
      "border-right-color",
      "border-bottom-color",
      "border-left-color",
      "outline-color",
      "fill",
      "stroke",
      "caret-color",
      "text-decoration-color",
    ];
    const found: string[] = [];
    const isBlue = (value: string): boolean => {
      const m = /rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/.exec(value);
      if (m === null) return false;
      const [r, g, b, a] = [
        Number(m[1]),
        Number(m[2]),
        Number(m[3]),
        m[4] === undefined ? 1 : Number(m[4]),
      ];
      return a > 0 && b - r > 40 && b - g > 20;
    };
    for (const el of Array.from(document.querySelectorAll("*"))) {
      const style = getComputedStyle(el);
      for (const p of props) {
        const v = style.getPropertyValue(p);
        if (isBlue(v))
          found.push(
            `${el.tagName.toLowerCase()}.${el.getAttribute("class")?.slice(0, 40) ?? ""} ${p} ${v}`,
          );
      }
    }
    return found;
  });
  expect(blues).toEqual([]);
}
