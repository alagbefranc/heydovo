import { type Page, expect, test } from "@playwright/test";

import { bankPath, toStripe } from "../e2e/bank";
import { expectAccessible, expectNoCspViolations, stepOf, watchCsp } from "../e2e/helpers";
import { MESSAGES } from "../src/lib/i18n";
import { SETUP_LINK } from "../src/lib/payouts";
import { seedStripeAccount, seedTeamMember, seedVendorPerson } from "./db";
import { REAL_PORT, asOwnClient, signInByApi, signedIn } from "./stack";

/**
 * Where a store's bank set-up stands (D-256) on the real stack: this Worker, the gateway,
 * auth-security-service and the wallet with its own table. Stripe's key is made up here, so the
 * wallet can truly say two things: a store with no account at Stripe has not started, and of one
 * that has an account nobody can tell. Every other state is in e2e/payouts.spec.ts.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
test.setTimeout(180_000);

const LONG = { timeout: 60_000 };
const origin = `http://localhost:${String(REAL_PORT)}`;
const en = MESSAGES.en;
const title = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

/** What each of the page's own reads was answered, in order. */
function readsOf(page: Page): unknown[] {
  const reads: unknown[] = [];
  page.on("response", (response) => {
    if (!response.url().endsWith(SETUP_LINK)) return;
    void response.json().then(
      (body: unknown) => reads.push(body),
      () => reads.push("unread"),
    );
  });
  return reads;
}

test("a store with no account at Stripe has not started, on every page that asks", async ({
  page,
  context,
}) => {
  await signedIn(context, await seedVendorPerson({ status: "under_review" }));
  const reads = readsOf(page);
  const notStarted = { state: "not_started" };
  await page.goto(bankPath("en"));
  await expect(title(page, en.payoutsSetUp)).toBeVisible(LONG);
  await expect(toStripe(page, "en")).toBeEnabled();
  expect(reads).toEqual([notStarted]);
  await page.goto("/en/setup/payouts");
  await expect(title(page, en.payoutsTitle)).toBeVisible(LONG);
  await expect(toStripe(page, "en")).toBeEnabled();
  expect(reads).toEqual([notStarted, notStarted]);
  await page.goto("/en");
  await expect(
    stepOf(page, en.step_payouts).getByRole("link", { name: en.cta_payouts }),
  ).toBeVisible(LONG);
  await expect.poll(() => reads, LONG).toEqual([notStarted, notStarted, notStarted]);
});

test("a store with one, while Stripe cannot say: not known, and never taken for set up", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const person = await seedVendorPerson({ status: "under_review" });
  seedStripeAccount(person.vendorId);
  await signedIn(context, person);
  const reads = readsOf(page);
  const unknown = { state: "unknown" };
  await page.goto("/en");
  const row = stepOf(page, en.step_payouts);
  await expect(row.getByRole("link", { name: en.cta_payouts })).toBeVisible(LONG);
  await expect.poll(() => reads, LONG).toEqual([unknown]);
  await expect(row).not.toHaveClass(/is-done/);

  // Step 4 gives way to the bank page, which asks for itself.
  await row.getByRole("link", { name: en.cta_payouts }).click();
  await expect(page).toHaveURL((u) => u.pathname === bankPath("en"), LONG);
  await expect(title(page, en.payoutsUnknownTitle)).toBeVisible(LONG);
  await expect(toStripe(page, "en")).toBeEnabled();
  await expect(page.getByText(en.payoutsReadyTitle)).toHaveCount(0);
  expect(reads.slice(-1)).toEqual([unknown]);
  const before = reads.length;
  await page.getByRole("button", { name: en.payoutsCheck }).click();
  await expect.poll(() => reads.length, LONG).toBe(before + 1);
  await expect(title(page, en.payoutsUnknownTitle)).toBeVisible();
  await expectAccessible(page);
  await expectNoCspViolations(page, csp);
});

test("it is the owner's alone: a manager's page never asks, and the call itself is refused", async ({
  page,
  context,
}) => {
  const owner = await seedVendorPerson({ status: "under_review" });
  const manager = await seedTeamMember(owner.vendorId, "manager", [owner.locationId ?? ""]);
  const ask = async (cookie: string) => {
    const res = await fetch(`${origin}${SETUP_LINK}`, {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json" },
      body: "{}",
      signal: AbortSignal.timeout(40_000),
    });
    return { status: res.status, body: (await res.json()) as { error?: { code: string } } };
  };
  expect(await ask(await signInByApi(origin, owner))).toEqual({
    status: 200,
    body: { state: "not_started" },
  });
  const refused = await ask(await signInByApi(origin, manager));
  expect([refused.status, refused.body.error?.code]).toEqual([403, "OWNER_ONLY"]);

  await signedIn(context, manager);
  const reads = readsOf(page);
  await page.goto("/en");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible(LONG);
  await page.waitForLoadState("networkidle");
  await page.goto(bankPath("en"));
  await expect(title(page, en.payoutsOwnerTitle)).toBeVisible(LONG);
  expect(reads).toEqual([]);
});
