import { type Locator, type Page, expect, test } from "@playwright/test";

import { MESSAGES } from "../src/lib/i18n";
import {
  FINAL_HASH,
  FINAL_QUOTE,
  ONE_CARD,
  ORDER,
  PAGE,
  type Routes,
  err,
  expectAccessible,
  expectNoCspViolations,
  fakeServices,
  fakeStripe,
  view,
  watchCsp,
} from "./fake";
import { fakeTurnstile } from "./fake-turnstile";

/**
 * "Are you a person?" (D-262, the vendor portal's D-260): what the pages show when Cloudflare wants
 * a tick, when nothing answers, and when its script never comes. The check runs before every call,
 * the first one on opening the link and the PIN included. Cloudflare is stood in for
 * (fake-turnstile.ts), because its real box cannot be made to ask, or to go silent, on demand;
 * e2e-real/ runs the real one with Cloudflare's always-pass test key.
 */

const AUTH = "auth-security-service";
const VERIFY_PIN = `${AUTH}/verifyPin`;
const SESSION = "wallet-payments-service/getPaymentSession";
const PIN = "4826";

/** With `E2E_SHOTS_DIR`: pictures for the design review, never committed. */
const dir = process.env["E2E_SHOTS_DIR"];
const shot = async (page: Page, name: string): Promise<void> => {
  if (dir === undefined) return;
  // Settled, but for a spinner and the skeleton, which never are.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
  );
  const project = test.info().project.name;
  await page.screenshot({ path: `${dir}/${name}-${project}.png`, scale: "css" });
};

/** Every word a screen reader is given in passing, as it comes. */
async function listen(page: Page): Promise<(words: string) => Promise<number>> {
  await page.addInitScript(() => {
    const said: string[] = [];
    Object.assign(window, { __said: said });
    const words = new Map<Element, string>();
    new MutationObserver(() => {
      for (const el of Array.from(document.querySelectorAll('[role="status"]'))) {
        const now = el.textContent;
        if (now !== "" && now !== words.get(el)) said.push(now);
        words.set(el, now);
      }
    }).observe(document, { childList: true, characterData: true, subtree: true });
  });
  return (line) =>
    page.evaluate(
      (l) => ((window as { __said?: string[] }).__said ?? []).filter((w) => w === l).length,
      line,
    );
}

/** Whole inside what the person can see. */
async function expectSeen(page: Page, what: Locator): Promise<void> {
  const height = page.viewportSize()?.height ?? 0;
  await expect(what).toBeVisible();
  const place = await what.boundingBox();
  expect(place?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((place?.y ?? 0) + (place?.height ?? 0)).toBeLessThanOrEqual(height);
}

/** The words and the box, both in view, the words right above the box and the focus before it. */
async function expectAsked(page: Page, line: Locator, box: Locator): Promise<void> {
  await expectSeen(page, line);
  await expectSeen(page, box);
  const [l, b] = [await line.boundingBox(), await box.boundingBox()];
  const gap = (b?.y ?? 0) - ((l?.y ?? 0) + (l?.height ?? 0));
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(24);
  expect(await page.evaluate(() => document.activeElement?.className)).toBe("sp-check");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
    page.viewportSize()?.width ?? 0,
  );
}

/** A phone's height with its keyboard up. */
const small = (page: Page) =>
  page.setViewportSize({ width: page.viewportSize()?.width ?? 390, height: 420 });

/**
 * A browser with passkeys, which the PIN reset screen asks for by itself as it opens: Playwright's
 * WebKit names `PublicKeyCredential` and has none, unlike every Safari people use.
 */
const withPasskeys = (page: Page) =>
  page.addInitScript(() => {
    if (typeof window.PublicKeyCredential === "function") return;
    Object.defineProperty(window, "PublicKeyCredential", { value: () => undefined });
  });

