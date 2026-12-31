import { type BrowserContext, type Page, type Route, expect, test } from "@playwright/test";

import { type Lang, MESSAGES } from "../src/lib/i18n";
import { bankPath, fakeBank, refuse, toStripe } from "./bank";
import { fakeStore } from "./fake-store";
import {
  expectAccessible,
  expectErrorUnder,
  expectNoBlue,
  expectNoCspViolations,
  watchCsp,
} from "./helpers";

/**
 * "Confirm it's you" (D-249) in a real browser without a backend, on the page that needs it (the bank
 * page, D-255: a press on "Continue to Stripe" whose last code is too old): the dialog, what each
 * answer to a code leads to, and the browser's own lock between two tabs. The two routes are answered
 * here, so an answer can be late, lost or refused on purpose; what Supabase and the gateway make of
 * a fresh code is in e2e-real/step-up.spec.ts, and the rest of the bank page in payouts.spec.ts. With
 * E2E_SHOTS_DIR it photographs the dialog.
 */

const dir = process.env["E2E_SHOTS_DIR"];
const lost = (route: Route): Promise<void> => route.abort();

/** The Worker's two routes: the newest code's time moves when a code is accepted. */
async function session(context: BrowserContext, baseURL: string | undefined) {
  const bank = await fakeBank(context, new URL(baseURL ?? "http://localhost:8796").origin);
  bank.isOldCode = true;
  const state = {
    bank,
    /** A code was accepted: the bank page's own call is answered from now on. */
    accept: (): void => {
      state.acceptedAt += 60;
      bank.isOldCode = false;
    },
    asked: [] as string[],
    codes: [] as unknown[],
    acceptedAt: 1_000,
    /** What the code's own answer is; accepted and answered, unless a test says otherwise. */
    onCode: undefined as ((route: Route) => Promise<void>) | undefined,
    onRefresh: undefined as ((route: Route) => Promise<void>) | undefined,
  };
  await context.route("**/auth/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    state.asked.push(path);
    if (path === "/auth/refresh") {
      if (state.onRefresh !== undefined) return state.onRefresh(route);
      return route.fulfill({ json: { ok: true, twoFactorAt: state.acceptedAt } });
    }
    if (path === "/auth/step-up") {
      state.codes.push((route.request().postDataJSON() as { code: unknown }).code);
      if (state.onCode !== undefined) return state.onCode(route);
      state.accept();
      return route.fulfill({ json: { ok: true } });
    }
    // Signing out: the session cookie goes, so the next page is sign-in.
    await context.clearCookies();
    return route.fulfill({ json: { ok: true } });
  });
  return state;
}

const boxes = (page: Page, lang: Lang) => page.getByLabel(MESSAGES[lang].codeLabel);
const dialogOf = (page: Page, lang: Lang) =>
  page.getByRole("dialog", { name: MESSAGES[lang].stepUpTitle });
