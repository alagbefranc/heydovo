import { type Page, type Route, expect, test } from "@playwright/test";

import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "../src/lib/i18n";
import { SETUP_LINK, STRIPE_LINK } from "../src/lib/payouts";
import { STRIPE_PAGE, bankPath, fakeBank, refuse, toStripe } from "./bank";
import { fakeStore } from "./fake-store";
import { expectAccessible, expectNoBlue, expectNoCspViolations, stepOf, watchCsp } from "./helpers";

/**
 * The bank page (D-255) and Get started's step 4 in a real browser, with the wallet and Stripe made
 * up (e2e/bank.ts): one press is one request, the way to Stripe and back with the session kept,
 * where the set-up stands at Stripe (D-256: each state's words and ways on, asked once), and every
 * refusal in words. The Worker is the real one. "Confirm it's you" is in step-up.spec.ts; with
 * E2E_SHOTS_DIR it photographs each state.
 */

const LANGS = ["en", "fr"] as const;
/** 2 in the morning on January 15 in UTC, at a store in Toronto. */
const DUE = { en: "January\u00a014,\u00a02027", fr: "14\u00a0janvier\u00a02027" } as const;
const dir = process.env["E2E_SHOTS_DIR"];
const originOf = (baseURL: string | undefined): string =>
  new URL(baseURL ?? "http://localhost:8796").origin;
const again = (page: Page, lang: Lang) =>
  page.getByRole("button", { name: MESSAGES[lang].payoutsAgain });
const check = (page: Page, lang: Lang) =>
  page.getByRole("button", { name: MESSAGES[lang].payoutsCheck });
const title = (page: Page, name: string) => page.getByRole("heading", { name, exact: true });

/** The card's ways on, in order, and which of them is the one lime button of the page. */
async function expectWays(page: Page, ways: string[], lime: string | undefined): Promise<void> {
  const all = page.locator(".vp-bank__acts .astryx-button");
  await expect(all).toHaveText(ways);
  for (const way of await all.all()) {
    expect((await way.boundingBox())?.height).toBeGreaterThanOrEqual(48);
  }
  await expect(page.getByRole("main").locator("[data-variant=primary]")).toHaveText(
    lime === undefined ? [] : [lime],
  );
}

/** Its picture; `isAsking`: an answer is still on its way, so the network never falls quiet. */
async function picture(page: Page, name: string, isAsking = false): Promise<void> {
  if (dir === undefined) return;
  await page.waitForLoadState(isAsking ? "load" : "networkidle");
  await page.screenshot({
    path: `${dir}/${name}-${test.info().project.name}.png`,
    animations: "disabled",
    fullPage: true,
  });
}

/** The screen as a whole: accessible, no blue, no sideways scroll, and its picture. */
async function expectGood(page: Page, name: string, isAsking = false): Promise<void> {
  await picture(page, name, isAsking);
  await expectAccessible(page, isAsking);
  await expectNoBlue(page);
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth),
  ).toBeLessThanOrEqual(0);
}

