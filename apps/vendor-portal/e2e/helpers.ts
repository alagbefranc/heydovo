import AxeBuilder from "@axe-core/playwright";
import { type Locator, type Page, expect } from "@playwright/test";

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

/**
 * Axe on the screen at rest. `isWaiting`: a loading screen, whose shapes pulse for as long as it
 * stands. Only what ends is waited for there; else the screen checked is the one that comes after.
 */
export async function expectAccessible(page: Page, isWaiting = false): Promise<void> {
  await page.waitForFunction(
    (skipEndless) =>
      document
        .getAnimations()
        .filter((a) => !skipEndless || a.effect?.getComputedTiming().endTime !== Infinity)
        .every((a) => a.playState !== "running"),
    isWaiting,
  );
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(
    results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(" ")).join(", ")}`),
  ).toEqual([]);
  // Text in the very colour of its background is no violation to axe, only undecided ("equalRatio"):
  // nobody can read it, so it fails here. The code step's input is see-through on purpose: it lies
  // over the six boxes that show its digits.
  const unseen = results.incomplete
    .filter((rule) => rule.id === "color-contrast")
    .flatMap((rule) => rule.nodes)
    .filter((node) => !node.html.includes("vp-otp__input"))
    .filter((node) =>
      node.any.some(
        (check) => (check.data as { messageKey?: string } | null)?.messageKey === "equalRatio",
      ),
    );
  expect(unseen.map((node) => node.target.join(" "))).toEqual([]);
}

/**
 * Every colour each element is drawn with (text, background, borders, outline, shadows, SVG fill
 * and stroke), as computed: none may be a blue (the owner's rule, D-167). A colour counts as blue
 * when its blue channel clearly leads both others; greys and the lime do not. Checked at rest,
 * then with each control focused in turn (the focus ring and focus shadows). The browser's
 * autofill fill cannot be triggered from a test, so the page must carry the rule that paints
 * over it (portal.css).
 */
export async function expectNoBlue(page: Page): Promise<void> {
  const scan = (): Promise<string[]> =>
    page.evaluate(() => {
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
      const found: string[] = [];
      const blue = (value: string): boolean =>
        [...value.matchAll(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/g)].some(
          (m) => {
            const [r, g, b, a] = [
              Number(m[1]),
              Number(m[2]),
              Number(m[3]),
              m[4] === undefined ? 1 : Number(m[4]),
            ];
            return a > 0 && b - r > 40 && b - g > 20;
          },
        );
      for (const el of Array.from(document.querySelectorAll("*"))) {
        const style = getComputedStyle(el);
        for (const p of props) {
          const v = style.getPropertyValue(p);
          if (blue(v))
            found.push(
              `${el.tagName.toLowerCase()}.${el.getAttribute("class")?.slice(0, 40) ?? ""} ${p} ${v}`,
            );
        }
      }
      return found;
    });
  expect(await scan()).toEqual([]);

  // Each control, focused from the keyboard (so :focus-visible applies).
  const controls = await page
    .locator("a[href], button:not([disabled]), input:not([type=hidden])")
    .count();
  await page.locator("body").focus();
  for (let i = 0; i < controls; i += 1) {
    await page.keyboard.press("Tab");
    expect(await scan()).toEqual([]);
  }
  await page.evaluate(() => {
    (document.activeElement as HTMLElement | null)?.blur();
  });

  const autofill = await page.evaluate(() => {
    const rules: CSSStyleRule[] = [];
    const walk = (list: CSSRuleList): void => {
      for (const rule of Array.from(list)) {
        if (rule instanceof CSSStyleRule) rules.push(rule);
        else if ("cssRules" in rule) walk((rule as CSSGroupingRule).cssRules);
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        walk(sheet.cssRules);
      } catch {
        // A sheet from another origin: not ours.
      }
    }
    return rules.some(
      (r) =>
        r.selectorText.includes("autofill") &&
        r.style.getPropertyValue("box-shadow").includes("inset") &&
        r.style.getPropertyValue("-webkit-text-fill-color") !== "",
    );
  });
  if ((await page.locator("input").count()) > 0) expect(autofill).toBe(true);
}

/**
 * Chooses from a list that opens (Astryx's Selector), once it has opened. A click on an option that
 * still moves is tried again, and Playwright then scrolls the page by force: the list moves on, the
 * click lands beside it, and that closes the list for good.
 */
export async function pick(select: Locator, name: string): Promise<void> {
  await select.click();
  const option = select.page().getByRole("option", { name, exact: true });
  await expect(option).toBeVisible();
  await option.evaluate(async (el) => {
    const moving = el.closest("[popover]")?.getAnimations({ subtree: true }) ?? [];
    await Promise.allSettled(moving.map((one) => one.finished));
  });
  await option.click();
}

/** One step of Home's setup list, by its name. */
export const stepOf = (page: Page, name: string): Locator =>
  page.getByRole("listitem").filter({ has: page.getByText(name, { exact: true }) });

/** The message sits under its field, and the field points at it (aria-describedby). */
export async function expectErrorUnder(field: Locator, message: Locator): Promise<void> {
  await expect(message).toBeVisible();
  await expect(field).toHaveAttribute("aria-invalid", "true");
  const id = await message.evaluate((el) => el.closest("[id]")?.id ?? "");
  expect(id).not.toBe("");
  expect((await field.getAttribute("aria-describedby")) ?? "").toContain(id);
  const [f, m] = [await field.boundingBox(), await message.boundingBox()];
  expect(f && m && m.y >= f.y + f.height - 1).toBe(true);
}
