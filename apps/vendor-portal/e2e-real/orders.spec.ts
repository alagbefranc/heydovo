import { type APIRequestContext, type Page, expect, test } from "@playwright/test";

import { expectAccessible, expectNoBlue, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { fill } from "../src/lib/i18n";
import { ORDERS_TEXT } from "../src/lib/orders-i18n";
import {
  orderRow,
  seedLocation,
  seedOrder,
  seedTeamMember,
  seedVendorPerson,
  setPickupCode,
} from "./db";
import { REAL_PORT, asOwnClient, signInByApi, signedIn } from "./stack";

/**
 * The Orders page on the real stack (D-198): orders seeded in Postgres as order-booking writes
 * them, read and moved by the real api-gateway and order-booking-service Workers. The owner takes
 * a pickup order from New to handed over, a delivery order to ready (with its confirm) and
 * declines one with a reason, each state checked in Postgres; another store sees none of it, and
 * staff see and act only at their own locations (AUTH.md §7: owner, manager and staff all accept,
 * decline, mark ready and hand over, so the page has no owner-only order action). Axe, CSP, no blue
 * and the screen's width at 390 and 1440 px.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");

const ORIGIN = `http://localhost:${String(REAL_PORT)}`;
const t = ORDERS_TEXT.en;

/**
 * api-gateway binds order-booking's `VendorPortalApi` (packages/contracts WEB_ENTRYPOINT), which
 * order-booking-service does not export yet (its methods sit on `WebApi`; docs/PENDING.md). Until
 * it does, every orders route answers UNAVAILABLE and these runs are skipped with that reason.
 */
let unrouted: string | undefined;
test.beforeAll(async () => {
  if (process.env["E2E_REAL_SKIP"] !== undefined) return;
  const person = await seedVendorPerson({ storeName: "Probe Store" });
  const cookie = await signInByApi(ORIGIN, person);
  const res = await fetch(`${ORIGIN}/api/order-booking-service/listVendorOrders`, {
    method: "POST",
    headers: { origin: ORIGIN, cookie, "content-type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(30_000),
  });
  // Only the missing export skips (the gateway's UNAVAILABLE); any other refusal fails the runs.
  if (res.status === 200) return;
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: unknown } };
  if (body.error?.code === "UNAVAILABLE") {
    unrouted = `listVendorOrders answered ${String(res.status)} UNAVAILABLE through the gateway: order-booking-service exports no VendorPortalApi yet (docs/PENDING.md, Orders page)`;
  }
});

test.beforeEach(async ({ context }, info) => {
  test.skip(unrouted !== undefined, unrouted ?? "");
  await asOwnClient(context, info.testId);
});

/** Nothing runs off the side of the screen, and an open dialog or drawer sits inside it. */
async function expectFits(page: Page): Promise<void> {
  const [overflowX, outside] = await page.evaluate(() => {
    const open = [...document.querySelectorAll("dialog[open]")].map((d) =>
      d.getBoundingClientRect(),
    );
    return [
      document.documentElement.scrollWidth - window.innerWidth,
      open.some((r) => r.left < -1 || r.right > window.innerWidth + 1 || r.top < -1),
    ];
  });
  expect(overflowX).toBeLessThanOrEqual(0);
  expect(outside).toBe(false);
}

async function checks(page: Page, csp: string[]): Promise<void> {
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectNoCspViolations(page, csp);
  await expectFits(page);
}

const row = (page: Page, ref: string) => page.getByRole("button", { name: ref });

async function tabTo(page: Page, tab: "new" | "progress" | "ready" | "done"): Promise<void> {
  // On a phone an open order is the whole screen: Back to the list first, as a person would.
  const back = page.getByRole("button", { name: t.back, exact: true });
  if (await back.isVisible()) await back.click();
  await page.getByRole("tab", { name: t[`tab_${tab}`] }).click();
}

/**
 * Another store's order: order-booking refuses with NOT_FOUND (404 at the gateway). Locally a refusal
 * a Worker throws does not come back across Wrangler's dev registry, so the gateway answers 503
 * UNAVAILABLE for the same refusal (REFUSALS_HANG, e2e-real/setup.spec.ts). Either is a refusal; the
 * row in Postgres, checked after each call, is what proves nothing moved.
 */
const REFUSED = [404, 503];