for (const lang of LANGS) {
  const t = MESSAGES[lang];

  test(`${lang}: to Stripe and back, still signed in, in the same language`, async ({
    page,
    context,
    baseURL,
  }) => {
    const csp = await watchCsp(page);
    await fakeStore(context, { isOwner: true });
    const bank = await fakeBank(context, originOf(baseURL));
    await page.goto(bankPath(lang));
    await expect(title(page, t.bankTitle)).toBeVisible();
    await expect(title(page, t.payoutsSetUp)).toBeVisible();
    await expect(page.getByText(t.payoutsStripeOnly)).toBeVisible();
    await expectGood(page, `bank-${lang}`);
    await expectNoCspViolations(page, csp);
    // Nothing but where the set-up stands is asked before the press.
    expect(bank.keys).toEqual([]);
    expect(bank.checks).toBe(1);
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(bank.keys).toHaveLength(1);

    // Stripe's own button brings them back from another site, to an address with no language. Coming
    // back proves nothing: the page says what Stripe says, asked once more.
    bank.setup = { state: "in_review" };
    await page.getByRole("link", { name: "Done" }).click();
    await expect(page).toHaveURL((u) => u.pathname + u.search === `${bankPath(lang)}?done=1`);
    await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
    await expect(page.getByText(t.payoutsBackTitle)).toHaveCount(0);
    expect(bank.checks).toBe(2);
    // An open store has no setup to go back to.
    await expect(page.getByRole("link", { name: t.doneButton, exact: true })).toHaveCount(0);
    // Stripe can be opened again, and that is a request of its own.
    await again(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(2);

    bank.setup = { state: "action_needed", dueBy: "2027-01-15T02:00:00.000Z" };
    await page.getByRole("link", { name: "Expired" }).click();
    await expect(page).toHaveURL((u) => u.pathname + u.search === `${bankPath(lang)}?refresh=1`);
    await expect(title(page, t.payoutsExpiredTitle)).toBeVisible();
    await expect(page.getByText(t.payoutsExpiredBody)).toContainText(DUE[lang]);
    await expectGood(page, `bank-expired-${lang}`);
    // Never by itself.
    await page.waitForTimeout(1_000);
    expect(bank.keys).toHaveLength(2);
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(3);
  });

  test(`${lang}: Get started's step 4 goes the same way`, async ({ page, context, baseURL }) => {
    const csp = await watchCsp(page);
    await fakeStore(context, { isOwner: true, status: "under_review" });
    const bank = await fakeBank(context, originOf(baseURL));
    bank.onAsk = refuse(503, "UNAVAILABLE");
    await page.goto(`/${lang}/setup/payouts`);
    await expect(title(page, t.payoutsTitle)).toBeVisible();
    await expectGood(page, `step-4-${lang}`);
    await expectNoCspViolations(page, csp);
    await toStripe(page, lang).click();
    await expect(page.getByText(t.errPayoutsOpen)).toBeVisible();
    await expect(page.getByText("r-1", { exact: true })).toBeVisible();
    await expectGood(page, `step-4-failed-${lang}`);
    bank.onAsk = undefined;
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(2);
    bank.setup = { state: "ready" };
    await page.getByRole("link", { name: "Done" }).click();
    await expect(title(page, t.payoutsReadyTitle)).toBeVisible();
    // A store that is not open yet has its other steps to go on with.
    await page.getByRole("link", { name: t.doneButton, exact: true }).click();
    await expect(page).toHaveURL((u) => u.pathname === `/${lang}`);
  });

  test(`${lang}: each refusal is said in words, and the button works again`, async ({
    page,
    context,
    baseURL,
  }) => {
    await fakeStore(context, { isOwner: true });
    const bank = await fakeBank(context, originOf(baseURL));
    await page.goto(bankPath(lang));
    const refusals = [
      [refuse(429, "RATE_LIMITED"), t.errRateLimited, false],
      [refuse(403, "OWNER_ONLY"), t.errPayoutsOwner, false],
      [refuse(403, "FORBIDDEN"), t.errPayoutsRefused, true],
      [refuse(503, "UNAVAILABLE"), t.errPayoutsOpen, true],
    ] as const;
    let asked = 0;
    for (const [answer, words, hasRef] of refusals) {
      bank.onAsk = answer;
      await toStripe(page, lang).click();
      await expect(page.getByRole("alert").getByText(words)).toBeVisible();
      await expect(page.getByText("r-1", { exact: true })).toHaveCount(hasRef ? 1 : 0);
      await expect(toStripe(page, lang)).toBeEnabled();
      // "Not the owner" is asked twice, under the one key: the token is renewed in between.
      asked += words === t.errPayoutsOwner ? 2 : 1;
      expect(bank.keys).toHaveLength(asked);
    }
    expect(new Set(bank.keys).size).toBe(refusals.length);
    await expect(page.getByText(SUPPORT_EMAIL)).not.toHaveCount(0);
    await expectGood(page, `bank-failed-${lang}`);
    // No answer at all: the same words, with no reference to give.
    bank.onAsk = (route) => route.abort();
    await toStripe(page, lang).click();
    await expect.poll(() => bank.keys).toHaveLength(asked + 1);
    await expect(page.getByRole("alert").getByText(t.errPayoutsOpen)).toBeVisible();
    await expect(page.getByText("r-1", { exact: true })).toHaveCount(0);
    // The next press clears the words, and is its own request.
    bank.onAsk = undefined;
    await toStripe(page, lang).click();
    await expect(page).toHaveURL(STRIPE_PAGE);
    expect(new Set(bank.keys).size).toBe(refusals.length + 2);
  });

  for (const [name, store, words] of [
    ["owner", { isOwner: false }, t.payoutsOwnerTitle],
    ["closed", { isOwner: true, status: "closed" }, t.payoutsClosedTitle],
    ["rejected", { isOwner: true, status: "rejected" }, t.reviewTitle_rejected],
  ] as const) {
    test(`${lang}: who Stripe is not opened for (${name}) is told why, with no button`, async ({
      page,
      context,
      baseURL,
    }) => {
      await fakeStore(context, store);
      const bank = await fakeBank(context, originOf(baseURL));
      for (const [path, screen] of [
        [bankPath(lang), "bank"],
        [`/${lang}/setup/payouts`, "step-4"],
      ] as const) {
        await page.goto(path);
        await expect(page.getByText(words, { exact: true })).toBeVisible();
        await expect(toStripe(page, lang)).toHaveCount(0);
        await expectGood(page, `${screen}-${name}-${lang}`);
      }
      expect(bank.keys).toEqual([]);
      // Nor is Stripe asked anything about a store that is not theirs to pay.
      expect(bank.checks).toBe(0);
    });
  }

  for (const [state, setup, name, body, ways, lime] of [
    [
      ...(["not-started", { state: "not_started" }, t.payoutsSetUp, t.payoutsStripeOnly] as const),
      ...([[t.payoutsButton], t.payoutsButton] as const),
    ],
    [
      ...(["needs", { state: "action_needed" }, t.payoutsNeedsTitle, t.payoutsNeedsBody] as const),
      ...([[t.payoutsButton], t.payoutsButton] as const),
    ],
    [
      "needs-by",
      { state: "action_needed", dueBy: "2027-01-15T02:00:00.000Z" },
      ...([t.payoutsNeedsTitle, fill(t.payoutsNeedsBy, { date: DUE[lang] })] as const),
      ...([[t.payoutsButton], t.payoutsButton] as const),
    ],
    [
      ...(["review", { state: "in_review" }, t.payoutsReviewTitle, t.payoutsReviewBody] as const),
      ...([[t.doneButton, t.payoutsCheck, t.payoutsAgain], t.doneButton] as const),
    ],
    [
      ...(["ready", { state: "ready" }, t.payoutsReadyTitle, t.payoutsReadyBody] as const),
      ...([[t.doneButton, t.payoutsAgain], t.doneButton] as const),
    ],
    [
      ...(["blocked", { state: "blocked" }, t.payoutsBlockedTitle, SUPPORT_EMAIL] as const),
      ...([[t.payoutsSupport], t.payoutsSupport] as const),
    ],
    [
      ...(["unknown", { state: "unknown" }, t.payoutsUnknownTitle, t.payoutsUnknownBody] as const),
      ...([[t.payoutsCheck, t.payoutsButton], t.payoutsCheck] as const),
    ],
    // An answer with a word this page has never heard, or none: not known, never set up.
    [
      ...(["odd", { state: "paid" }, t.payoutsUnknownTitle, t.payoutsUnknownBody] as const),
      ...([[t.payoutsCheck, t.payoutsButton], t.payoutsCheck] as const),
    ],
  ] as const) {
    test(`${lang}: a store still setting up, "${state}": its words, its ways on, asked once`, async ({
      page,
      context,
      baseURL,
    }) => {
      const csp = await watchCsp(page);
      await fakeStore(context, { isOwner: true, status: "under_review" });
      const bank = await fakeBank(context, originOf(baseURL));
      bank.setup = setup;
      await page.goto(bankPath(lang));
      await expect(title(page, name)).toBeVisible();
      await expect(page.locator(".vp-bank")).toContainText(body);
      await expectWays(page, [...ways], lime);
      // Only what is set up carries the mark of a done step.
      await expect(page.locator(".vp-bank .is-done")).toHaveCount(state === "ready" ? 1 : 0);
      if (state !== "odd") await expectGood(page, `bank-${state}-${lang}`);
      await expectNoCspViolations(page, csp);
      expect([bank.checks, bank.keys]).toEqual([1, []]);

      // Get started's step 4 has only the first press to offer: anything further along is said here.
      await page.goto(`/${lang}/setup/payouts`);
      if (state === "not-started") {
        await expect(title(page, t.payoutsTitle)).toBeVisible();
        await expect(toStripe(page, lang)).toBeEnabled();
        expect(bank.checks).toBe(2);
        return;
      }
      await expect(page).toHaveURL((u) => u.pathname === bankPath(lang));
      await expect(title(page, name)).toBeVisible();
      expect(bank.checks).toBe(3);
      // The step took its own place in the browser's history: Back is not a way into it again.
      await page.goBack();
      await expect(page).toHaveURL((u) => u.pathname === bankPath(lang));
    });
  }

  test(`${lang}: an open store has no setup to go back to, so nothing is lime`, async ({
    page,
    context,
    baseURL,
  }) => {
    await fakeStore(context, { isOwner: true });
    const bank = await fakeBank(context, originOf(baseURL));
    for (const [state, name, ways] of [
      ["ready", t.payoutsReadyTitle, [t.payoutsAgain]],
      ["in_review", t.payoutsReviewTitle, [t.payoutsCheck, t.payoutsAgain]],
    ] as const) {
      bank.setup = { state };
      await page.goto(bankPath(lang));
      await expect(title(page, name)).toBeVisible();
      await expectWays(page, [...ways], undefined);
      await expectGood(page, `bank-open-${state}-${lang}`);
    }
  });

  test(`${lang}: Get started marks getting paid once Stripe has it all, and nothing moves`, async ({
    page,
    context,
    baseURL,
  }) => {
    const csp = await watchCsp(page);
    await fakeStore(context, { isOwner: true, status: "under_review" });
    const bank = await fakeBank(context, originOf(baseURL));
    const row = stepOf(page, t.step_payouts);
    const mark = row.locator(".vp-step__num svg");
    // Not the next step, then the next one (step 3 kept on this device).
    for (const isNext of [false, true]) {
      if (isNext) {
        await page.evaluate(() => {
          localStorage.setItem(
            "vp-draft-catalogue",
            JSON.stringify({ items: [{ name: "Plantains", priceCents: 300 }] }),
          );
        });
      }
      let answer: () => void = () => undefined;
      const late = new Promise<void>((resolve) => (answer = resolve));
      bank.checks = 0;
      bank.onCheck = async (route) => {
        await late;
        await route.fulfill({ json: { state: "ready" } });
      };
      await page.goto(`/${lang}`);
      // The list is there, with step 4 as it always was, before the wallet has said a word.
      await expect(row.getByRole("link", { name: t.cta_payouts })).toBeVisible();
      await expect(page.locator(".vp-step.is-next")).toContainText(
        isNext ? t.step_payouts : t.offer_store,
      );
      await expect(mark).toHaveCount(0);
      await expect.poll(() => bank.checks).toBe(1);
      await page.waitForLoadState("load");
      const places = () =>
        page
          .locator(".vp-page .vp-card, .vp-page .vp-step, .vp-step__num, .vp-page h1, .vp-page h2")
          .evaluateAll((all) =>
            all.map((el) => {
              // Within the page, wherever it is scrolled to.
              const page = el.closest(".vp-page")?.getBoundingClientRect().y ?? 0;
              const { x, y } = el.getBoundingClientRect();
              return [x, y - page].map(Math.round);
            }),
          );
      await expect(page.locator(".vp-gs__people img")).toHaveJSProperty("complete", true);
      const before = await places();
      if (isNext) await expectGood(page, `home-payouts-next-${lang}`, true);
      await row.getByRole("link", { name: t.cta_payouts }).focus();
      answer();
      await expect(mark).toHaveCount(1);
      // The button they stood on went out of sight: they go on from its step.
      await expect(row).toBeFocused();
      await expect(row.getByRole("link")).toHaveCount(0);
      const total = 4;
      await expect(
        page.getByText(fill(t.progressDone, { done: "3", total: String(total) })),
      ).toBeVisible();
      await expect(title(page, t.stepsLeft_1)).toBeVisible();
      const after = await places();
      // The words may be others; what stands where may not.
      expect(after.length).toBeGreaterThan(10);
      expect(after).toEqual(before);
      await expectGood(page, `home-payouts-done${isNext ? "-late" : ""}-${lang}`);
      expect(bank.checks).toBe(1);
    }
    await expectNoCspViolations(page, csp);
  });
}

test("Get started keeps step 4 as it is for every other answer, and asks for the owner alone", async ({
  page,
  context,
  baseURL,
}) => {
  await fakeStore(context, { isOwner: true, status: "under_review" });
  const bank = await fakeBank(context, originOf(baseURL));
  const list = page.locator(".vp-gs__main");
  let asItWas = "";
  for (const [i, answer] of [
    (route: Route) => route.abort(),
    refuse(403, "FORBIDDEN"),
    refuse(429, "RATE_LIMITED"),
    refuse(503, "UNAVAILABLE"),
    ...[
      ...[{ state: "not_started" }, { state: "action_needed" }, { state: "in_review" }],
      ...[{ state: "blocked" }, { state: "unknown" }, { state: "Ready" }, { ready: true }, null],
    ].map((json) => (route: Route) => route.fulfill({ json })),
  ].entries()) {
    const answered = page.waitForEvent("requestfinished", {
      predicate: (r) => r.url().endsWith(SETUP_LINK),
      timeout: 5_000,
    });
    bank.onCheck = answer;
    await page.goto("/en");
    await expect(
      stepOf(page, MESSAGES.en.step_payouts).getByRole("link", { name: MESSAGES.en.cta_payouts }),
    ).toBeVisible();
    await answered.catch(() => undefined);
    await expect.poll(() => bank.checks).toBe(i + 1);
    await page.waitForTimeout(200);
    if (i === 0) asItWas = await list.innerText();
    expect(await list.innerText(), String(i)).toBe(asItWas);
  }
  // A session that is over is over here too.
  bank.onCheck = async (route) => {
    await context.clearCookies();
    await refuse(401, "SESSION_INVALID")(route);
  };
  await page.goto("/en");
  await expect(page).toHaveURL(/\/en\/sign-in\?r=ended$/);
});

for (const [who, store] of [
  ["a manager or staff", { isOwner: false, status: "under_review" }],
  ["a store that is open", { isOwner: true, status: "approved" }],
  ["a rejected store", { isOwner: true, status: "rejected" }],
] as const) {
  test(`Home asks nothing about the bank for ${who}`, async ({ page, context, baseURL }) => {
    await fakeStore(context, store);
    const bank = await fakeBank(context, originOf(baseURL));
    await page.goto("/en");
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    await page.waitForTimeout(1_500);
    expect(bank.checks).toBe(0);
  });
}

test("asked once when the page opens and once a press, never by itself", async ({
  page,
  context,
  baseURL,
}) => {
  const t = MESSAGES.en;
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  bank.setup = { state: "in_review" };
  await page.goto(bankPath("en"));
  await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
  // Left alone, and looked away from and back at.
  await page.waitForTimeout(10_500);
  await page.evaluate(() => {
    document.dispatchEvent(new Event("visibilitychange"));
    window.dispatchEvent(new Event("focus"));
  });
  await page.waitForTimeout(500);
  expect(bank.checks).toBe(1);

  // Two presses before the page has drawn the first one, then two more while it is on its way.
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  bank.onCheck = async (route) => {
    await late;
    await route.fulfill({ json: bank.setup });
  };
  await check(page, "en").evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  const pressed = page.locator(".vp-bank__acts [aria-busy=true]");
  await expect(pressed).toHaveCount(1);
  await pressed.dblclick({ force: true });
  await page.waitForTimeout(500);
  expect(bank.checks).toBe(2);
  // The same answer: the card stays, the button works again, and a screen reader is told.
  // Every Astryx button holds a status of its own, for its busy state: ours is the one outside them.
  const said = page.getByRole("main").locator('[role="status"]:not(button *, a *)');
  await expect(said).toHaveText("");
  await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
  answer();
  await expect(pressed).toHaveCount(0);
  await expect(said).toHaveText(t.payoutsReviewTitle);
  await expect(check(page, "en")).toBeFocused();
  bank.onCheck = undefined;
  bank.setup = { state: "ready" };
  await check(page, "en").focus();
  await page.keyboard.press("Enter");
  // Another one: the pressed button is gone, so its words take the focus and are read out.
  await expect(title(page, t.payoutsReadyTitle)).toBeFocused();
  await expect(said).toHaveText("");
  await page.waitForTimeout(1_000);
  expect(bank.checks).toBe(3);
  expect(bank.keys).toEqual([]);
});

test("a slow answer shows the page loading, a lost one says so, and Stripe opens all the same", async ({
  page,
  context,
  baseURL,
}) => {
  const t = MESSAGES.en;
  const csp = await watchCsp(page);
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  bank.onCheck = async (route) => {
    await late;
    await route.fulfill({ json: { state: "in_review" } });
  };
  await page.goto(bankPath("en"));
  await expect.poll(() => bank.checks).toBe(1);
  await page.waitForTimeout(1_000);
  await expect(page.getByText(t.payoutsOpening)).toBeAttached();
  await expect(page.locator(".vp-bank")).toHaveCount(0);
  await expectNoBlue(page);
  await picture(page, "bank-loading-en", true);
  answer();
  await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
  await expect(page.getByText(t.payoutsOpening)).toHaveCount(0);

  // Lost, limited, broken: not known, never the last thing it said.
  for (const [i, lost] of [
    (route: Route) => route.abort(),
    refuse(429, "RATE_LIMITED"),
    refuse(503, "UNAVAILABLE"),
  ].entries()) {
    bank.setup = { state: "in_review" };
    bank.onCheck = undefined;
    await page.goto(bankPath("en"));
    await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
    bank.onCheck = lost;
    await check(page, "en").click();
    await expect(title(page, t.payoutsUnknownTitle)).toBeVisible();
    expect(bank.checks).toBe(3 + 2 * i);
  }
  // One that never comes is waited for ten seconds.
  bank.onCheck = () => new Promise<void>(() => undefined);
  await page.goto(`${bankPath("en")}?done=1`);
  await expect(title(page, t.payoutsBackTitle)).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText(t.payoutsUnknownTitle)).toBeVisible();
  await expectGood(page, "bank-back-unknown-en", true);
  await expectNoCspViolations(page, csp);
  await toStripe(page, "en").click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(bank.keys).toHaveLength(1);
});

