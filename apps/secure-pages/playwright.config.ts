import { basePlaywright } from "@heydovo/config/playwright";
import { defineConfig, devices } from "@playwright/test";

/**
 * E2E for apps/secure-pages (docs/TESTING.md; apps/secure-pages/CLAUDE.md "Tests"): every page at
 * phone width (390 px) and desktop width (1440 px), in Chromium, WebKit and Firefox. A machine with
 * only Chromium installed runs `pnpm test:e2e --project='chromium-*'`; CI runs each browser in a
 * job of its own by the first word of the project's name (.github/workflows/ci.yml): a new browser
 * joins its matrix.
 *
 * The server is the production build on the Workers runtime (`pnpm build:worker`, then
 * `wrangler dev`), as the website's. The api-gateway and Turnstile are faked in the browser
 * (e2e/fake.ts): no live call leaves the machine.
 */
/** Must match the port in package.json's `e2e:serve`. */
const PORT = 8798;
const baseURL = process.env["E2E_BASE_URL"] ?? `http://127.0.0.1:${String(PORT)}`;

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
    {
      name: "webkit-mobile-390",
      use: { ...devices["iPhone 15"], ...phone, isMobile: true, hasTouch: true },
    },
    { name: "webkit-desktop-1440", use: { ...devices["Desktop Safari"], ...desktop } },
    // Firefox has no mobile emulation: the phone width without touch or a mobile user agent.
    {
      name: "firefox-mobile-390",
      use: { ...devices["Desktop Firefox"], ...phone, deviceScaleFactor: 1 },
    },
    { name: "firefox-desktop-1440", use: { ...devices["Desktop Firefox"], ...desktop } },
  ],
  ...(process.env["E2E_BASE_URL"] === undefined
    ? {
        webServer: {
          // A package script with literal arguments (scripts/check-bindings.mjs reads them).
          command: "pnpm e2e:serve",
          url: `${baseURL}/l/healthcheck-not-a-token`,
          reuseExistingServer: !process.env["CI"],
          timeout: 300_000,
          env: { NEXT_TELEMETRY_DISABLED: "1" },
        },
      }
    : {}),
});
