import { basePlaywright } from "@heydovo/config/playwright";
import { defineConfig, devices } from "@playwright/test";

/**
 * E2E for apps/website (docs/TESTING.md): every page at phone width (390 px) and desktop width
 * (1440 px), in Chromium, WebKit and Firefox. The build container has only Chromium installed:
 * run `pnpm test:e2e --project='chromium-*'` there; CI installs the WebKit and Firefox builds for
 * @playwright/test 1.63.0 (D-066).
 *
 * The server is the production build on the Workers runtime: `pnpm build:worker` (OpenNext, then
 * the build stamp) with ENVIRONMENT=local, then `wrangler dev` (OpenNext's preview). Set E2E_BASE_URL to test a running server instead (for
 * example www-staging.heydovo.com in part 2).
 */
/** Must match the port in package.json's `e2e:serve`. */
const PORT = 8787;
const baseURL = process.env["E2E_BASE_URL"] ?? `http://127.0.0.1:${String(PORT)}`;

const phone = { viewport: { width: 390, height: 844 }, deviceScaleFactor: 2 };
const desktop = { viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 };

export default defineConfig({
  ...basePlaywright,
  testDir: "./e2e",
  timeout: 60_000,
  use: { ...basePlaywright.use, baseURL },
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
          // The build stamp must be "local", matching wrangler.jsonc's ENVIRONMENT var, or the Worker
          // refuses to serve (src/worker/build-stamp.ts).
          // A package script with literal arguments: scripts/check-bindings.mjs cannot read Wrangler
          // arguments built at run time, so it refuses them (infra/CLAUDE.md, allow-list).
          command: "pnpm e2e:serve",
          url: `${baseURL}/`,
          reuseExistingServer: !process.env["CI"],
          timeout: 300_000,
          env: { NEXT_TELEMETRY_DISABLED: "1" },
        },
      }
    : {}),
});