for (const lang of LANGS) {
  test(`${lang}: step 4 has the way out while it waits for the wallet (D-206)`, async ({
    page,
    context,
    baseURL,
  }) => {
    const t = MESSAGES[lang];
    const csp = await watchCsp(page);
    await fakeStore(context, { isOwner: true, status: "under_review" });
    const bank = await fakeBank(context, originOf(baseURL));
    let answer: () => void = () => undefined;
    const late = new Promise<void>((resolve) => (answer = resolve));
    bank.onCheck = async (route) => {
      await late;
      await route.fulfill({ json: { state: "not_started" } });
    };
    await page.goto(`/${lang}/setup/payouts`);
    await expect.poll(() => bank.checks).toBe(1);
    await expect(page.getByRole("main").getByRole("status")).toHaveText(t.payoutsOpening);
    const out = page.getByRole("button", { name: t.signOut });
    await expect(out).toBeVisible();
    const before = await out.boundingBox();
    await expectGood(page, `step-4-loading-${lang}`, true);
    // It is step 4's waiting screen that was looked at, not the page it gives way to after ten
    // seconds: that one waits under the same words.
    expect(new URL(page.url()).pathname).toBe(`/${lang}/setup/payouts`);
    expect(bank.checks).toBe(1);
    answer();
    await expect(title(page, t.payoutsTitle)).toBeVisible();
    // The bar was there from the start: nothing in it moves.
    expect(await out.boundingBox()).toEqual(before);
    await expectNoCspViolations(page, csp);
  });
}

