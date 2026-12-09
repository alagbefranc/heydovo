import { readFileSync } from "node:fs";

import { type Page, expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { MESSAGES, fill } from "../src/lib/i18n";
import { seedVendorPerson, sql } from "./db";
import { expectScreenFits } from "./fits";
import { asOwnClient, signedIn } from "./stack";

/**
 * Get started "Your licence" on the real stack (D-194, D-195, D-196): a home-services trade under
 * review (the token carries its store), a clinic applicant (it does not yet), and a grocer, who
 * has no licence card, at 390 and 1440 px.
 * Real files go through the portal Worker, the real api-gateway and vendor-service into its local R2
 * bucket, and back: a small PDF and a PNG are stored (rows checked in Postgres), the PNG is
 * downloaded and compared byte for byte; a forged file and one over 10 MB are refused on the page
 * before anything is sent; a forged body sent past the page is refused by the gateway. axe, CSP,
 * no blue and `expectScreenFits` on each state. With E2E_SHOTS_DIR set (a folder outside the repo)
 * each state is photographed.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
test.setTimeout(180_000);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const dir = process.env["E2E_SHOTS_DIR"];

/** A small but real PDF (one blank page) and a real 1×1 PNG. */
const PDF = Buffer.from(
  "%PDF-1.4\n1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj\n" +
    "2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj\n" +
    "3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]>>endobj\n" +
    "trailer<</Root 1 0 R>>\n%%EOF\n",
);
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);
/** Plain text named and typed as a PDF. */
const FORGED = Buffer.from("this is not a pdf, whatever its name says\n");

const settled = (page: Page) =>
  page.waitForFunction(
    () =>
      document.getAnimations().every((a) => a.playState !== "running") &&
      [...document.images]
        .filter((img) => img.checkVisibility())
        .every((img) => img.complete && img.naturalWidth > 0),
  );

const rows = (vendorId: string) =>
  sql(`select coalesce(string_agg(kind || ' ' || content_type || ' ' || size_bytes || ' ' || status
                 || ' ' || coalesce(expires_at::text, '-'), ',' order by created_at), '')
         from vendors.vendor_documents where vendor_id = '${vendorId}'`);

