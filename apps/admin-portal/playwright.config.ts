import { basePlaywright } from "@heydovo/config/playwright";
import { defineConfig, devices } from "@playwright/test";

/**
 * E2E for the staff portal without a backend: the Worker build in the Workers runtime
 * (`pnpm e2e:serve`), at phone width (390 px) and desktop width (1440 px), with axe. The Worker is
 * real, and what stands behind it is missing, so a page that needs an answer gets a made-up one in
 * the browser (e2e/browser.ts, fake-turnstile.ts). Sign-in, the two locks and the staff check run
 * against the real services in e2e-real/. Chromium only, as the vendor portal's: WebKit keeps no
 * Secure cookie on http://localhost.
 */
/** Must match the port in package.json's `e2e:serve`. */
const PORT = 8850;
const baseURL = process.env["E2E_BASE_URL"] ?? `http://localhost:${String(PORT)}`;

const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 };
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

export default defineConfig({
  ...basePlaywright,
  testDir: "./e2e",
  timeout: 60_000,
  use: { ...basePlaywright.use, baseURL, locale: "en-CA" },
  projects: [
    {
      name: "chromium-mobile-390",
      use: { ...devices["Pixel 7"], ...phone, isMobile: true, hasTouch: true },
    },
    { name: "chromium-desktop-1440", use: { ...devices["Desktop Chrome"], ...desktop } },
  ],
  ...(process.env["E2E_BASE_URL"] === undefined
    ? {
        webServer: {
          command: "pnpm e2e:serve",
          url: `${baseURL}/sign-in`,
          reuseExistingServer: !process.env["CI"],
          timeout: 300_000,
          env: { NEXT_TELEMETRY_DISABLED: "1" },
        },
      }
    : {}),
});