test("Stripe opens while a check is on its way, and what went wrong there is not said of the answer", async ({
  page,
  context,
  baseURL,
}) => {
  const t = MESSAGES.en;
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  bank.setup = { state: "unknown" };
  await page.goto(bankPath("en"));
  await expect(title(page, t.payoutsUnknownTitle)).toBeVisible();
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  bank.onCheck = async (route) => {
    await late;
    await route.fulfill({ json: { state: "in_review" } });
  };
  await check(page, "en").click();
  bank.onAsk = refuse(503, "UNAVAILABLE");
  await toStripe(page, "en").click();
  const alert = page.locator(".vp-bank").getByRole("alert");
  await expect(alert).toContainText(t.errPayoutsOpen);
  expect([bank.checks, bank.keys.length]).toEqual([2, 1]);
  answer();
  await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
  await expect(title(page, t.payoutsReviewTitle)).not.toBeFocused();
  // Said after that check began, so it still stands; the next check takes it away.
  await expect(alert).toBeVisible();
  bank.onCheck = undefined;
  bank.setup = { state: "ready" };
  await check(page, "en").click();
  await expect(title(page, t.payoutsReadyTitle)).toBeFocused();
  await expect(alert).toHaveCount(0);
});

test("a sign-in from before the store applied is renewed once; any other no leaves today's card", async ({
  page,
  context,
  baseURL,
}) => {
  const t = MESSAGES.en;
  await fakeStore(context, { isOwner: true, status: "under_review" });
  const bank = await fakeBank(context, originOf(baseURL));
  let renewed = 0;
  await context.route("**/auth/refresh", async (route) => {
    renewed += 1;
    await route.fulfill({ json: { ok: true, twoFactorAt: 1 } });
  });
  bank.setup = { state: "ready" };
  bank.onCheck = async (route) => {
    if (renewed === 0) return refuse(403, "OWNER_ONLY")(route);
    return route.fulfill({ json: bank.setup });
  };
  await page.goto(bankPath("en"));
  await expect(title(page, t.payoutsReadyTitle)).toBeVisible();
  expect([bank.checks, renewed]).toEqual([2, 1]);

  // Still not the owner's token: no third try, and the card as it was before there was an answer.
  bank.onCheck = refuse(403, "OWNER_ONLY");
  await page.goto(bankPath("en"));
  await expect(title(page, t.payoutsSetUp)).toBeVisible();
  await expect(toStripe(page, "en")).toBeEnabled();
  expect([bank.checks, renewed]).toEqual([4, 2]);
  bank.onCheck = refuse(403, "FORBIDDEN");
  await page.goto(`${bankPath("en")}?done=1`);
  await expect(title(page, t.payoutsBackTitle)).toBeVisible();
  await expect(page.getByText(t.payoutsBackBody)).toBeVisible();
  await expectWays(page, [t.doneButton, t.payoutsAgain], t.doneButton);
  expect([bank.checks, renewed]).toEqual([5, 2]);
  // Step 4 too stays the step it was.
  await page.goto("/en/setup/payouts");
  await expect(title(page, t.payoutsTitle)).toBeVisible();
  await expect(toStripe(page, "en")).toBeEnabled();
  await expect(page).toHaveURL((u) => u.pathname === "/en/setup/payouts");

  bank.onCheck = async (route) => {
    await context.clearCookies();
    await refuse(401, "SESSION_INVALID")(route);
  };
  await page.goto(bankPath("en"));
  await expect(page).toHaveURL(/\/en\/sign-in\?r=ended$/);
});