type Worker = Awaited<ReturnType<typeof session>>;
/** "done": the page sent its own call once more, under the same key, and left for Stripe. */
async function expectDone(page: Page, { bank }: Worker, asks = 2): Promise<void> {
  await expect(page).toHaveURL(/^https:\/\/connect\.stripe\.com\//, { timeout: 15_000 });
  expect(bank.keys).toHaveLength(asks);
  expect(bank.keys.at(-1)).toBe(bank.keys.at(-2));
}
/** Neither done nor cancelled: the question is still open, and the page asked nothing more. */
async function expectStillAsking(page: Page, { bank }: Worker, asks = 1): Promise<void> {
  await expect(page.getByRole("dialog")).toBeVisible();
  expect(bank.keys).toHaveLength(asks);
}
/** Under the boxes: Astryx says it a second time in the dialog's live region. */
const problem = (page: Page, text: string) =>
  page.getByRole("dialog").locator("form").getByText(text);

async function open(page: Page, lang: Lang = "en"): Promise<void> {
  await page.goto(bankPath(lang));
  await toStripe(page, lang).click();
  await expect(boxes(page, lang)).toBeFocused();
}

async function shot(page: Page, name: string): Promise<void> {
  if (dir === undefined) return;
  await page.screenshot({
    path: `${dir}/${name}-${test.info().project.name}.png`,
    animations: "disabled",
  });
}

test.beforeEach(async ({ context }) => {
  await fakeStore(context, { isOwner: true });
});

for (const lang of ["en", "fr"] as const) {
  test(`${lang}: asks for the code over the page, and answers "done" once it is accepted`, async ({
    page,
    context,
    baseURL,
  }) => {
    const csp = await watchCsp(page);
    const worker = await session(context, baseURL);
    await open(page, lang);
    const t = MESSAGES[lang];
    await expect(boxes(page, lang)).toHaveAttribute("autocomplete", "one-time-code");
    await expect(boxes(page, lang)).toHaveAccessibleDescription(t.stepUpBody);
    await shot(page, `step-up-${lang}`);
    await expectAccessible(page);
    await expectNoBlue(page);
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
    ).toBeLessThanOrEqual(0);

    // A wrong one first: its words under the boxes, which are empty again and have the cursor.
    worker.onCode = refuse(400, "CODE_INVALID");
    await boxes(page, lang).pressSequentially("111111");
    await expectErrorUnder(boxes(page, lang), problem(page, t.errCode));
    await expect(boxes(page, lang)).toBeFocused();
    await expect(boxes(page, lang)).toHaveValue("");
    await expectStillAsking(page, worker);
    await shot(page, `step-up-wrong-${lang}`);
    await expectAccessible(page);

    worker.onCode = undefined;
    let answer: () => void = () => undefined;
    const late = new Promise<void>((resolve) => (answer = resolve));
    worker.bank.onAsk = async (route) => {
      await late;
      await route.fulfill({ json: { url: worker.bank.url } });
    };
    await boxes(page, lang).pressSequentially("222222");
    await expect.poll(() => worker.bank.keys).toHaveLength(2);
    await expect(dialogOf(page, lang)).toHaveCount(0);
    // Back where the person was, the button busy while the page sends its call again.
    await expect(page.locator(".vp-bank__say button[aria-busy=true]")).toBeFocused();
    await expectNoCspViolations(page, csp);
    answer();
    await expectDone(page, worker);
    expect(worker.codes).toEqual(["111111", "222222"]);
  });
}

test('leaving it by any way answers "cancelled", sends nothing, and it can be opened again', async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  await open(page);
  const ways = [
    () => page.getByRole("button", { name: MESSAGES.en.stepUpCancel, exact: true }).click(),
    () => page.keyboard.press("Escape"),
    () => dialogOf(page, "en").getByRole("button", { name: /close/i }).click(),
  ];
  for (const [i, leave] of ways.entries()) {
    if (i > 0) await toStripe(page, "en").click();
    // Keys pressed before the dialog is there would go to the page behind it.
    await expect(boxes(page, "en")).toBeFocused();
    await boxes(page, "en").pressSequentially("123");
    await leave();
    await expect(dialogOf(page, "en")).toHaveCount(0);
    await expect(toStripe(page, "en")).toBeFocused();
    await expect(toStripe(page, "en")).toBeEnabled();
    // Nothing to say about it, and nothing sent again.
    await expect(page.locator(".vp-notice")).toHaveCount(0);
    expect(worker.bank.keys).toHaveLength(i + 1);
  }
  // Each press is its own request.
  expect(new Set(worker.bank.keys).size).toBe(3);
  expect(worker.asked).toEqual([]);
});

test("too few digits are asked for again, every time, and nothing is sent", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  await open(page);
  const verify = page.getByRole("button", { name: MESSAGES.en.verifyButton });
  await boxes(page, "en").pressSequentially("123");
  for (let i = 0; i < 2; i += 1) {
    await verify.click();
    await expectErrorUnder(boxes(page, "en"), problem(page, MESSAGES.en.errCodeFormat));
  }
  expect(worker.asked).toEqual([]);
});

test("a double tap sends one code once, and it cannot be left while it is checked", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  worker.onCode = async (route) => {
    await late;
    worker.accept();
    await route.fulfill({ json: { ok: true } });
  };
  await open(page);
  // Six digits send it; the button and Enter right after are the same tap to a person.
  await boxes(page, "en").fill("123456");
  const verify = dialogOf(page, "en").getByRole("button", { name: MESSAGES.en.verifyButton });
  await verify.dispatchEvent("click");
  await verify.dispatchEvent("click");
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await expect.poll(() => worker.codes).toEqual(["123456"]);
  await expect(dialogOf(page, "en")).toBeVisible();
  await expectStillAsking(page, worker);
  await expectNoBlue(page);
  await shot(page, "step-up-checking");
  answer();
  await expectDone(page, worker);
  expect(worker.asked).toEqual(["/auth/refresh", "/auth/step-up"]);
});

