import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  BOOKING,
  FINAL_HASH,
  FINAL_HIGHER,
  ORDER,
  PAGE,
  type Routes,
  TWO_CARDS,
  VAULT,
  fakeServices,
  pass,
  view,
} from "./fake";
import { fakeTurnstile } from "./fake-turnstile";

/**
 * No blue anywhere (D-178): no rendered element computes to a blue, the focus ring included (the
 * vendor portal's check, apps/vendor-portal/e2e/helpers.ts), and the Vault's text actions never
 * underline, at rest or on hover.
 */
const en = MESSAGES.en;
const AUTH = "auth-security-service";
const WALLET = "wallet-payments-service";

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

async function expectNoBlueWhileTabbing(page: Page): Promise<void> {
  expect(await blueIn(page)).toEqual([]);
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press("Tab");
    expect(await blueIn(page)).toEqual([]);
  }
}

const PAGES: [string, Routes][] = [
  ["pin_approve", { "order-booking-service/getStatus": { body: ORDER }, ...TWO_CARDS }],
  [
    "track",
    {
      "order-booking-service/getStatus": {
        body: { ...ORDER, status: "PREPARING", courierTrackingUrl: undefined },
      },
    },
  ],
  ["not_me", {}],
  // The booking pages (D-166): the final price with its difference, the late cancel, a booking tracked.
  ["final_price", { "order-booking-service/getFinalQuote": { body: FINAL_HIGHER } }],
  ["late_cancel", { "order-booking-service/getStatus": { body: BOOKING } }],
  ["track (booking)", { "order-booking-service/getStatus": { body: BOOKING } }],
];

test.describe("no blue (D-178)", () => {
  for (const [purpose, routes] of PAGES) {
    test(`${purpose}: nothing renders blue, the focus ring included`, async ({ page }) => {
      const link = purpose.split(" ")[0] ?? purpose;
      await fakeServices(page, {
        [`${AUTH}/resolveLink`]: view(link, {
          summaryHash: FINAL_HASH,
          amountCents: link === "late_cancel" ? BOOKING.totals.totalCents : undefined,
        }),
        ...routes,
      });
      await page.goto(PAGE);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      await page.waitForLoadState("networkidle");
      await expectNoBlueWhileTabbing(page);
    });
  }

  test("Cloudflare's box asked for, on opening the link and over the PIN (D-262)", async ({
    page,
  }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("vault"),
    });
    const cloudflare = await fakeTurnstile(page, "ask");
    await page.goto(PAGE);
    await expect(page.getByText(en.checkAsk)).toBeVisible();
    await expectNoBlueWhileTabbing(page);
    await cloudflare.box.click();
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(page.getByText(en.checkAsk)).toBeVisible();
    await expectNoBlueWhileTabbing(page);
  });

  test("the final price's decline confirm: no blue, its focus ring included", async ({ page }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("final_price", { summaryHash: FINAL_HASH }),
      "order-booking-service/getFinalQuote": { body: { ...FINAL_HIGHER, revision: 2 } },
    });
    await page.goto(PAGE);
    await page.getByRole("button", { name: en.finalDecline, exact: true }).click();
    await expect(page.getByRole("alertdialog")).toBeVisible();
    await expectNoBlueWhileTabbing(page);
    // The backdrop is the ink, see-through: never Astryx's blue-tinted navy (D-192; CRAFT_RULES T4,
    // greys never blue). The page-wide check reads no pseudo-element, so this one reads it.
    const backdrop = await page
      .locator("dialog[open]")
      .evaluate((el) => getComputedStyle(el, "::backdrop").backgroundColor);
    // rgb() or, for a color-mix, color(srgb r g b / a) in 0 to 1: either way blue never above red
    // or green.
    const [r, g, b] = (backdrop.match(/[\d.]+/g) ?? []).map(Number);
    expect(backdrop, backdrop).toMatch(/^(rgba?\(|color\(srgb )/);
    expect(b ?? 255, backdrop).toBeLessThanOrEqual(Math.min(r ?? 0, g ?? 0));
  });

  test("the Vault: no blue, and its text actions never underline", async ({ page, isMobile }) => {
    await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("vault"),
      [`${AUTH}/verifyVaultPin`]: {
        body: { vaultPass: pass(1), expiresAt: "2026-12-04T23:00:00Z" },
      },
      [`${WALLET}/getVault`]: { body: VAULT },
    });
    await page.goto(PAGE);
    await page.getByLabel(en.pinLabel, { exact: true }).fill("4826");
    await page.getByRole("button", { name: en.vaultOpenButton }).click();
    await expect(page.getByText("Visa •••• 4242")).toBeVisible();
    await expectNoBlueWhileTabbing(page);
    const actions = page.locator(".sp-text-action");
    expect(await actions.count()).toBeGreaterThan(1);
    for (const action of await actions.all()) {
      if (!isMobile) await action.hover();
      await expect(action).toHaveCSS("text-decoration-line", "none");
    }
  });
});