test("a trade sends its licence and insurance, sees them, and downloads one (en)", async ({
  page,
  context,
}, info) => {
  const t = MESSAGES.en;
  const csp = await watchCsp(page);
  const shot = async (name: string, still = true): Promise<void> => {
    if (dir === undefined) return;
    await page.mouse.move(0, 0);
    // The uploading state spins until the file is let through: photographed as it is.
    if (still) await settled(page);
    await page.screenshot({ path: `${dir}/docs-${name}-en-${info.project.name}.png` });
  };
  const check = async (fits = true): Promise<void> => {
    if (fits) await expectScreenFits(page);
    await expectAccessible(page);
    await expectNoBlue(page);
  };
  const uploads: string[] = [];
  page.on("request", (r) => {
    const path = new URL(r.url()).pathname;
    if (path.includes("upload")) uploads.push(path);
  });

  const person = await seedVendorPerson({
    storeName: "Lavoie Plumbing",
    status: "under_review",
    kind: "service",
    category: "home_services",
  });
  await signedIn(context, person);

  // Get started: every service vendor has the optional licence card (D-196), the one next step.
  await page.goto("/en");
  await expect(page.getByText(fill(t.progressDone, { done: "1", total: "5" }))).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("heading", { name: t.step_licence })).toBeVisible();
  await page.waitForLoadState("networkidle");
  await check(false);
  await page.getByRole("heading", { name: t.step_licence }).scrollIntoViewIfNeeded();
  await shot("0-get-started");
  await page.getByRole("link", { name: t.cta_licence }).click({ timeout: 30_000 });
  await expect(page.getByRole("heading", { level: 1, name: t.licenceTitle })).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "3", total: "7" }) }),
  ).toBeVisible();
  await page.waitForLoadState("networkidle");
  await check();
  await shot("1-empty");

  // Send with nothing: what it is and the file are both asked for; nothing sent.
  await page.getByRole("button", { name: t.sendFile, exact: true }).click();
  await expect(page.getByText(t.errKindNone, { exact: true }).first()).toBeVisible();
  await expect(page.getByText(t.errFileNone, { exact: true }).first()).toBeVisible();
  await check();
  await shot("2-errors-empty");

  // A forged file (text named .pdf) and one over 10 MB: refused on the page, nothing sent.
  await page.getByRole("button", { name: t.doc_licence, exact: true }).click();
  const input = page.locator('input[type="file"]');
  await input.setInputFiles({ name: "licence.pdf", mimeType: "application/pdf", buffer: FORGED });
  await expect(page.getByText(t.errFileType, { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: t.sendFile, exact: true }).click();
  await expect(page.getByText(t.errFileType, { exact: true }).first()).toBeVisible();
  await check();
  await shot("3-error-forged");
  const big = Buffer.alloc(10_000_001, 0x20);
  PDF.copy(big);
  await input.setInputFiles({ name: "licence.pdf", mimeType: "application/pdf", buffer: big });
  await expect(page.getByText(t.errFileTooBig, { exact: true }).first()).toBeVisible();
  await check();
  await shot("4-error-too-big");
  expect(uploads).toEqual([]);

  // The licence (a real PDF) with its expiry date; held at the Worker's door while it is
  // photographed uploading, then let through to the real gateway.
  await input.setInputFiles({ name: "licence.pdf", mimeType: "application/pdf", buffer: PDF });
  await expect(page.getByText(t.errFileTooBig, { exact: true }).first()).toHaveCount(0);
  const expiry = page.getByRole("combobox", { name: t.expiryLabel });
  await expiry.fill("2027-06-30");
  await expiry.press("Tab");
  let release: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    release = r;
  });
  await page.route("**/api/vendor-service/uploadDocument", async (route) => {
    await held;
    await route.continue();
  });
  await page.getByRole("button", { name: t.sendFile, exact: true }).click();
  await expect(page.getByRole("button", { name: t.sendFile, exact: true })).toHaveAttribute(
    "aria-busy",
    "true",
  );
  await shot("5-uploading", false);
  await expectNoBlue(page);
  const answered = page.waitForResponse((r) => r.url().endsWith("/uploadDocument"));
  release();
  expect((await answered).status()).toBe(200);
  await page.unroute("**/api/vendor-service/uploadDocument");
  const list = page.getByRole("list", { name: t.sentTitle });
  await expect(list.getByText(t.kind_professional_licence)).toBeVisible({ timeout: 30_000 });
  await expect(list.getByText(t.docStatus_pending)).toBeVisible();

  // The insurance (a real PNG).
  await page.getByRole("button", { name: t.doc_insurance, exact: true }).click();
  await input.setInputFiles({ name: "insurance.png", mimeType: "image/png", buffer: PNG });
  await page.getByRole("button", { name: t.sendFile, exact: true }).click();
  await expect(list.getByText(t.kind_insurance_liability)).toBeVisible({ timeout: 30_000 });
  await check(false);
  await shot("6-sent-list");
  expect(rows(person.vendorId)).toBe(
    `professional_licence application/pdf ${String(PDF.length)} pending 2027-06-30,` +
      `insurance_liability image/png ${String(PNG.length)} pending -`,
  );

  // Downloaded back as a file, never opened here: the same bytes, under our own name.
  const downloading = page.waitForEvent("download");
  await page
    .getByRole("button", { name: fill(t.downloadLabel, { kind: t.kind_insurance_liability }) })
    .click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe("hey-dovo-insurance-liability.png");
  expect(readFileSync(await download.path()).equals(PNG)).toBe(true);
  expect(page.url()).toContain("/en/setup/licence");

  // A forged body sent past the page (a PNG declared a PDF): the gateway refuses it, nothing stored.
  const forged = await page.evaluate(async (contentBase64) => {
    const res = await fetch("/api/vendor-service/uploadDocument", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        kind: "other",
        contentType: "application/pdf",
        contentBase64,
        idempotencyKey: `forged-${crypto.randomUUID()}`,
      }),
    });
    return res.status;
  }, PNG.toString("base64"));
  expect(forged).toBe(400);
  expect(rows(person.vendorId).split(",")).toHaveLength(2);

  // Done: the success screen, then Get started with the licence done and step 2 next.
  await page.getByRole("button", { name: t.finishFiles, exact: true }).click();
  await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible();
  await expect(page.getByText(t.licence_toast, { exact: true })).toBeVisible();
  await page.getByRole("link", { name: t.doneButton }).click();
  await expect(page.getByRole("link", { name: t.cta_where })).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("link", { name: t.cta_licence })).toHaveCount(0);
  await expectNoCspViolations(page, csp);
});