test("an answer that is lost is settled by asking the session, never by sending the code again", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  await open(page);
  const t = MESSAGES.en;
  // It never reached Supabase: said so, and the next code goes on.
  worker.onCode = lost;
  await boxes(page, "en").pressSequentially("111111");
  await expectErrorUnder(boxes(page, "en"), problem(page, t.stepUpFailed));
  expect(worker.asked).toEqual(["/auth/refresh", "/auth/step-up", "/auth/refresh"]);
  // It was accepted, and only the answer was lost: done.
  worker.onCode = (route) => {
    worker.accept();
    return route.abort();
  };
  await boxes(page, "en").pressSequentially("222222");
  await expectDone(page, worker);
  expect(worker.codes).toEqual(["111111", "222222"]);
});

test("too many tries and an outage are said in words, and the person stays signed in", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  await open(page);
  const t = MESSAGES.en;
  worker.onCode = refuse(429, "RATE_LIMITED");
  await boxes(page, "en").pressSequentially("111111");
  await expectErrorUnder(boxes(page, "en"), problem(page, t.errRateLimited));
  // The tokens cannot be renewed: the code is not even sent.
  worker.onRefresh = refuse(503, "UNAVAILABLE");
  await boxes(page, "en").pressSequentially("222222");
  await expectErrorUnder(boxes(page, "en"), problem(page, t.stepUpFailed));
  expect(worker.codes).toEqual(["111111"]);
  await expect(page).toHaveURL(/\/en\/settings\/payouts$/);
  expect((await context.cookies()).map((c) => c.name)).toEqual(["__Host-vp-rt"]);
});

/** After ten wrong codes in an hour (D-257), in the words a person reads, on a clock that stands. */
const PAUSED = {
  en: [
    "Too many wrong codes. You're still signed in, and after 2:12\u00a0p.m. you can try again.",
    "Too many wrong codes. You're still signed in, and after 1:14\u00a0p.m. you can try again.",
  ],
  fr: [
    "Trop de codes erronés. Vous êtes toujours connecté, et après 14\u00a0h\u00a012 vous pourrez réessayer.",
    "Trop de codes erronés. Vous êtes toujours connecté, et après 13\u00a0h\u00a014 vous pourrez réessayer.",
  ],
} as const;

test.describe("ten wrong codes in an hour", () => {
  test.use({ timezoneId: "America/Toronto" });
  for (const lang of ["en", "fr"] as const) {
    test(`${lang}: says so, that they are still signed in, and when to try again`, async ({
      page,
      context,
      baseURL,
    }) => {
      const csp = await watchCsp(page);
      await page.clock.setFixedTime(new Date("2026-12-25T18:12:00Z"));
      const worker = await session(context, baseURL);
      await open(page, lang);
      worker.onCode = refuse(429, "TOO_MANY_CODES", { "retry-after": "3600" });
      await boxes(page, lang).pressSequentially("111111");
      await expectErrorUnder(boxes(page, lang), problem(page, PAUSED[lang][0]));
      await expect(boxes(page, lang)).toHaveValue("");
      await expect(boxes(page, lang)).toBeFocused();
      await expectStillAsking(page, worker);
      await shot(page, `step-up-paused-${lang}`);
      await expectAccessible(page);
      await expectNoBlue(page);
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
      ).toBeLessThanOrEqual(0);

      // Another code inside the hour: the time left, said again. Nothing asked the session about it.
      worker.onCode = refuse(429, "TOO_MANY_CODES", { "retry-after": "61" });
      await boxes(page, lang).pressSequentially("222222");
      await expectErrorUnder(boxes(page, lang), problem(page, PAUSED[lang][1]));
      const once = ["/auth/refresh", "/auth/step-up"];
      expect(worker.asked).toEqual([...once, ...once]);
      await expect(page).toHaveURL(new RegExp(`${bankPath(lang)}$`));
      expect((await context.cookies()).map((c) => c.name)).toEqual(["__Host-vp-rt"]);

      // Over: a code goes on as ever.
      worker.onCode = undefined;
      await boxes(page, lang).pressSequentially("333333");
      await expectDone(page, worker);
      await expectNoCspViolations(page, csp);
    });
  }
});

test("a session that is over goes to sign-in, saying so", async ({ page, context, baseURL }) => {
  const worker = await session(context, baseURL);
  worker.onRefresh = refuse(401, "SESSION_INVALID");
  await open(page);
  await boxes(page, "en").pressSequentially("111111");
  await expect(page).toHaveURL(/\/en\/sign-in\?r=ended$/);
  await expect(page.getByText(MESSAGES.en.noticeEnded)).toBeVisible();
  expect(worker.asked).toEqual(["/auth/refresh", "/auth/sign-out"]);
});