const token = (call: { headers: Record<string, string> }) => call.headers["x-turnstile-token"];

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];
  const pay = lang === "en" ? "Pay $40.69" : /^Payer 40,69/;
  const confirm = lang === "en" ? "Confirm $40.69" : /^Confirmer 40,69/;
  const approve = lang === "en" ? "Approve $40.69" : /^Approuver 40,69/;

  const approveRoutes = (more: Routes = {}): Routes => ({
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069, locale: lang }),
    "order-booking-service/getStatus": { body: ORDER },
    ...ONE_CARD,
    [VERIFY_PIN]: { body: { ok: true } },
    ...more,
  });

  /** Opens an approve link as far as the PIN, typed and not yet sent. */
  const toPin = async (page: Page) => {
    await page.goto(PAGE);
    await page.getByRole("button", { name: approve }).click();
    await page.getByLabel(t.pinLabel, { exact: true }).fill(PIN);
  };

  test.describe(`the first load (${lang})`, () => {
    test.use({ locale: lang === "fr" ? "fr-CA" : "en-CA" });

    test("a box to tick is said and shown in place of the loading screen", async ({ page }) => {
      const csp = await watchCsp(page);
      const said = await listen(page);
      const gw = await fakeServices(page, {
        [`${AUTH}/resolveLink`]: view("not_me", { locale: lang }),
      });
      const cloudflare = await fakeTurnstile(page, "ask");
      await page.goto(PAGE);
      const line = page.getByText(t.checkAsk, { exact: true });
      await expectAsked(page, line, cloudflare.box);
      // Waiting for the person, not loading.
      await expect(page.locator(".sp-loading")).not.toBeVisible();
      await expect(page.locator('[aria-busy="true"]:visible')).toHaveCount(0);
      expect(await said(t.checkAsk)).toBe(1);
      expect(gw.calls).toEqual([]);
      await shot(page, `open-asked-${lang}`);
      await expectAccessible(page);
      await small(page);
      await expectSeen(page, line);
      await expectSeen(page, cloudflare.box);

      // Ticked: the page opens by itself, and nothing of the check is left.
      await cloudflare.box.click();
      const heading = page.getByRole("heading", { level: 1 });
      await expect(heading).toHaveText(t.notMeTitle);
      await expect(heading).toBeFocused();
      await expect(line).toHaveCount(0);
      expect(gw.calls.map(token)).toEqual(["token-1"]);
      await expectNoCspViolations(page, csp);
    });

    test("silence ends in 20 seconds with words that fit, and Try again starts afresh", async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      await page.clock.install();
      const gw = await fakeServices(page, {
        [`${AUTH}/resolveLink`]: view("not_me", { locale: lang }),
      });
      const cloudflare = await fakeTurnstile(page, "silent");
      await page.goto(PAGE);
      await expect.poll(() => cloudflare.checks()).toBe(1);
      await page.clock.fastForward(17_000);
      await expect(page.locator(".sp-loading")).toBeVisible();
      await page.clock.fastForward(4_000);
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.uncheckedTitle);
      await expect(page.getByText(t.checkSilentBody)).toBeVisible();
      await expect(page.getByText(t.checkAsk)).toHaveCount(0);
      await shot(page, `open-silent-${lang}`);
      await expectAccessible(page);
      expect(gw.calls).toEqual([]);

      await cloudflare.does("pass");
      await page.getByRole("button", { name: t.tryAgain }).click();
      await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.notMeTitle);
      expect(gw.calls.map(token)).toEqual(["token-2"]);
      await expectNoCspViolations(page, csp);
    });
  });

  test(`the PIN: the box is said, shown and waited for, and the PIN sent once (${lang})`, async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const said = await listen(page);
    const gw = await fakeServices(page, approveRoutes());
    const cloudflare = await fakeTurnstile(page, "pass");
    await toPin(page);
    await cloudflare.does("ask");
    const before = await cloudflare.checks();
    // What a phone's keyboard leaves of the page.
    const size = page.viewportSize();
    await small(page);
    const button = page.getByRole("button", { name: confirm });
    // The step's own place and height: its bar sticks to the screen's bottom, so where the button
    // is drawn also changes when the page scrolls to the box, though nothing in the page moved.
    const placeOf = () =>
      page.locator(".sp-body").evaluate((el) => {
        const { y, height } = el.getBoundingClientRect();
        return [Math.round(y + window.scrollY), Math.round(height)];
      });
    const place = await placeOf();
    await button.click();

    const line = page.getByText(t.checkAsk, { exact: true });
    await expectAsked(page, line, cloudflare.box);
    expect(await placeOf()).toEqual(place);
    expect(await said(t.checkAsk)).toBe(1);
    // The page waits for the person now, and looks it: no spinner, and no second check.
    await expect(button).not.toHaveAttribute("aria-busy", "true");
    await expect(button).toBeDisabled();
    await button.click({ force: true });
    expect(await cloudflare.checks()).toBe(before + 1);
    expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toEqual([]);
    // Not on the page any more: only the call that waits has it.
    await expect(page.getByLabel(t.pinLabel, { exact: true })).toHaveValue("");
    expect(await page.content()).not.toContain(PIN);
    await shot(page, `pin-asked-small-${lang}`);
    if (size !== null) await page.setViewportSize(size);
    await line.scrollIntoViewIfNeeded();
    await expectSeen(page, line);
    await shot(page, `pin-asked-${lang}`);
    await expectAccessible(page);

    // Ticked: the same call goes on by itself, with the token the tick gave.
    await cloudflare.box.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.approveDoneTitle);
    const sent = gw.calls.filter((c) => c.path === VERIFY_PIN);
    expect(sent.map((c) => (c.body as { pin: string }).pin)).toEqual([PIN]);
    expect(sent.map(token)).toEqual([`token-${String(before + 1)}`]);
    await expect(line).toHaveCount(0);
    await expectNoCspViolations(page, csp);
  });

  test.describe(`on a narrow page (${lang})`, () => {
    test.use({ locale: lang === "fr" ? "fr-CA" : "en-CA" });

    // 320 px is the narrowest phone; 195 px is a 390 px one at 200 % zoom.
    for (const width of [320, 195]) {
      test(`the whole box fits a page ${String(width)} px wide (${lang})`, async ({ page }) => {
        await page.setViewportSize({ width, height: 640 });
        await fakeServices(page, approveRoutes());
        const cloudflare = await fakeTurnstile(page, "ask");
        await page.goto(PAGE);
        const line = page.getByText(t.checkAsk, { exact: true });
        const expectFits = async () => {
          await expectAsked(page, line, cloudflare.box);
          const [box, column] = [
            await cloudflare.box.boundingBox(),
            await page.locator(".sp-check").boundingBox(),
          ];
          expect(box?.x ?? -1).toBeGreaterThanOrEqual(column?.x ?? 0);
          expect((box?.x ?? 0) + (box?.width ?? width)).toBeLessThanOrEqual(
            (column?.x ?? 0) + (column?.width ?? 0),
          );
        };
        await expectFits();
        if (width === 320) await shot(page, `open-asked-320-${lang}`);
        await expectAccessible(page);
        await cloudflare.does("pass");
        await cloudflare.box.click();
        await page.getByRole("button", { name: approve }).click();
        await page.getByLabel(t.pinLabel, { exact: true }).fill(PIN);
        await cloudflare.does("ask");
        await page.getByRole("button", { name: confirm }).click();
        await expectFits();
        if (width === 320) await shot(page, `pin-asked-320-${lang}`);
        await cloudflare.box.click();
        await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.approveDoneTitle);
      });
    }
  });

  test(`the PIN: silence asks for the PIN again, says why, and sends nothing (${lang})`, async ({
    page,
  }) => {
    await page.clock.install();
    const gw = await fakeServices(page, approveRoutes());
    const cloudflare = await fakeTurnstile(page, "pass");
    await toPin(page);
    await cloudflare.does("silent");
    const before = await cloudflare.checks();
    const button = page.getByRole("button", { name: confirm });
    await button.click();
    await expect.poll(() => cloudflare.checks()).toBe(before + 1);
    await page.clock.fastForward(17_000);
    await expect(button).toHaveAttribute("aria-busy", "true");
    await page.clock.fastForward(4_000);
    const field = page.getByLabel(t.pinLabel, { exact: true });
    await expect(page.locator("#pin-error")).toContainText(t.pinCheckSilent);
    await expect(field).toHaveValue("");
    await expect(field).toBeFocused();
    await shot(page, `pin-silent-${lang}`);
    await expectAccessible(page);

    // Cloudflare is back, and still nothing goes by itself: only a PIN typed again is sent.
    await cloudflare.does("pass");
    await page.clock.fastForward(60_000);
    expect(await cloudflare.checks()).toBe(before + 1);
    expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toEqual([]);
    await field.fill(PIN);
    await button.click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.approveDoneTitle);
    expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toHaveLength(1);
  });

  test(`paying a long order: the box and its words come into view under the button (${lang})`, async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    await fakeStripe(page);
    const gw = await fakeServices(page, {
      [`${AUTH}/resolveLink`]: view("pay_link", { locale: lang }),
      "order-booking-service/getStatus": {
        body: { ...ORDER, lines: Array.from({ length: 30 }, () => ORDER.lines[0]) },
      },
      [SESSION]: {
        body: {
          ...{ clientSecret: "pi_e2e_secret_e2e", amountCents: 4069 },
          expiresAt: "2026-12-05T23:00:00Z",
        },
      },
    });
    const cloudflare = await fakeTurnstile(page, "pass");
    await page.goto(PAGE);
    const button = page.getByRole("button", { name: pay });
    await expect(button).toBeVisible();
    await cloudflare.does("ask");
    await button.click();
    const line = page.getByText(t.checkAsk, { exact: true });
    await expectAsked(page, line, cloudflare.box);
    await expect(button).not.toHaveAttribute("aria-busy", "true");
    await expect(button).toBeDisabled();
    // The button is still there, whole, right above the words.
    await expectSeen(page, button);
    const [b, l] = [await button.boundingBox(), await line.boundingBox()];
    expect((l?.y ?? 0) - ((b?.y ?? 0) + (b?.height ?? 0))).toBeGreaterThanOrEqual(0);
    expect((l?.y ?? 0) - ((b?.y ?? 0) + (b?.height ?? 0))).toBeLessThanOrEqual(48);
    await shot(page, `pay-asked-${lang}`);
    await expectAccessible(page);
    expect(gw.calls.filter((c) => c.path === SESSION)).toEqual([]);

    await cloudflare.box.click();
    await expect(page.getByText("Card form stand-in")).toBeVisible();
    expect(gw.calls.filter((c) => c.path === SESSION)).toHaveLength(1);
    await expect(line).toHaveCount(0);
    await expectNoCspViolations(page, csp);
  });
}

