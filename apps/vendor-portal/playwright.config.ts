import { basePlaywright } from "@heydovo/config/playwright";
import { defineConfig, devices } from "@playwright/test";

/**
 * E2E for apps/vendor-portal without a backend: the pages that need none (sign-in, the redirects,
 * the headers), on the production build in the Workers runtime (`pnpm e2e:serve`), at phone width
 * (390 px) and desktop width (1440 px), in English and French, with axe. Nothing is faked: every
 * case here makes no call past this Worker (Turnstile's widget loads only on submit), but for
 * import.spec.ts, which answers the page's calls itself to lose and refuse them. Sign-in,
 * the code step and the landing page run against the real stack in e2e-real/.
 * Chromium only here: WebKit keeps no Secure cookie on http://localhost, which e2e-real needs, so
 * both suites use the same engine; CI may add Firefox (installed for @playwright/test 1.63.0).
 */
/** Must match the port in package.json's `e2e:serve`. */
const PORT = 8796;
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
          url: `${baseURL}/en/sign-in`,
          reuseExistingServer: !process.env["CI"],
          timeout: 300_000,
          env: { NEXT_TELEMETRY_DISABLED: "1" },
        },
      }
    : {}),
});