test("a double tap, Enter and a slow answer are one request, and Back finds the button ready", async ({
  page,
  context,
  baseURL,
}) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  bank.onAsk = async (route) => {
    await late;
    await route.fulfill({ json: { url: STRIPE_PAGE } });
  };
  await page.goto(bankPath("en"));
  // Two presses before the page has drawn the first one: only its own guard stops the second.
  await toStripe(page, "en").evaluate((button: HTMLElement) => {
    button.click();
    button.click();
  });
  await toStripe(page, "en").dblclick({ force: true });
  await page.keyboard.press("Enter");
  await page.locator(".vp-bank button").dispatchEvent("click");
  await expect(page.locator(".vp-bank button")).toHaveAttribute("aria-busy", "true");
  await page.waitForTimeout(500);
  expect(bank.keys).toHaveLength(1);
  answer();
  await expect(page).toHaveURL(STRIPE_PAGE);
  await page.goBack();
  await expect(title(page, MESSAGES.en.payoutsSetUp)).toBeVisible();
  bank.onAsk = undefined;
  await toStripe(page, "en").click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(new Set(bank.keys).size).toBe(2);
});

test("a page the browser kept as it was left has its button ready again", async ({
  page,
  context,
  baseURL,
}) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  const never = new Promise<void>(() => undefined);
  bank.onAsk = () => never;
  await page.goto(bankPath("en"));
  await toStripe(page, "en").click();
  const button = page.locator(".vp-bank button");
  await expect(button).toHaveAttribute("aria-busy", "true");
  expect(bank.checks).toBe(1);
  const shown = (persisted: boolean) =>
    page.evaluate((kept) => {
      window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: kept }));
    }, persisted);
  // A page that loads anew says so too, and frees nothing.
  await shown(false);
  await expect(button).toHaveAttribute("aria-busy", "true");
  bank.setup = { state: "in_review" };
  await shown(true);
  // They may have finished at Stripe meanwhile: brought back, it asks as if it were opened anew.
  await expect(title(page, MESSAGES.en.payoutsReviewTitle)).toBeVisible();
  expect(bank.checks).toBe(2);
  await expect(page.locator(".vp-bank [aria-busy=true]")).toHaveCount(0);
  bank.onAsk = undefined;
  await again(page, "en").click();
  await expect(page).toHaveURL(STRIPE_PAGE);
  expect(new Set(bank.keys).size).toBe(2);
});