const t = MESSAGES.en;
const PAY: Routes = {
  [`${AUTH}/resolveLink`]: view("pay_link"),
  "order-booking-service/getStatus": { body: ORDER },
};

test("someone Cloudflare lets through sees no box, no words and no room for them", async ({
  page,
}) => {
  const said = await listen(page);
  await fakeServices(page, { ...PAY, [SESSION]: err("LINK_EXPIRED", 410) });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payTitle);
  expect((await page.locator(".sp-check").boundingBox())?.height).toBe(0);
  await page.getByRole("button", { name: "Pay $40.69" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.expiredTitle);
  expect(await cloudflare.checks()).toBe(3);
  expect(await said(t.checkAsk)).toBe(0);
  await expect(cloudflare.box).toHaveCount(0);
});

test("by keyboard, Enter in the PIN field leads to the box, and then back to the button", async ({
  page,
}) => {
  let answer = (): void => undefined;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    "order-booking-service/getStatus": { body: ORDER },
    ...ONE_CARD,
  });
  await page.route(`**/l/api/${VERIFY_PIN}`, async (route) => {
    await answered;
    await route.fulfill({ status: 400, json: err("PIN_INCORRECT").body as object });
  });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Approve $40.69" }).click();
  await page.getByLabel(t.pinLabel, { exact: true }).fill(PIN);
  await cloudflare.does("ask");
  await page.keyboard.press("Enter");
  await expect(page.getByText(t.checkAsk, { exact: true })).toBeVisible();
  const before = await cloudflare.checks();
  await page.keyboard.press("Enter");
  expect(await cloudflare.checks()).toBe(before);
  await page.keyboard.press("Tab");
  await expect(cloudflare.box).toBeFocused();
  await page.keyboard.press("Space");
  // On its way again: the spinner is back, and the focus on the button.
  const button = page.getByRole("button", { name: "Confirm $40.69" });
  await expect(button).toHaveAttribute("aria-busy", "true");
  await expect(button).toBeFocused();
  await expect(cloudflare.box).not.toBeInViewport();
  answer();
  await expect(page.locator("#pin-error")).toContainText(t.pinIncorrect);
  expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toEqual([]);
});

