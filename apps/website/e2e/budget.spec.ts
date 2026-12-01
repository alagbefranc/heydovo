import { type CDPSession, type Page, expect, test } from "@playwright/test";

/**
 * The page-speed budget (D-066, in place of Lighthouse; apps/website/CLAUDE.md "Page-speed
 * budget"): the landing page on a throttled phone, in Chromium through the DevTools protocol.
 *
 * Profile: Lighthouse's own "devtools" mobile throttling for slow 4G, so the numbers compare with
 * Lighthouse's: 562.5 ms request latency (150 ms x 3.75), 1474.56 kbit/s down (1.6 Mbit/s x 0.9),
 * 675 kbit/s up (750 kbit/s x 0.9), CPU slowed 4x, a 390 x 844 Pixel 7 viewport, empty cache.
 *
 * Measured: largest contentful paint and cumulative layout shift (from the browser's own
 * PerformanceObserver entries), and the bytes on the wire for everything the page loads before it
 * settles (CDP `encodedDataLength`, headers included), in total and for scripts; stylesheets are
 * reported too. Astryx's prebuilt stylesheet (304 KB raw, 48 KB gzipped) is part of the total.
 * `wrangler dev` gzips text like Cloudflare does (which may use Brotli, a little smaller), so the
 * local numbers are close to staging's; run against staging with E2E_BASE_URL.
 *
 * The limits are the measured values on the build container (2026-12-01: LCP 2.02 to 2.24 s, CLS
 * 0, 462 KB in 21 requests, 236 KB of script, 57 KB of CSS, five runs) with about 30 % headroom;
 * apps/website/CLAUDE.md records them. Raise one only with a reason written there.
 */

const BUDGET = {
  /** Largest contentful paint, ms (research.md §8.5 targets 2.0 s on a real phone on 4G). */
  lcpMs: 3000,
  /** Cumulative layout shift (research.md §8.5: 0.02 or less). */
  cls: 0.02,
  /** Everything transferred before the page settles, bytes. */
  totalBytes: 600_000,
  /** JavaScript transferred, bytes. */
  scriptBytes: 300_000,
} as const;

const KBIT = 1024 / 8;
const PROFILE = {
  latency: 562.5,
  downloadThroughput: 1474.56 * KBIT,
  uploadThroughput: 675 * KBIT,
  cpuSlowdown: 4,
} as const;

interface Transfer {
  type: string;
  url: string;
  bytes: number;
}

async function throttle(page: Page): Promise<{ cdp: CDPSession; transfers: Transfer[] }> {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  await cdp.send("Network.emulateNetworkConditions", {
    offline: false,
    latency: PROFILE.latency,
    downloadThroughput: PROFILE.downloadThroughput,
    uploadThroughput: PROFILE.uploadThroughput,
  });
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: PROFILE.cpuSlowdown });
  const types = new Map<string, { type: string; url: string }>();
  const transfers: Transfer[] = [];
  cdp.on("Network.responseReceived", (e) => {
    types.set(e.requestId, { type: e.type, url: e.response.url });
  });
  cdp.on("Network.loadingFinished", (e) => {
    const info = types.get(e.requestId) ?? { type: "Other", url: "" };
    transfers.push({ ...info, bytes: e.encodedDataLength });
  });
  return { cdp, transfers };
}

declare global {
  interface Window {
    __lcp?: number;
    __cls?: number;
  }
}

for (const path of ["/", "/fr"]) {
  test(`${path} stays within the page-speed budget on a throttled phone`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.name !== "chromium-mobile-390", "CDP throttling: Chromium, phone");
    test.setTimeout(120_000);
    await page.addInitScript(() => {
      window.__lcp = 0;
      window.__cls = 0;
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) window.__lcp = entry.startTime;
      }).observe({ type: "largest-contentful-paint", buffered: true });
      new PerformanceObserver((list) => {
        for (const entry of list.getEntries() as (PerformanceEntry & {
          value: number;
          hadRecentInput: boolean;
        })[]) {
          if (!entry.hadRecentInput) window.__cls = (window.__cls ?? 0) + entry.value;
        }
      }).observe({ type: "layout-shift", buffered: true });
    });
    const { transfers } = await throttle(page);
    await page.goto(path, { waitUntil: "networkidle" });
    // Let the last paints land (no input, so LCP is still open), then read the entries.
    await page.waitForTimeout(1500);
    const lcp = await page.evaluate(() => window.__lcp ?? 0);
    const cls = await page.evaluate(() => window.__cls ?? 0);
    const total = transfers.reduce((sum, t) => sum + t.bytes, 0);
    const scripts = transfers
      .filter((t) => t.type === "Script")
      .reduce((sum, t) => sum + t.bytes, 0);
    const styles = transfers
      .filter((t) => t.type === "Stylesheet")
      .reduce((sum, t) => sum + t.bytes, 0);
    const measured = {
      lcpMs: Math.round(lcp),
      cls: Number(cls.toFixed(4)),
      totalBytes: total,
      scriptBytes: scripts,
      styleBytes: styles,
      requests: transfers.length,
    };
    testInfo.annotations.push({ type: "measured", description: JSON.stringify(measured) });
    // The measurement, for the CI log and for setting the limits (apps/website/CLAUDE.md).
    // eslint-disable-next-line no-console
    console.log(`page-speed ${path}: ${JSON.stringify(measured)}`);

    expect(lcp, "largest contentful paint was measured").toBeGreaterThan(0);
    expect(measured.lcpMs, "LCP (ms)").toBeLessThanOrEqual(BUDGET.lcpMs);
    expect(measured.cls, "CLS").toBeLessThanOrEqual(BUDGET.cls);
    expect(measured.totalBytes, "bytes transferred").toBeLessThanOrEqual(BUDGET.totalBytes);
    expect(measured.scriptBytes, "script bytes").toBeLessThanOrEqual(BUDGET.scriptBytes);
  });
}
