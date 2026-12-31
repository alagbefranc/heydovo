import type { BrowserContext, Page } from "@playwright/test";

import { COOKIES } from "../src/worker/session";
import { AT, type Held, type Service, service } from "../test/fake-catalogue";

/** What is the catalogue's to answer; anything else the pages ask for is an empty list. */
const CATALOGUE =
  /\/(?:listVendorProducts|getVendorProduct|upsertProduct|\w+Imports?|addImportRows|saveImportItem)$/;

/**
 * A signed-in store for the suite without a backend: the page is let in by the shape of its session
 * cookie, and every call it makes is answered here (test/fake-catalogue.ts runs the
 * catalogue's own code). So an answer can be lost, refused or late on purpose; the real services are in e2e-real/.
 */
export async function fakeStore(
  context: BrowserContext,
  {
    rows = [],
    words,
    shared,
    isStaff = false,
    isOwner = false,
    status = "approved",
    kind = "product",
    category = "groceries",
    locations = [{ locationId: AT, address: { line1: "12 Main St", city: "Toronto" } }],
  }: {
    rows?: Partial<Held>[];
    /** Words for age-restricted goods: the service's own list is empty until the owner has one. */
    words?: { words: string[]; safe: string[] };
    /** Another device of the store that this one already is on. */
    shared?: Service;
    isStaff?: boolean;
    /** What the Worker says of the owner's token (X-VP-Owner). */
    isOwner?: boolean;
    status?: string;
    kind?: "product" | "service";
    category?: string;
    locations?: { locationId: string; address: { line1: string; city: string } }[];
  } = {},
): Promise<Service> {
  const fake =
    shared ??
    (await service(rows, {
      locations: locations.map(({ locationId }) => locationId),
      ...(words === undefined ? {} : { words }),
    }));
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
        ...(isOwner ? { headers: { "x-vp-owner": "1" } } : {}),
        json: {
          ...{ displayName: "Corner Market", status, kind },
          categories: [category],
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
    if (!CATALOGUE.test(pathname)) {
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