test("a PIN whose box nobody ticks is let go after 90 seconds and asked for again", async ({
  page,
}) => {
  await page.clock.install();
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    "order-booking-service/getStatus": { body: ORDER },
    ...ONE_CARD,
    [VERIFY_PIN]: { body: { ok: true } },
  });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Approve $40.69" }).click();
  const field = page.getByLabel(t.pinLabel, { exact: true });
  await field.fill(PIN);
  await cloudflare.does("ask");
  await page.getByRole("button", { name: "Confirm $40.69" }).click();
  await expect(page.getByText(t.checkAsk)).toBeVisible();
  await page.clock.fastForward(80_000);
  await expect(cloudflare.box).toBeVisible();
  await page.clock.fastForward(11_000);
  await expect(page.locator("#pin-error")).toContainText(t.pinUnchecked);
  await expect(page.locator("#pin-error")).not.toContainText(t.pinCheckSilent);
  await expect(cloudflare.box).toHaveCount(0);
  await expect(field).toHaveValue("");
  await expect(field).toBeFocused();
  await expect(page.getByRole("button", { name: t.tryAgain })).toHaveCount(0);
  await cloudflare.does("pass");
  await page.clock.fastForward(60_000);
  expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toEqual([]);
});

/** A phone that slept: its clock went on and the page's timers stood still. */
const sleeps = async (page: Page, ms: number) => {
  await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + ms);
};

