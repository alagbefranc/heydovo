import { type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import { expectAccessible, expectNoCspViolations, watchCsp } from "../e2e/fake";
import { seedLink, seedUser, sql } from "./db";

/**
 * The secure pages against the real stack (global-setup.ts; D-126): this app's Worker build, the
 * real api-gateway (Turnstile with Cloudflare's test keys, rate limits, link resolution),
 * auth-security-service and user-service, on a real Postgres. Nothing in the browser is faked.
 * These replaced the fake-backed tests in e2e/pages.spec.ts for the same behaviour (D-126 item 3).
 */

const en = MESSAGES.en;
const fr = MESSAGES.fr;
const skip = process.env["E2E_REAL_SKIP"];
test.skip(skip !== undefined, skip ?? "");

const h1 = (page: Page) => page.getByRole("heading", { level: 1 });

/**
 * A refusal auth-security throws (LINK_EXPIRED, LINK_USED, LINK_INVALID) does not come back over
 * Wrangler's local dev registry, which joins the separate `wrangler dev` sessions: the call hangs
 * and the gateway answers UNAVAILABLE ("Something went wrong"). Answers that succeed cross it. One
 * session for every Worker needs Wrangler's `--config` (refused by scripts/check-bindings.mjs) or
 * Miniflare as a new dependency; until one is approved these stay fixme, and e2e/pages.spec.ts
 * keeps their fake-backed stand-ins.
 */
const REFUSALS_HANG =
  "a refusal thrown across Wrangler's dev registry hangs (see REFUSALS_HANG); stand-in in e2e/pages.spec.ts";

/** The screen's sketch: one, decorative, served from this origin and actually loaded. */
async function expectSketch(page: Page): Promise<void> {
  const art = page.locator("main img.sp-art");
  await expect(art).toHaveCount(1);
  await expect(art).toHaveAttribute("alt", "");
  await expect
    .poll(() => art.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0))
    .toBe(true);
}

test.describe("link states, resolved by auth-security through the gateway", () => {
  for (const [name, options, title] of [
    ["expired", { expiresInMin: -1 }, en.expiredTitle],
    ["used", { used: true }, en.usedTitle],
  ] as const) {
    test(`an ${name} link shows its own state`, async ({ page }) => {
      test.fixme(true, REFUSALS_HANG);
      const csp = await watchCsp(page);
      const link = seedLink(seedUser(), "not_me", options);
      await page.goto(`/l/${link.token}`);
      await expect(h1(page)).toHaveText(title);
      await expectSketch(page);
      await expectAccessible(page);
      await expectNoCspViolations(page, csp);
    });
  }

  test("a well-formed token nobody issued is invalid", async ({ page }) => {
    test.fixme(true, REFUSALS_HANG);
    const link = seedLink(seedUser(), "not_me");
    // Same shape, one character changed: no row has its hash.
    const other = `${link.token.slice(0, -1)}${link.token.endsWith("A") ? "B" : "A"}`;
    await page.goto(`/l/${other}`);
    await expect(h1(page)).toHaveText(en.invalidTitle);
  });

  test("a tampered token is refused without any call", async ({ page }) => {
    const calls: string[] = [];
    page.on("request", (r) => {
      if (r.url().includes("/l/api/")) calls.push(r.url());
    });
    const link = seedLink(seedUser(), "not_me");
    await page.goto(`/l/${link.token.slice(0, 20)}`);
    await expect(h1(page)).toHaveText(en.invalidTitle);
    expect(calls).toEqual([]);
  });

  test("a topup link says it is no longer used (D-089)", async ({ page }) => {
    const link = seedLink(seedUser(), "topup");
    await page.goto(`/l/${link.token}`);
    await expect(h1(page)).toHaveText(en.retiredTitle);
  });
});

test("not me: opening changes nothing, one tap freezes the account, the link then is used", async ({
  page,
}) => {
  const csp = await watchCsp(page);
  const userId = seedUser();
  const link = seedLink(userId, "not_me");
  const frozen = () =>
    sql(`select count(*) from authsec.blocks where subject_type = 'user'
         and subject_id = '${userId}' and kind = 'frozen';`);
  await page.goto(`/l/${link.token}`);
  await expect(h1(page)).toHaveText(en.notMeTitle);
  await expectAccessible(page);
  expect(frozen()).toBe("0");
  expect(sql(`select used_at is null from authsec.secure_links where id = '${link.id}';`)).toBe(
    "t",
  );

  await page.getByRole("button", { name: en.notMeButton }).click();
  await expect(h1(page)).toHaveText(en.frozenDoneTitle);
  await expectSketch(page);
  expect(frozen()).toBe("1");
  expect(sql(`select used_at is not null from authsec.secure_links where id = '${link.id}';`)).toBe(
    "t",
  );
  await expectNoCspViolations(page, csp);
});

test.describe("French", () => {
  test("the user's language (user-service, through auth-security) sets the page", async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const link = seedLink(seedUser("fr", "Élodie"), "not_me");
    await page.goto(`/l/${link.token}`);
    await expect(page.locator("html")).toHaveAttribute("lang", "fr-CA");
    await expect(h1(page)).toHaveText(fr.notMeTitle);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
    await page.getByRole("button", { name: fr.switchTo }).click();
    await expect(h1(page)).toHaveText(en.notMeTitle);
    await expect(page.locator("html")).toHaveAttribute("lang", "en-CA");
  });

  test.describe("a French browser", () => {
    test.use({ locale: "fr-CA" });
    test("sees French states", async ({ page }) => {
      test.fixme(true, REFUSALS_HANG);
      const link = seedLink(seedUser(), "not_me", { expiresInMin: -1 });
      await page.goto(`/l/${link.token}`);
      await expect(h1(page)).toHaveText(fr.expiredTitle);
      await expectAccessible(page);
    });
  });
});

test.describe("the gateway's own refusals, through this origin", () => {
  test("a call without a Turnstile token is refused and changes nothing", async ({ request }) => {
    const userId = seedUser();
    const link = seedLink(userId, "not_me");
    const response = await request.post("/l/api/auth-security-service/freeze", {
      headers: { "content-type": "application/json", "x-link-token": link.token },
      data: {},
    });
    expect(response.ok()).toBe(false);
    expect(((await response.json()) as { error: { code: string } }).error.code).toBe(
      "TURNSTILE_FAILED",
    );
    expect(sql(`select used_at is null from authsec.secure_links where id = '${link.id}';`)).toBe(
      "t",
    );
  });

  test("a route that is not this app's is not passed on", async ({ request }) => {
    const response = await request.post("/l/api/vendor-service/listStaff", { data: {} });
    expect(response.status()).toBe(404);
  });
});