const LIST = "/api/order-booking-service/listVendorOrders";
/** Another tab of the same store on Orders, and when each of its order reads left. */
async function ordersTab(context: BrowserContext): Promise<{ tab: Page; left: string[] }> {
  const tab = await context.newPage();
  const left: string[] = [];
  tab.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (pathname === LIST || pathname === "/auth/sign-out") left.push(pathname);
  });
  await tab.goto("/en/orders");
  await expect.poll(() => left.length).toBeGreaterThanOrEqual(2);
  return { tab, left };
}
/** The page is shown again: Orders reads at once (as its 12-second timer does). */
const shownAgain = (tab: Page) =>
  tab.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));

test("the orders list in another tab waits while a code is checked, and goes on after it", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  const { tab, left } = await ordersTab(context);
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  worker.onCode = async (route) => {
    await late;
    worker.accept();
    await route.fulfill({ json: { ok: true } });
  };
  await open(page);
  await boxes(page, "en").pressSequentially("123456");
  await expect.poll(() => worker.codes).toHaveLength(1);
  const before = left.length;
  await shownAgain(tab);
  await tab.waitForTimeout(1_500);
  expect(left).toHaveLength(before);
  answer();
  await expectDone(page, worker);
  await expect.poll(() => left.length).toBeGreaterThanOrEqual(before + 2);
});

test("a code waits for the calls on their way in another tab, and says so if they do not end", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  const { tab, left } = await ordersTab(context);
  let answer: () => void = () => undefined;
  let late = new Promise<void>((resolve) => (answer = resolve));
  await context.route(`**${LIST}`, async (route) => {
    await late;
    await route.fulfill({ json: { items: [] } });
  });
  const before = left.length;
  await shownAgain(tab);
  await expect.poll(() => left.length).toBeGreaterThanOrEqual(before + 2);
  await open(page);
  await boxes(page, "en").pressSequentially("111111");
  await page.waitForTimeout(1_500);
  expect(worker.asked).toEqual([]);
  answer();
  await expectDone(page, worker);

  // One that never ends: a quarter of a minute, then its words, and nothing was sent.
  late = new Promise<void>((resolve) => (answer = resolve));
  const then = left.length;
  await shownAgain(tab);
  await expect.poll(() => left.length).toBeGreaterThanOrEqual(then + 2);
  worker.bank.isOldCode = true;
  await open(page);
  await boxes(page, "en").pressSequentially("222222");
  const busy = problem(page, MESSAGES.en.stepUpBusy);
  await expect(busy).toBeVisible({ timeout: 25_000 });
  await expectErrorUnder(boxes(page, "en"), busy);
  expect(worker.codes).toEqual(["111111"]);
  answer();
});

test("signing out in another tab waits for the code's answer, and is the last word", async ({
  page,
  context,
  baseURL,
}) => {
  const worker = await session(context, baseURL);
  const { tab, left } = await ordersTab(context);
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  worker.onCode = async (route) => {
    await late;
    worker.accept();
    await route.fulfill({ json: { ok: true } });
  };
  await open(page);
  await boxes(page, "en").pressSequentially("123456");
  await expect.poll(() => worker.codes).toHaveLength(1);
  if (test.info().project.name.includes("mobile")) {
    await tab.getByRole("button", { name: MESSAGES.en.navMore }).click();
  }
  await tab.getByRole("button", { name: MESSAGES.en.signOut, exact: true }).click();
  await tab.waitForTimeout(1_000);
  expect(left).not.toContain("/auth/sign-out");
  answer();
  await expect(tab).toHaveURL(/\/en\/sign-in\?r=out$/);
  expect(worker.asked).toEqual(["/auth/refresh", "/auth/step-up", "/auth/sign-out"]);
});

for (const path of ["/auth/step-up", "/auth/refresh"]) {
  test(`${path}: a cross-site POST is refused, and a signed-out one asks for a sign-in`, async ({
    playwright,
    baseURL,
  }) => {
    const origin = new URL(baseURL ?? "http://localhost:8796").origin;
    const anyone = await playwright.request.newContext({ baseURL: origin });
    const ask = (from: string) =>
      anyone.post(path, { headers: { origin: from }, data: { code: "123456" } });
    const forged = await ask("https://evil.example");
    expect(forged.status()).toBe(403);
    const signedOut = await ask(origin);
    expect(signedOut.status()).toBe(401);
    for (const res of [forged, signedOut]) expect(res.headers()["set-cookie"]).toBeUndefined();
    expect((await anyone.get(path)).status()).toBe(405);
    await anyone.dispose();
  });
}