test("a phone that slept an hour over the box sends no PIN, whether the box is ticked or not", async ({
  page,
}) => {
  await page.clock.install();
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069 }),
    "order-booking-service/getStatus": { body: ORDER },
    ...ONE_CARD,
    [VERIFY_PIN]: { body: { ok: true } },
  });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Approve $40.69" }).click();
  const field = page.getByLabel(t.pinLabel, { exact: true });
  const button = page.getByRole("button", { name: "Confirm $40.69" });
  await cloudflare.does("ask");
  for (const ends of ["looked at again", "ticked"] as const) {
    await field.fill(PIN);
    await button.click();
    await expect(page.getByText(t.checkAsk)).toBeVisible();
    // Away for a minute, and back: still theirs to tick.
    const wakes = () =>
      page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    await sleeps(page, 60_000);
    await wakes();
    await expect(cloudflare.box).toBeVisible();
    await sleeps(page, 3_600_000);
    if (ends === "ticked") await cloudflare.box.click();
    else await wakes();
    // No box is left that no longer works: the PIN is asked for again, and says why.
    await expect(cloudflare.box).toHaveCount(0);
    await expect(page.locator("#pin-error")).toContainText(t.pinUnchecked);
    await expect(field).toHaveValue("");
    await expect(field).toBeFocused();
    expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toEqual([]);
  }
  await cloudflare.does("pass");
  await field.fill(PIN);
  await button.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.approveDoneTitle);
  expect(gw.calls.filter((c) => c.path === VERIFY_PIN)).toHaveLength(1);
});

