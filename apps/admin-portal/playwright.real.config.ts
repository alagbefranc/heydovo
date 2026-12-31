import { basePlaywright } from "@heydovo/config/playwright";
import { defineConfig, devices } from "@playwright/test";

import { ORIGIN } from "./e2e-real/stack";

/**
 * E2E against the real stack (e2e-real/global-setup.ts, D-126, D-247): Postgres and Supabase Auth in
 * Docker, the real api-gateway and auth-security-service Workers beside this app's Worker build, and
 * Turnstile's test keys. Run with `pnpm test:e2e:real` (needs Docker, and the network for Turnstile;
 * not part of `pnpm test`). Chromium at 390 and 1440 px, as the suite without a backend.
 */
const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 };
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

export default defineConfig({
  ...basePlaywright,
  testDir: "./e2e-real",
  outputDir: "test-results/real",
  globalSetup: "./e2e-real/global-setup.ts",
  timeout: 90_000,
  workers: 2,
  use: { ...basePlaywright.use, baseURL: ORIGIN, locale: "en-CA" },
  projects: [
    {
      name: "chromium-mobile-390",
      use: { ...devices["Pixel 7"], ...phone, isMobile: true, hasTouch: true },
    },
    { name: "chromium-desktop-1440", use: { ...devices["Desktop Chrome"], ...desktop } },
  ],
});
