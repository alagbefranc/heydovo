import { basePlaywright } from "@heydovo/config/playwright";
import { defineConfig, devices } from "@playwright/test";

/**
 * E2E against the real stack (e2e-real/global-setup.ts, D-126): Postgres in Docker, the real
 * api-gateway, auth-security-service and user-service Workers beside this app's Worker build in one
 * `wrangler dev` session, Turnstile's test keys. Run with `pnpm test:e2e:real` (needs Docker and
 * the network for Turnstile; not part of `pnpm test`). The origin is `localhost`, the one the
 * gateway's ALLOWED_ORIGINS names in this suite.
 */
const PORT = 8799;
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 };
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

export default defineConfig({
  ...basePlaywright,
  testDir: "./e2e-real",
  outputDir: "test-results/real",
  globalSetup: "./e2e-real/global-setup.ts",
  timeout: 60_000,
  // One stack, one database: a few workers, never a race on the gateway's rate limits.
  workers: 2,
  use: { ...basePlaywright.use, baseURL: `http://localhost:${String(PORT)}`, locale: "en-CA" },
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
});