test("an applicant sends a licence before the token carries the store (fr)", async ({
  page,
  context,
}, info) => {
  const t = MESSAGES.fr;
  const csp = await watchCsp(page);
  const person = await seedVendorPerson({
    storeName: "Clinique Lavoie",
    status: "applied",
    kind: "service",
    category: "wellness",
    applicant: true,
  });
  await signedIn(context, person);
  await page.goto("/fr/setup/licence");
  await expect(page.getByRole("heading", { level: 1, name: t.licenceTitle })).toBeVisible({
    timeout: 30_000,
  });
  // No answer kept on this device: the page is still a service vendor's step 3 of 7.
  await expect(
    page.getByRole("progressbar", { name: fill(t.wizProgress, { n: "3", total: "7" }) }),
  ).toBeVisible();
  await page.getByRole("button", { name: t.doc_licence, exact: true }).click();
  await page
    .locator('input[type="file"]')
    .setInputFiles({ name: "permis.png", mimeType: "image/png", buffer: PNG });
  const sent = page.waitForRequest("**/api/vendor-service/uploadApplicationDocument");
  await page.getByRole("button", { name: t.sendFile, exact: true }).click();
  await sent;
  const list = page.getByRole("list", { name: t.sentTitle });
  await expect(list.getByText(t.kind_professional_licence)).toBeVisible({ timeout: 30_000 });
  await expect(list.getByText(t.docStatus_pending)).toBeVisible();
  // No store on the token: nothing to download through the owner's route.
  await expect(page.getByRole("button", { name: t.download })).toHaveCount(0);
  await expectScreenFits(page);
  await expectAccessible(page);
  await expectNoBlue(page);
  if (dir !== undefined) {
    await settled(page);
    await page.screenshot({ path: `${dir}/docs-applicant-fr-${info.project.name}.png` });
  }
  expect(rows(person.vendorId)).toBe(
    `professional_licence image/png ${String(PNG.length)} pending -`,
  );
  await expectNoCspViolations(page, csp);
});

test("a grocer has no licence card on Get started (D-196: service vendors only)", async ({
  page,
  context,
}) => {
  const t = MESSAGES.en;
  await signedIn(
    context,
    await seedVendorPerson({ storeName: "Lavoie Market", status: "under_review" }),
  );
  await page.goto("/en");
  await expect(page.getByText(fill(t.progressDone, { done: "1", total: "4" }))).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("link", { name: t.cta_where })).toBeVisible();
  await expect(page.getByRole("heading", { name: t.step_licence })).toHaveCount(0);
  await expect(page.getByRole("link", { name: t.cta_licence })).toHaveCount(0);
});

test("the licence page's server HTML carries no style attribute (CSP)", async ({
  page,
  context,
}) => {
  const person = await seedVendorPerson({
    status: "under_review",
    kind: "service",
    category: "wellness",
  });
  await signedIn(context, person);
  for (const lang of ["en", "fr"]) {
    const answer = await page.request.get(`/${lang}/setup/licence`);
    expect(answer.status()).toBe(200);
    expect(await answer.text()).not.toMatch(/<[^>]+\sstyle="/);
  }
});