test("a check from before the trip to Stripe is not the answer after it", async ({
  page,
  context,
  baseURL,
}) => {
  const t = MESSAGES.en;
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  bank.setup = { state: "unknown" };
  await page.goto(bankPath("en"));
  await expect(title(page, t.payoutsUnknownTitle)).toBeVisible();
  let answer: () => void = () => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  bank.onCheck = async (route) => {
    await late;
    await route.fulfill({ json: { state: "action_needed" } });
  };
  await check(page, "en").click();
  await expect.poll(() => bank.checks).toBe(2);
  // Kept by the browser on the way to Stripe, and brought back once they have finished there.
  bank.onCheck = undefined;
  bank.setup = { state: "in_review" };
  await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
  });
  await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
  expect(bank.checks).toBe(3);
  answer();
  await page.waitForTimeout(500);
  await expect(title(page, t.payoutsReviewTitle)).toBeVisible();
  await expect(page.locator(".vp-bank [aria-busy=true]")).toHaveCount(0);
});

test("an address that is not Stripe's is never opened", async ({ page, context, baseURL }) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  await page.goto(bankPath("en"));
  for (const url of ["https://connect.stripe.com.evil.example/x", "javascript:alert(1)", 42]) {
    bank.url = url;
    await toStripe(page, "en").click();
    await expect(page.getByRole("alert").getByText(MESSAGES.en.errPayoutsOpen)).toBeVisible();
    await expect(page).toHaveURL((u) => u.pathname === bankPath("en"));
  }
  // Nothing of it is kept or shown.
  const kept = await page.evaluate(() =>
    JSON.stringify([Object.entries(localStorage), Object.entries(sessionStorage)]),
  );
  expect(kept + (await page.content())).not.toContain("evil.example");
});

