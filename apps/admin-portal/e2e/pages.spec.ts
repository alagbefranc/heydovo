import { expect, test } from "@playwright/test";

import { WORDS, noticeText } from "../src/lib/words";
import { COOKIES } from "../src/worker/session";
import { asCookies, sessionCookies } from "./browser";
import {
  expectAccessible,
  expectFits,
  expectNoBlue,
  expectNoCspViolations,
  shot,
  watchCsp,
} from "./helpers";

/** The pages and routes on the real Worker build: who gets where, and what every answer carries. */

test("a signed-out visit goes to sign-in, which shows the email and nothing of the portal", async ({
  page,
}) => {
  const csp = await watchCsp(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.locator("html")).toHaveAttribute("lang", "en-CA");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.emailTitle);
  await expect(page.getByRole("navigation")).toHaveCount(0);
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectFits(page);
  await shot(page, "01-email");
  await expectNoCspViolations(page, csp);
});

test("the steps after the password need the password first", async ({ page }) => {
  for (const path of ["/sign-in/code", "/sign-in/authenticator", "/anything"]) {
    await page.goto(path);
    await expect(page, path).toHaveURL(/\/sign-in$/);
  }
});

test("someone signed in has no use for sign-in", async ({ page }) => {
  await page.context().addCookies(sessionCookies());
  await page.goto("/sign-in");
  await expect(page).toHaveURL(/:\d+\/$/);
});

test("nobody can sign up or reset a password here", async ({ page, request, baseURL }) => {
  await page.goto("/sign-in");
  await expect(page.getByRole("link", { name: /sign up|create|forgot|reset/i })).toHaveCount(0);
  await expect(page.getByText(/sign up|create an? account|forgot/i)).toHaveCount(0);
  for (const path of ["/auth/sign-up", "/auth/recover", "/auth/reset", "/api/anything"]) {
    const res = await request.post(path, { headers: { origin: baseURL ?? "" }, data: {} });
    expect(res.status(), path).toBe(404);
  }
});

test("the sign-in page says what the Worker did, and nothing a link says", async ({ page }) => {
  for (const said of ["out", "out-local", "out-limit", "idle", "ended", "late"]) {
    await page.context().addCookies(asCookies({ [COOKIES.said]: said }));
    await page.goto("/sign-in");
    await expect(page.getByText(noticeText(said) ?? "", { exact: true }), said).toBeVisible();
    await expectAccessible(page);
    await shot(page, `02-notice-${said}`);
  }
  await page.context().clearCookies();
  await page.goto("/sign-in?said=out&r=out#out");
  await expect(page.getByLabel(WORDS.emailLabel)).toBeVisible();
  await expect(page.getByText(noticeText("out") ?? "")).toHaveCount(0);
});

test("every page and static file is kept out of search, and pages carry the security headers", async ({
  page,
  request,
}) => {
  const res = await request.get("/sign-in");
  const headers = res.headers();
  const csp = headers["content-security-policy"] ?? "";
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/]{22}==' 'strict-dynamic'/);
  expect(csp).toContain("style-src 'self';");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toMatch(/unsafe-inline|unsafe-eval/);
  expect(headers).toMatchObject({
    "x-robots-tag": "noindex, nofollow",
    "x-frame-options": "DENY",
    "cache-control": "no-store, no-transform",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
  });
  expect(await res.text()).toMatch(/<meta name="robots" content="noindex, nofollow"/);
  expect((await request.get("/sign-in")).headers()["content-security-policy"]).not.toBe(csp);

  const files: { url: string; robots: string | undefined }[] = [];
  page.on("response", (r) => {
    if (/\/(_next|photos)\/|\.css$/.test(new URL(r.url()).pathname))
      files.push({ url: r.url(), robots: r.headers()["x-robots-tag"] });
  });
  await page.goto("/sign-in");
  await page.waitForLoadState("networkidle");
  expect(files.length).toBeGreaterThan(3);
  for (const { url, robots } of files) expect(robots, url).toBe("noindex, nofollow");
});

test("another site's POST is refused, and pages take GET and HEAD only", async ({ request }) => {
  for (const path of ["sign-in", "verify", "enrol/start", "enrol/verify", "session", "sign-out"]) {
    const res = await request.post(`/auth/${path}`, {
      headers: { origin: "https://evil.example" },
      data: {},
    });
    expect(res.status(), path).toBe(403);
    expect(res.headers()["set-cookie"]).toBeUndefined();
  }
  const post = await request.post("/sign-in", { data: {} });
  expect(post.status()).toBe(405);
  expect(post.headers()["allow"]).toBe("GET, HEAD");
});

test("an address with no page says so, in our own page", async ({ page }) => {
  const csp = await watchCsp(page);
  await page.context().addCookies(sessionCookies());
  const res = await page.goto("/reviews");
  expect(res?.status()).toBe(404);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.missingTitle);
  await expectAccessible(page);
  await expectNoBlue(page);
  await shot(page, "14-missing");
  await expect(page.getByRole("link", { name: WORDS.toHome })).toHaveAttribute("href", "/");
  await expectNoCspViolations(page, csp);
});