test("a French link opened in an English browser asks in French, words and box, once it is known", async ({
  page,
}) => {
  const fr = MESSAGES.fr;
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_approve", { amountCents: 4069, locale: "fr" }),
    "order-booking-service/getStatus": { body: ORDER },
    ...ONE_CARD,
  });
  const cloudflare = await fakeTurnstile(page, "ask");
  await page.goto(PAGE);
  // Nothing says yet that the link is French.
  await expect(page.getByText(t.checkAsk, { exact: true })).toBeVisible();
  await expect(cloudflare.box).toHaveText("Verify you are human");
  await cloudflare.box.click();
  // The order is read next, and has its own check.
  await expect(page.getByText(fr.checkAsk, { exact: true })).toBeVisible();
  await expect(cloudflare.box).toHaveText("Vérifiez que vous êtes humain");
  // The language is switched while the box waits: the words follow, the box is left alone.
  const before = await cloudflare.checks();
  await page.getByRole("button", { name: "English" }).click();
  await expect(page.getByText(t.checkAsk, { exact: true })).toBeVisible();
  await expect(cloudflare.box).toHaveText("Vérifiez que vous êtes humain");
  expect(await cloudflare.checks()).toBe(before);
  await cloudflare.box.click();
  await expect(cloudflare.box).toHaveText("Verify you are human");
});

test("someone already in the box is left there when another call comes to wait for it", async ({
  page,
}) => {
  await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_reset"),
    [`${AUTH}/startEmailCode`]: { body: { ok: true } },
  });
  await withPasskeys(page);
  const cloudflare = await fakeTurnstile(page, "ask");
  await page.goto(PAGE);
  await cloudflare.box.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.resetTitle);
  await expectAsked(page, page.getByText(t.checkAsk, { exact: true }), cloudflare.box);
  await page.keyboard.press("Tab");
  await expect(cloudflare.box).toBeFocused();
  // A call of the page's own, not a press: the focus is not on any button.
  await page.getByRole("button", { name: t.resetUseEmail }).evaluate((b: HTMLElement) => {
    b.click();
  });
  await expect(page.getByRole("button", { name: t.resetUseEmail })).toBeDisabled();
  await expect(cloudflare.box).toBeFocused();
});

test("a quiet action asks the same way: declining a final price", async ({ page }) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("final_price", { summaryHash: FINAL_HASH }),
    "order-booking-service/getFinalQuote": { body: FINAL_QUOTE },
    "order-booking-service/answerFinalQuote": {
      body: { ref: "B2210", status: "STARTED", next: "none" },
    },
  });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await page.getByRole("button", { name: t.finalDecline, exact: true }).click();
  await cloudflare.does("ask");
  await page.getByRole("button", { name: t.finalDeclineConfirmYes }).click();
  await expectAsked(page, page.getByText(t.checkAsk, { exact: true }), cloudflare.box);
  await expect(page.getByRole("button", { name: t.finalDecline, exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: /^Approve/ })).toBeDisabled();
  await cloudflare.box.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.finalDeclinedTitle);
  expect(gw.calls.filter((c) => c.path.endsWith("answerFinalQuote"))).toHaveLength(1);
});

