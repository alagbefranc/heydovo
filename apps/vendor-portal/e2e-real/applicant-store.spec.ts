import { createHash } from "node:crypto";

import { expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import { portalOf } from "../src/lib/setup";
import { seedApplicant, sql, uuidv7 } from "./db";
import { REAL_PORT, asOwnClient, signInByApi, signedIn } from "./stack";

/**
 * D-197 on the real stack: a brand-new applicant (no row seeded in auth-security) applies through
 * the real gateway; vendor-service's outbox publisher sends `vendor.applied` and the owner's
 * `vendor.updated` over a real local queue to auth-security's inbox, which fills its staff index
 * and status cache. Before the token refreshes the applicant still uploads a document on the
 * applicant route; on the next sign-in the session carries the store as its owner, so Get started
 * step 2 saves to the server (the row in Postgres, nothing kept on the device) and the owner
 * downloads their own document. Nothing in auth-security is seeded by hand.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
test.setTimeout(180_000);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const origin = `http://localhost:${String(REAL_PORT)}`;
/** api-gateway's own port (e2e-real/global-setup.ts): the portal Worker routes neither document call yet. */
const gateway = `http://127.0.0.1:${String(REAL_PORT + 1)}`;
const accessToken = (cookies: string): string => {
  const pair = cookies.split("; ").find((p) => p.startsWith("__Host-vp-at="));
  if (pair === undefined) throw new Error("no access token");
  return pair.slice("__Host-vp-at=".length);
};

async function viaGateway(token: string, method: string, body: unknown): Promise<Response> {
  return fetch(`${gateway}/api/vendor-service/${method}`, {
    method: "POST",
    headers: { origin, "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
}

test("a new applicant's next session carries their store: step 2 saves and their document downloads", async ({
  page,
  context,
}) => {
  const t = MESSAGES.en;
  const portal = portalOf("grocer");
  const person = await seedApplicant();
  const first = await signInByApi(origin, person);

  // Step 1 through the portal's own route, as the page sends it.
  const applied = await fetch(`${origin}/api/vendor-service/apply`, {
    method: "POST",
    headers: {
      origin,
      cookie: first,
      "content-type": "application/json",
      "x-turnstile-token": "XXXX.DUMMY.TOKEN.XXXX",
      "cf-connecting-ip": "10.196.0.1",
    },
    body: JSON.stringify({
      kind: "product",
      legalName: "Lavoie Market Inc.",
      displayName: "Lavoie Market",
      categories: ["groceries"],
      location: {
        address: {
          line1: "1 Main St",
          city: "Winnipeg",
          province: "MB",
          postalCode: "R3C 1A1",
          country: "CA",
        },
        timezone: "America/Winnipeg",
      },
      idempotencyKey: `e2e-${uuidv7()}`,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  expect(applied.status).toBe(200);
  const { vendorId } = (await applied.json()) as { vendorId: string };

  // The membership reaches auth-security by the queue alone: owner of that one store.
  await expect
    .poll(
      () =>
        sql(`select i.vendor_id || '|' || i.role || '|' || c.status
               from authsec.vendor_staff_index i
               join authsec.vendor_status_cache c on c.vendor_id = i.vendor_id
              where i.auth_user_id = '${person.userId}'`),
      { timeout: 30_000 },
    )
    .toBe(`${vendorId}|owner|applied`);

  // Before the token refreshes: still an applicant, on the applicant route.
  const file = Buffer.from("%PDF-1.4\n% Hey Dovo e2e business registration\n%%EOF\n");
  const uploaded = await viaGateway(accessToken(first), "uploadApplicationDocument", {
    kind: "business_reg",
    contentType: "application/pdf",
    contentBase64: file.toString("base64"),
    idempotencyKey: `e2e-${uuidv7()}`,
  });
  expect(uploaded.status).toBe(200);
  const { documentId } = (await uploaded.json()) as { documentId: string };

  // The next session: the token now carries the store, and the store comes from it.
  await signedIn(context, person);
  await page.goto("/en/setup/where");
  await expect(page.getByRole("heading", { level: 1, name: t[portal.waysTitle] })).toBeVisible({
    timeout: 30_000,
  });
  await page.getByRole("button", { name: t.next }).click();
  await expect(page.getByRole("heading", { level: 1, name: t[portal.hoursTitle] })).toBeVisible();
  await page.getByRole("button", { name: t.next }).click();
  await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText(t.where_toast, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("vp-draft-where"))).toBeNull();
  expect(
    sql(`select count(*) from vendors.vendor_hours h
           join vendors.vendor_locations l on l.id = h.location_id
          where l.vendor_id = '${vendorId}'`),
  ).not.toBe("0");

  // Their own document, read back as the store's owner.
  const second = await signInByApi(origin, person);
  const read = await viaGateway(accessToken(second), "getDocumentFile", { documentId });
  expect(read.status).toBe(200);
  const got = (await read.json()) as { contentBase64: string; sha256: string };
  expect(Buffer.from(got.contentBase64, "base64").equals(file)).toBe(true);
  expect(got.sha256).toBe(createHash("sha256").update(file).digest("hex"));
});
