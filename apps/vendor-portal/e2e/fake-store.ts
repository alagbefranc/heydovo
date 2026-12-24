import type { BrowserContext, Page } from "@playwright/test";

import { COOKIES } from "../src/worker/session";
import { AT, type Held, type Service, service } from "../test/fake-catalogue";

/**
 * A signed-in store for the suite without a backend: the page is let in by the shape of its session
 * cookie, and every call it makes is answered here (test/fake-catalogue.ts keeps the catalogue's
 * rules). So an answer can be lost, refused or late on purpose; the real services are in e2e-real/.
 */
export async function fakeStore(
  context: BrowserContext,
  {
    rows = [],
    isStaff = false,
    kind = "product",
    locations = [{ locationId: AT, address: { line1: "12 Main St", city: "Toronto" } }],
  }: {
    rows?: Partial<Held>[];
    isStaff?: boolean;
    kind?: "product" | "service";
    locations?: { locationId: string; address: { line1: string; city: string } }[];
  } = {},
): Promise<Service> {
  const fake = service(rows);
  await context.addCookies([
    {
      ...{ name: COOKIES.refresh, value: "9999999999.made-up", domain: "localhost", path: "/" },
      ...{ httpOnly: true, secure: true, sameSite: "Strict" as const },
    },
  ]);
  await context.route("**/api/**", async (route) => {
    const { pathname } = new URL(route.request().url());
    const method = pathname.slice(pathname.lastIndexOf("/") + 1);
    if (method === "getVendor") {
      await route.fulfill({
        json: {
          ...{ displayName: "Corner Market", status: "approved", kind },
          categories: ["groceries"],
          createdAt: "2026-12-01T15:00:00Z",
          locations: locations.map((place) => ({
            ...place,
            ...{ timezone: "America/Toronto", paused: false, closures: [] },
            hours: [{ weekday: 1, opens: "09:00", closes: "18:00" }],
          })),
        },
      });
      return;
    }
    if (!/\/(?:listVendorProducts|getVendorProduct|bulkUpload)$/.test(pathname)) {
      await route.fulfill({ json: { items: [] } });
      return;
    }
    if (isStaff && method !== "listVendorProducts") {
      await route.fulfill({ status: 403, json: { error: { code: "FORBIDDEN" } } });
      return;
    }
    const answer = await fake.door.post(pathname, route.request().postDataJSON());
    if (answer.ok) await route.fulfill({ json: answer.body });
    else if (answer.status === 0) await route.abort();
    else await route.fulfill({ status: answer.status, json: { error: { code: answer.code } } });
  });
  return fake;
}

/** A file as the store's own computer has it. */
export async function chooseFile(page: Page, name: string, bytes: string | Buffer): Promise<void> {
  await page.locator('input[type="file"]').setInputFiles({
    ...{ name, mimeType: "text/csv" },
    buffer: Buffer.from(bytes),
  });
}

/** The tab as "Duplicate" makes it: its own copy of what the first one keeps. */
export async function duplicate(page: Page): Promise<Page> {
  const kept = await page.evaluate(() => Object.entries(window.sessionStorage));
  const copy = await page.context().newPage();
  await copy.addInitScript((entries: [string, string][]) => {
    if (window.sessionStorage.length === 0)
      for (const [key, value] of entries) window.sessionStorage.setItem(key, value);
  }, kept);
  await copy.goto(page.url());
  return copy;
}