test("someone who goes on without ticking is led back to the box by the next press", async ({
  page,
}) => {
  const gw = await fakeServices(page, {
    [`${AUTH}/resolveLink`]: view("pin_reset"),
    [`${AUTH}/startEmailCode`]: { body: { ok: true } },
  });
  await withPasskeys(page);
  const cloudflare = await fakeTurnstile(page, "ask");
  await page.goto(PAGE);
  await cloudflare.box.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.resetTitle);
  // The passkey's options are read as the screen opens, and that call has its own check.
  await expectAsked(page, page.getByText(t.checkAsk, { exact: true }), cloudflare.box);
  await page.evaluate(() => {
    window.scrollTo(0, 0);
  });
  await page.getByRole("button", { name: t.resetUseEmail }).click();
  await expectAsked(page, page.getByText(t.checkAsk, { exact: true }), cloudflare.box);
  // One check at a time: the second call's comes once the first one's box is ticked.
  expect(await cloudflare.checks()).toBe(2);
  await cloudflare.does("pass");
  await cloudflare.box.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.emailCodeTitle);
  expect(gw.calls.map((c) => c.path)).toEqual([
    `${AUTH}/resolveLink`,
    `${AUTH}/startPasskeyCheck`,
    `${AUTH}/startEmailCode`,
  ]);
});

test("a script that never comes is given up on in 20 seconds and fetched again", async ({
  page,
}) => {
  await page.clock.install();
  const gw = await fakeServices(page, { [`${AUTH}/resolveLink`]: view("not_me") });
  const cloudflare = await fakeTurnstile(page, "pass");
  cloudflare.script = "never";
  await page.goto(PAGE);
  const heading = page.getByRole("heading", { level: 1 });
  const again = page.getByRole("button", { name: t.tryAgain });
  await expect.poll(() => cloudflare.fetched).toBe(1);
  await expect(page.locator(".sp-loading")).toBeVisible();
  await page.clock.fastForward(21_000);
  await expect(heading).toHaveText(t.uncheckedTitle);
  await expect(page.getByText(t.checkSilentBody)).toBeVisible();
  // A blocker refuses it at once: said at once.
  cloudflare.script = "refused";
  await again.click();
  await expect.poll(() => cloudflare.fetched).toBe(2);
  await expect(page.getByText(t.checkSilentBody)).toBeVisible();
  expect(gw.calls).toEqual([]);
  // The blocker is off: the same button works, with no reload.
  cloudflare.script = "comes";
  await again.click();
  await expect(heading).toHaveText(t.notMeTitle);
  expect(cloudflare.fetched).toBe(3);
});

test("a box nobody ticks ends after 90 seconds, no blocker blamed, and the same payment is tried again", async ({
  page,
}) => {
  await page.clock.install();
  await fakeStripe(page);
  const gw = await fakeServices(page, { ...PAY, [SESSION]: err("LINK_EXPIRED", 410) });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  const button = page.getByRole("button", { name: "Pay $40.69" });
  await expect(button).toBeVisible();
  await cloudflare.does("ask");
  await button.click();
  await expect(page.getByText(t.checkAsk)).toBeVisible();
  // Far past the wait for silence: the person has their time.
  await page.clock.fastForward(80_000);
  await expect(cloudflare.box).toBeVisible();
  await page.clock.fastForward(11_000);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.uncheckedTitle);
  await expect(page.getByText(t.uncheckedBody)).toBeVisible();
  await expect(page.getByText(t.checkSilentBody)).toHaveCount(0);
  await expect(page.getByText(t.checkAsk)).toHaveCount(0);
  await expect(cloudflare.box).toHaveCount(0);
  await shot(page, "pay-not-ticked-en");
  await expectAccessible(page);
  expect(gw.calls.filter((c) => c.path === SESSION)).toEqual([]);
  await page.getByRole("button", { name: t.tryAgain }).click();
  await expectAsked(page, page.getByText(t.checkAsk, { exact: true }), cloudflare.box);
  await cloudflare.box.click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.expiredTitle);
  expect(gw.calls.filter((c) => c.path === SESSION)).toHaveLength(1);
});