test("a session that ended goes to sign-in, saying so", async ({ page, context, baseURL }) => {
  await fakeStore(context, { isOwner: true });
  const bank = await fakeBank(context, originOf(baseURL));
  await page.goto(bankPath("en"));
  await expect(toStripe(page, "en")).toBeVisible();
  bank.onAsk = async (route) => {
    await context.clearCookies();
    await refuse(401, "SESSION_INVALID")(route);
  };
  await toStripe(page, "en").click();
  await expect(page).toHaveURL(/\/en\/sign-in\?r=ended$/);
});

test("signed out, the page asks for a sign-in, and its routes are guarded like the others", async ({
  page,
  request,
  baseURL,
}) => {
  for (const path of [bankPath("fr"), "/fr/settings/payouts?done=1"]) {
    await page.goto(path);
    await expect(page).toHaveURL((u) => u.pathname === "/fr/sign-in");
  }
  for (const [link, data] of [
    [STRIPE_LINK, { idempotencyKey: "k" }],
    [SETUP_LINK, {}],
  ] as const) {
    const post = (from: string) => request.post(link, { headers: { origin: from }, data });
    expect((await post("https://evil.example")).status()).toBe(403);
    expect((await post(originOf(baseURL))).status()).toBe(401);
    expect((await request.get(link)).status()).toBe(405);
  }
});
