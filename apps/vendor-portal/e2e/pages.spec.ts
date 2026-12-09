import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "./helpers";

/**
 * The pages that need no backend, on the real Worker build: sign-in in both languages, the
 * redirects that guard the signed-in pages, and the headers. No call leaves this Worker.
 */

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];

  test(`sign-in (${lang}) renders, is accessible, keeps to the CSP and uses no blue`, async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    await page.goto(`/${lang}/sign-in`);
    await expect(page.locator("html")).toHaveAttribute("lang", lang === "fr" ? "fr-CA" : "en-CA");
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.signInTitle);
    await expect(page.getByLabel(t.emailLabel)).toBeVisible();
    // The password is step (b), after the email (sign-in-steps.spec.ts checks it there).
    await page.getByLabel(t.emailLabel).fill("owner@corner.example");
    await page.getByRole("button", { name: t.continueButton }).click();
    await expect(page.getByLabel(t.passwordLabel)).toHaveAttribute("type", "password");
    await expect(page.getByRole("button", { name: t.signInButton })).toBeVisible();
    // Nothing on the page may hold the password as an attribute (native input, not controlled).
    await page.getByLabel(t.passwordLabel).fill("not-a-real-password");
    expect(await page.locator("[value='not-a-real-password']").count()).toBe(0);
    await expectAccessible(page);
    await expectNoBlue(page);
    await expectNoCspViolations(page, csp);
  });

  test(`sign-in (${lang}) says why it is showing, and only for its own reasons`, async ({
    page,
  }) => {
    await page.goto(`/${lang}/sign-in?r=idle`);
    await expect(page.getByText(t.noticeIdle)).toBeVisible();
    await expectAccessible(page);
    await page.goto(`/${lang}/sign-in?r=%3Cscript%3E`);
    await expect(page.getByText(t.noticeIdle)).toHaveCount(0);
  });

  test(`a signed-out visit to the portal (${lang}) goes to sign-in`, async ({ page }) => {
    await page.goto(`/${lang}`);
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
  });

  test(`the code step (${lang}) needs the password step first`, async ({ page }) => {
    await page.goto(`/${lang}/sign-in/2fa`);
    await expect(page).toHaveURL((url) => url.pathname + url.search === `/${lang}/sign-in`);
  });
}

test("an empty field is caught on the page, before any call", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.url().includes("/auth/")) calls.push(r.url());
  });
  await page.goto("/en/sign-in");
  await page.getByRole("button", { name: MESSAGES.en.continueButton }).click();
  await expect(page.getByText(MESSAGES.en.errEmail).first()).toBeVisible();
  await page.getByLabel(MESSAGES.en.emailLabel).fill("owner@corner.example");
  await page.getByRole("button", { name: MESSAGES.en.continueButton }).click();
  await page.getByRole("button", { name: MESSAGES.en.signInButton }).click();
  await expect(page.getByText(MESSAGES.en.errPassword).first()).toBeVisible();
  expect(calls).toEqual([]);
});

test("/ goes to the browser's language", async ({ browser }) => {
  const context = await browser.newContext({ locale: "fr-CA" });
  const page = await context.newPage();
  await page.goto("/");
  await expect(page).toHaveURL(/\/fr\/sign-in$/);
  await context.close();
});

test("every page carries the nonce CSP and the security headers (D-167)", async ({ request }) => {
  const res = await request.get("/en/sign-in");
  const csp = res.headers()["content-security-policy"] ?? "";
  expect(csp).toMatch(/script-src 'self' 'nonce-[A-Za-z0-9+/]{22}==' 'strict-dynamic'/);
  expect(csp).toContain("style-src 'self';");
  expect(csp).toContain("worker-src 'none'");
  expect(csp).toContain("frame-ancestors 'none'");
  expect(csp).not.toContain("unsafe-inline");
  expect(csp).not.toContain("unsafe-eval");
  expect(res.headers()["x-frame-options"]).toBe("DENY");
  expect(res.headers()["cache-control"]).toBe("no-store, no-transform");
  // A fresh nonce for every request.
  const again = (await request.get("/en/sign-in")).headers()["content-security-policy"];
  expect(again).not.toBe(csp);
});

test("a cross-site POST is refused before anything runs (CSRF)", async ({ request }) => {
  const res = await request.post("/auth/sign-out", { headers: { origin: "https://evil.example" } });
  expect(res.status()).toBe(403);
  expect(res.headers()["set-cookie"]).toBeUndefined();
});

test("a signed-out visit to Your licence goes to sign-in (D-195)", async ({ page }) => {
  await page.goto("/en/setup/licence");
  await expect(page).toHaveURL((url) => url.pathname + url.search === "/en/sign-in");
});

test("the uploads refuse a cross-site POST, and one with no session, before reading the file", async ({
  request,
}) => {
  const file = { kind: "other", contentType: "application/pdf", contentBase64: "JVBERi0=" };
  const evil = await request.post("/api/vendor-service/uploadDocument", {
    headers: { origin: "https://evil.example" },
    data: file,
  });
  expect(evil.status()).toBe(403);
  for (const path of ["uploadDocument", "uploadApplicationDocument", "getDocumentFile"]) {
    const res = await request.post(`/api/vendor-service/${path}`, {
      headers: { origin: "http://localhost:8796" },
      data: file,
    });
    expect(res.status(), path).toBe(401);
  }
  // The retired presigned-URL methods are not routed (D-194).
  const old = await request.post("/api/vendor-service/getApplicationUploadUrl", {
    headers: { origin: "http://localhost:8796" },
    data: {},
  });
  expect(old.status()).toBe(404);
});

test("a page takes GET and HEAD only (review L5)", async ({ request }) => {
  const res = await request.post("/en/sign-in", {
    headers: { origin: "http://localhost:8796" },
    data: {},
  });
  expect(res.status()).toBe(405);
  expect(res.headers()["allow"]).toBe("GET, HEAD");
});

test("the notices for too many codes and a sign-out the server did not hear", async ({ page }) => {
  await page.goto("/en/sign-in?r=codes");
  await expect(page.getByText(MESSAGES.en.noticeCodes)).toBeVisible();
  await page.goto("/fr/sign-in?r=out-local");
  await expect(page.getByText(MESSAGES.fr.noticeOutLocal)).toBeVisible();
  await expectAccessible(page);
});

test("the support link is underlined in running text (review L12)", async ({ page }) => {
  await page.goto("/en/sign-in");
  const link = page.getByRole("link", { name: "support@heydovo.com" });
  await expect(link).toHaveCSS("text-decoration-line", "underline");
});