test("while a payment is being confirmed, a status check that needs a tick says so", async ({
  page,
}) => {
  await page.clock.install();
  const gw = await fakeServices(page, { ...PAY, [SESSION]: err("CONFLICT", 409) });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Pay $40.69" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payConfirmingTitle);
  await cloudflare.does("ask");
  const status = () => gw.calls.filter((c) => c.path.endsWith("getStatus")).length;
  const before = status();
  await page.clock.fastForward(3_000);
  await expectAsked(page, page.getByText(t.checkAsk, { exact: true }), cloudflare.box);
  await shot(page, "pay-confirming-asked-en");
  // The page's minute is 20 looks, not a clock: a slow tick uses up one of them.
  await page.clock.fastForward(85_000);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payConfirmingTitle);
  await cloudflare.does("pass");
  await cloudflare.box.click();
  await expect.poll(status).toBe(before + 1);
  await page.clock.fastForward(3_000);
  await expect.poll(status).toBe(before + 2);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payConfirmingTitle);
});

/** A pay link whose card Stripe has just authorised: the page asks for the order until it is confirmed. */
async function toConfirming(page: Page) {
  await page.clock.install();
  await page.addInitScript(() => {
    Object.assign(window, { __stripePays: true });
  });
  await fakeStripe(page);
  const gw = await fakeServices(page, {
    ...PAY,
    [SESSION]: {
      body: {
        ...{ clientSecret: "pi_e2e_secret_e2e", amountCents: 4069 },
        expiresAt: "2099-12-05T23:00:00Z",
      },
    },
  });
  const cloudflare = await fakeTurnstile(page, "pass");
  await page.goto(PAGE);
  await page.getByRole("button", { name: "Pay $40.69" }).click();
  await expect(page.getByText("Card form stand-in")).toBeVisible();
  await page.clock.runFor(100);
  await page.getByRole("button", { name: "Pay $40.69" }).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.payConfirmingTitle);
  return {
    cloudflare,
    looks: () => gw.calls.filter((c) => c.path.endsWith("getStatus")).length,
  };
}

test("after paying, two looks in a row nobody ticks end the wait on Almost done", async ({
  page,
}) => {
  const { cloudflare, looks } = await toConfirming(page);
  const heading = page.getByRole("heading", { level: 1 });
  const asked = looks();
  await cloudflare.does("ask");
  await page.clock.fastForward(3_000);
  await expect(cloudflare.box).toBeVisible();
  await page.clock.fastForward(91_000);
  await expect(cloudflare.box).toHaveCount(0);
  await expect(heading).toHaveText(t.payConfirmingTitle);
  await page.clock.fastForward(3_000);
  await expect(cloudflare.box).toBeVisible();
  await page.clock.fastForward(91_000);
  await expect(heading).toHaveText(t.payPendingTitle);
  await expect(page.getByText(t.payPendingBody)).toBeVisible();
  await expect(cloudflare.box).toHaveCount(0);
  expect(looks()).toBe(asked);
});

test("after paying, a look that went through starts that count again", async ({ page }) => {
  const { cloudflare, looks } = await toConfirming(page);
  const heading = page.getByRole("heading", { level: 1 });
  const checked = await cloudflare.checks();
  for (const [n, does] of (["silent", "pass", "silent"] as const).entries()) {
    await cloudflare.does(does);
    const before = looks();
    await page.clock.fastForward(3_000);
    await expect.poll(() => cloudflare.checks()).toBe(checked + n + 1);
    if (does === "silent") await page.clock.fastForward(21_000);
    else {
      await page.clock.runFor(300);
      await expect.poll(looks).toBe(before + 1);
    }
    await expect(heading).toHaveText(t.payConfirmingTitle);
  }
  await page.clock.fastForward(3_000);
  await expect.poll(() => cloudflare.checks()).toBe(checked + 4);
  await page.clock.fastForward(21_000);
  await expect(heading).toHaveText(t.payPendingTitle);
});