/** A vendor action straight at the gateway with this context's session, as the page sends it. */
async function call(
  request: APIRequestContext,
  method: string,
  body: Record<string, unknown>,
): Promise<number> {
  const res = await request.post(`${ORIGIN}/api/order-booking-service/${method}`, {
    headers: { origin: ORIGIN },
    data: body,
    timeout: 60_000,
  });
  return res.status();
}

test("the owner takes a pickup order from New to handed over, by the page", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const owner = await seedVendorPerson({ storeName: "Corner Market" });
  const order = seedOrder(owner.vendorId, owner.locationId ?? "", "pickup");
  await signedIn(context, owner);
  await page.goto("/en/orders");
  await expect(page.getByRole("heading", { level: 1, name: t.title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(row(page, order.ref)).toBeVisible();
  // The row carries the item count (a column on a wide screen, the line under the status on a phone).
  await expect(page.getByRole("row").filter({ hasText: order.ref })).toContainText("3 items");
  // The Orders menu item is a link now (the sidebar, or the phone's tab bar).
  await expect(
    page
      .getByRole("link", { name: /^Orders/ })
      .filter({ visible: true })
      .first(),
  ).toBeVisible();
  await checks(page, csp);

  // New → accept: no confirm (it costs nothing, CONVERSATION.md §5), a toast, In progress.
  await row(page, order.ref).click();
  await expect(
    page.getByRole("region", { name: fill(t.orderTitle, { ref: order.ref }) }),
  ).toBeVisible();
  await checks(page, csp);
  await page.getByRole("button", { name: t.accept, exact: true }).click();
  await expect(page.getByText(fill(t.done_accept, { ref: order.ref }))).toBeVisible();
  expect(orderRow(order.orderId).status).toBe("PREPARING");

  // Ready on a pickup order: no confirm; the order gets its pickup code.
  await page.getByRole("button", { name: t.ready, exact: true }).click();
  await expect(page.getByText(fill(t.done_ready, { ref: order.ref }))).toBeVisible();
  expect(orderRow(order.orderId)).toEqual({ status: "READY_FOR_PICKUP", hasCode: true });

  // Hand over with the customer's code: a malformed one is caught on the page, then the real one.
  setPickupCode(order.orderId, "K7P2QX");
  await page.getByRole("button", { name: t.handOver, exact: true }).click();
  const code = page.getByLabel(t.pickupCode);
  await code.fill("K7P2Q");
  await page.getByRole("button", { name: t.handOverConfirm, exact: true }).click();
  // The field's message (Astryx's dialog also repeats it in its announced live region).
  await expect(page.getByText(t.pickupCodeInvalid).first()).toBeVisible();
  await checks(page, csp);
  await code.fill("k7p-2qx");
  await page.getByRole("button", { name: t.handOverConfirm, exact: true }).click();
  await expect(page.getByText(fill(t.done_handOver, { ref: order.ref }))).toBeVisible();
  expect(["COLLECTED", "COMPLETED"]).toContain(orderRow(order.orderId).status);

  await tabTo(page, "done");
  await expect(row(page, order.ref)).toBeVisible();
});

test("a delivery order asks before it books a courier; a decline takes a reason", async ({
  page,
  context,
}) => {
  const csp = await watchCsp(page);
  const owner = await seedVendorPerson({ storeName: "Mama's Kitchen" });
  const delivery = seedOrder(owner.vendorId, owner.locationId ?? "", "delivery");
  const declined = seedOrder(owner.vendorId, owner.locationId ?? "", "pickup");
  await signedIn(context, owner);
  await page.goto("/en/orders");
  await expect(row(page, delivery.ref)).toBeVisible({ timeout: 30_000 });

  await row(page, delivery.ref).click();
  await page.getByRole("button", { name: t.accept, exact: true }).click();
  await expect(page.getByText(fill(t.done_accept, { ref: delivery.ref }))).toBeVisible();
  await page.getByRole("button", { name: t.ready, exact: true }).click();
  const confirm = page.getByRole("alertdialog");
  await expect(confirm).toContainText(t.readyDeliveryBody);
  await checks(page, csp);
  await confirm.getByRole("button", { name: t.notYet, exact: true }).click();
  expect(orderRow(delivery.orderId).status).toBe("PREPARING");
  await page.getByRole("button", { name: t.ready, exact: true }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: t.readyDeliveryConfirm, exact: true })
    .click();
  await expect(page.getByText(fill(t.done_ready, { ref: delivery.ref }))).toBeVisible();
  expect(orderRow(delivery.orderId).status).toBe("READY");

  // Decline: the reason is asked for before anything is sent.
  await tabTo(page, "new");
  await row(page, declined.ref).click();
  // Decline is the panel's second action, in its "More actions" menu (Mangomint).
  await page.getByRole("button", { name: t.moreActions }).click();
  await page.getByRole("menuitem", { name: t.decline }).click();
  await page.getByRole("button", { name: t.declineConfirm, exact: true }).click();
  await expect(page.getByRole("radiogroup")).toBeVisible();
  expect(orderRow(declined.orderId).status).toBe("CONFIRMED");
  await checks(page, csp);
  await page.getByLabel(t.reason_too_busy).check();
  await page.getByRole("button", { name: t.declineConfirm, exact: true }).click();
  await expect(page.getByText(fill(t.done_decline, { ref: declined.ref }))).toBeVisible();
  expect(orderRow(declined.orderId).status).toBe("DECLINED");
});

test("another store sees none of these orders and cannot move them", async ({ page, context }) => {
  const owner = await seedVendorPerson({ storeName: "First Store" });
  const order = seedOrder(owner.vendorId, owner.locationId ?? "", "pickup");
  const other = await seedVendorPerson({ storeName: "Second Store" });
  await signedIn(context, other);
  await page.goto("/en/orders");
  await expect(page.getByRole("heading", { name: t.empty_new_title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(row(page, order.ref)).toHaveCount(0);
  // Straight at the gateway with the second store's session: refused, nothing changed.
  expect(REFUSED).toContain(
    await call(context.request, "accept", { ref: order.ref, idempotencyKey: crypto.randomUUID() }),
  );
  expect(orderRow(order.orderId).status).toBe("CONFIRMED");
});

test("staff see and act only at their own locations", async ({ page, context, browser }) => {
  const owner = await seedVendorPerson({ storeName: "Two Doors Market" });
  const here = owner.locationId ?? "";
  const elsewhere = seedLocation(owner.vendorId);
  const order = seedOrder(owner.vendorId, here, "pickup");

  // Staff at the other location: an empty inbox, and the action refused.
  const away = await seedTeamMember(owner.vendorId, "staff", [elsewhere]);
  await signedIn(context, away);
  await page.goto("/en/orders");
  await expect(page.getByRole("heading", { name: t.empty_new_title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(row(page, order.ref)).toHaveCount(0);
  expect(REFUSED).toContain(
    await call(context.request, "accept", { ref: order.ref, idempotencyKey: crypto.randomUUID() }),
  );
  expect(orderRow(order.orderId).status).toBe("CONFIRMED");

  // Staff at the order's location: accept is theirs too (AUTH.md §7), through the page.
  const desk = await browser.newContext({
    viewport: page.viewportSize(),
    baseURL: ORIGIN,
    locale: "en-CA",
  });
  await asOwnClient(desk, `${test.info().testId}-desk`);
  const staff = await seedTeamMember(owner.vendorId, "staff", [here]);
  await signedIn(desk, staff);
  const deskPage = await desk.newPage();
  await deskPage.goto("/en/orders");
  await row(deskPage, order.ref).click({ timeout: 30_000 });
  await deskPage.getByRole("button", { name: t.accept, exact: true }).click();
  await expect(deskPage.getByText(fill(t.done_accept, { ref: order.ref }))).toBeVisible();
  expect(orderRow(order.orderId).status).toBe("PREPARING");
  await desk.close();
});

test("the inbox in French, read back after an action taken elsewhere", async ({
  page,
  context,
}) => {
  const fr = ORDERS_TEXT.fr;
  const owner = await seedVendorPerson({ storeName: "Épicerie du coin" });
  const order = seedOrder(owner.vendorId, owner.locationId ?? "", "pickup");
  await signedIn(context, owner);
  await page.goto("/fr/orders");
  await expect(page.getByRole("heading", { level: 1, name: fr.title })).toBeVisible({
    timeout: 30_000,
  });
  await expect(row(page, order.ref)).toBeVisible();
  // The same order accepted at the gateway (as a text would end in the same method): the page
  // shows it under En cours at the next poll, without a reload.
  expect(
    await call(context.request, "accept", { ref: order.ref, idempotencyKey: crypto.randomUUID() }),
  ).toBe(200);
  await page.getByRole("tab", { name: fr.tab_progress }).click();
  await expect(row(page, order.ref)).toBeVisible({
    timeout: 20_000,
  });
  await expectAccessible(page);
});
