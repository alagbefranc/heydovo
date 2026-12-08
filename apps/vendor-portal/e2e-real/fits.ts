import { type Page, expect } from "@playwright/test";

/**
 * A wizard screen fits the screen (900 px at 1440, 844 px on the phone) and its footer is the last
 * thing in the card: its top below the last field's bottom, so no field hides under it.
 */
export async function expectScreenFits(page: Page): Promise<void> {
  const [lastField, foot, overflow] = await page.evaluate(() => {
    const fields = [...document.querySelectorAll("#main input:not([type=hidden]), #main button")]
      .filter((el) => el.checkVisibility())
      .map((el) => el.getBoundingClientRect().bottom + window.scrollY);
    const footer = document.querySelector("form footer")?.getBoundingClientRect().top ?? 0;
    return [
      Math.max(...fields),
      footer + window.scrollY,
      document.documentElement.scrollHeight - window.innerHeight,
    ];
  });
  expect(foot).toBeGreaterThanOrEqual(lastField);
  expect(overflow).toBeLessThanOrEqual(0);
}
