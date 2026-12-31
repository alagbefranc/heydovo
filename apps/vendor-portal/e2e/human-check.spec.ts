import { type Page, type Route, expect, test } from "@playwright/test";

import { type Lang, MESSAGES } from "../src/lib/i18n";
import { fakeStore } from "./fake-store";
import { fakeTurnstile } from "./fake-turnstile";
import { expectAccessible, expectNoBlue, expectNoCspViolations, pick, watchCsp } from "./helpers";

/**
 * "Are you a person?" (D-260): what the three forms that run Turnstile show when Cloudflare wants
 * a tick, when nothing answers, and when its script never comes. The owner's sign-in only "kept
 * loading": the box stood under a spinning button with nothing that said to tick it.
 * Cloudflare is stood in for (fake-turnstile.ts), because its real box cannot be made to ask, or to
 * go silent, on demand; e2e-real/ runs the real one with Cloudflare's always-pass test key.
 */

/** With `E2E_SHOTS_DIR`: pictures for the design review, never committed. */
const dir = process.env["E2E_SHOTS_DIR"];
const shot = async (page: Page, name: string): Promise<void> => {
  if (dir === undefined) return;
  // Settled, but for a spinner, which never is.
  await page.waitForFunction(() =>
    document
      .getAnimations()
      .every((a) => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
  );
  const project = test.info().project.name;
  await page.screenshot({ path: `${dir}/human-${name}-${project}.png` });
};

interface Form {
  name: string;
  /** Fills the form up to the press that runs the check. */
  open: (page: Page, lang: Lang) => Promise<void>;
  button: "signInButton" | "createAccountButton" | "next";
  line: "askSignIn" | "askSignUp" | "askApply";
  error: "errCaptcha" | "errCaptchaSignUp" | "errApplyCaptcha";
  /** The one call the form makes, and the token in it. */
  path: string;
  token: (route: Route) => unknown;
}

const EMAIL = "owner@corner-market.example";
const bodyToken = (route: Route): unknown =>
  (route.request().postDataJSON() as { turnstileToken?: unknown }).turnstileToken;

const passwordStep = (path: "sign-in" | "sign-up") => async (page: Page, lang: Lang) => {
  const t = MESSAGES[lang];
  await page.goto(`/${lang}/${path}`);
  await page.getByLabel(t.emailLabel).fill(EMAIL);
  await page.getByRole("button", { name: t.continueButton }).click();
  await page.getByLabel(t.passwordLabel, { exact: true }).fill("a-long-made-up-password");
};

const FORMS: readonly Form[] = [
  {
    ...{ name: "sign-in", open: passwordStep("sign-in"), button: "signInButton" },
    ...{ line: "askSignIn", error: "errCaptcha", path: "/auth/sign-in", token: bodyToken },
  },
  {
    ...{ name: "sign-up", open: passwordStep("sign-up"), button: "createAccountButton" },
    ...{ line: "askSignUp", error: "errCaptchaSignUp", path: "/auth/sign-up", token: bodyToken },
  },
  {
    name: "business",
    open: async (page, lang) => {
      const t = MESSAGES[lang];
      const next = page.getByRole("button", { name: t.next });
      await fakeStore(page.context());
      await page.goto(`/${lang}/setup/business`);
      await page.getByRole("button", { name: t.group_grocer }).click();
      await next.click();
      await page.getByLabel(t.displayNameLabel).fill("Corner Market");
      await page.getByLabel(t.legalNameLabel).fill("Corner Market Inc.");
      await next.click();
      await page.getByLabel(t.line1Label).fill("12 Main St");
      await page.getByLabel(t.cityLabel).fill("Winnipeg");
      await page.getByLabel(t.postalCodeLabel).fill("R3C 1A1");
      await pick(page.getByRole("combobox", { name: t.provinceLabel }), t.prov_MB);
    },
    ...{ button: "next", line: "askApply", error: "errApplyCaptcha" },
    path: "/api/vendor-service/apply",
    token: (route) => route.request().headers()["x-turnstile-token"],
  },
];

/** The form's own call, held until `answer`: its tokens show whether, and how often, it was made. */
async function held(page: Page, form: Form) {
  const tokens: unknown[] = [];
  let answer = (): void => undefined;
  const answered = new Promise<void>((resolve) => (answer = resolve));
  await page.route(`**${form.path}`, async (route) => {
    tokens.push(form.token(route));
    await answered;
    await route.fulfill({ status: 429, json: { error: { code: "RATE_LIMITED" } } });
  });
  return { tokens, answer };
}

/** Words on the page itself: Astryx also says an error in a live region outside `main`. */
const inPage = (page: Page, words: string, exact = false) =>
  page.getByRole("main").getByText(words, { exact });

/** Whole inside what the person can see. */
async function expectSeen(page: Page, what: ReturnType<Page["getByText"]>): Promise<void> {
  const height = page.viewportSize()?.height ?? 0;
  await expect(what).toBeVisible();
  const place = await what.boundingBox();
  expect(place?.y ?? -1).toBeGreaterThanOrEqual(0);
  expect((place?.y ?? 0) + (place?.height ?? 0)).toBeLessThanOrEqual(height);
}

for (const lang of ["en", "fr"] as const) {
  const t = MESSAGES[lang];

  for (const form of FORMS) {
    test(`${form.name}: a box to tick is said, shown and waited for (${lang})`, async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      await form.open(page, lang);
      const cloudflare = await fakeTurnstile(page, "ask");
      const call = await held(page, form);
      const button = page.getByRole("button", { name: t[form.button] });
      // What a phone's keyboard leaves of the page.
      await page.setViewportSize({ width: page.viewportSize()?.width ?? 390, height: 420 });
      await button.scrollIntoViewIfNeeded();
      const placeOf = () =>
        button.evaluate((el) => Math.round(el.getBoundingClientRect().y + window.scrollY));
      const before = await placeOf();
      // Every word a screen reader is given in passing, as it comes.
      await page.evaluate(() => {
        const said: string[] = [];
        Object.assign(window, { __said: said });
        const seen = new MutationObserver(() => {
          for (const el of Array.from(document.querySelectorAll('[role="status"]')))
            if (el.textContent !== "") said.push(el.textContent);
        });
        for (const el of Array.from(document.querySelectorAll('[role="status"]')))
          seen.observe(el, { childList: true, characterData: true, subtree: true });
      });
      await button.click();

      const line = page.getByText(t[form.line], { exact: true });
      await expectSeen(page, line);
      await expectSeen(page, cloudflare.box);
      // Said once, as a status: its live region stood there before the words came.
      await expect(page.getByRole("status").filter({ hasText: t[form.line] })).toHaveCount(1);
      const said = await page.evaluate(() => (window as { __said?: string[] }).__said ?? []);
      expect(said.filter((words) => words === t[form.line])).toHaveLength(1);
      // The line right above the box.
      const [l, b] = [await line.boundingBox(), await cloudflare.box.boundingBox()];
      expect((b?.y ?? 0) - ((l?.y ?? 0) + (l?.height ?? 0))).toBeGreaterThanOrEqual(0);
      expect((b?.y ?? 0) - ((l?.y ?? 0) + (l?.height ?? 0))).toBeLessThanOrEqual(24);
      // The page waits for the person now, and looks it: no spinner, and no second check.
      await expect(button).not.toHaveAttribute("aria-busy", "true");
      await expect(button).toBeDisabled();
      expect(await placeOf()).toBe(before);
      // Out of the field, so a phone puts its keyboard away, and right before the box.
      expect(await page.evaluate(() => document.activeElement?.className)).toBe("vp-check");
      await button.click({ force: true });
      await page.keyboard.press("Enter");
      expect(await cloudflare.checks()).toBe(1);
      expect(call.tokens).toEqual([]);
      await shot(page, `${form.name}-asked-small-${lang}`);
      await expectAccessible(page);
      await expectNoBlue(page);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
        page.viewportSize()?.width ?? 0,
      );

      // Ticked: it goes on by itself, the spinner back, with the token the tick gave.
      await cloudflare.box.click();
      await expect(button).toHaveAttribute("aria-busy", "true");
      await expect(line).toHaveCount(0);
      await expect(cloudflare.box).not.toBeInViewport();
      await expect.poll(() => call.tokens).toEqual(["token-1"]);
      expect(await placeOf()).toBe(before);
      await shot(page, `${form.name}-ticked-small-${lang}`);
      call.answer();
      await expect(inPage(page, t.errRateLimited)).toBeVisible();
      await expectNoCspViolations(page, csp);
    });

    test(`${form.name}: the box at the page's own size (${lang})`, async ({ page }) => {
      await form.open(page, lang);
      const cloudflare = await fakeTurnstile(page, "ask");
      const button = page.getByRole("button", { name: t[form.button] });
      await button.scrollIntoViewIfNeeded();
      const scrolled = () => page.evaluate(() => window.scrollY);
      const [before, place] = [await scrolled(), await button.boundingBox()];
      await button.click();
      await expectSeen(page, page.getByText(t[form.line], { exact: true }));
      await expectSeen(page, cloudflare.box);
      // Cloudflare's usual box, which fits here.
      expect((await cloudflare.box.boundingBox())?.width).toBe(300);
      // Room for the box already: the page does not move under the pointer.
      const room = (page.viewportSize()?.height ?? 0) - (place?.y ?? 0) - (place?.height ?? 0);
      if (room > 220) expect(await scrolled()).toBe(before);
      await shot(page, `${form.name}-asked-${lang}`);
    });

    // 320 px is the narrowest phone; 195 px is a 390 px one at 200 % zoom.
    for (const width of [320, 195]) {
      test(`${form.name}: the whole box fits a page ${String(width)} px wide (${lang})`, async ({
        page,
      }) => {
        await form.open(page, lang);
        const cloudflare = await fakeTurnstile(page, "ask");
        const call = await held(page, form);
        await page.setViewportSize({ width, height: 640 });
        await page.getByRole("button", { name: t[form.button] }).click();
        await expectSeen(page, page.getByText(t[form.line], { exact: true }));
        await expectSeen(page, cloudflare.box);
        const [box, column] = [
          await cloudflare.box.boundingBox(),
          await page.locator(".vp-turnstile").boundingBox(),
        ];
        expect(box?.x ?? -1).toBeGreaterThanOrEqual(column?.x ?? 0);
        expect((box?.x ?? 0) + (box?.width ?? width)).toBeLessThanOrEqual(
          (column?.x ?? 0) + (column?.width ?? 0),
        );
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
          width,
        );
        await shot(page, `${form.name}-asked-${String(width)}-${lang}`);
        await expectAccessible(page);
        await cloudflare.box.click();
        await expect.poll(() => call.tokens).toEqual(["token-1"]);
        call.answer();
      });
    }

    test(`${form.name}: by keyboard, the box is one Tab away and the button waits (${lang})`, async ({
      page,
    }) => {
      await form.open(page, lang);
      const cloudflare = await fakeTurnstile(page, "ask");
      const call = await held(page, form);
      const button = page.getByRole("button", { name: t[form.button] });
      await button.focus();
      await page.keyboard.press("Enter");
      await expect(page.getByText(t[form.line], { exact: true })).toBeVisible();
      await page.keyboard.press("Tab");
      await expect(cloudflare.box).toBeFocused();
      await page.keyboard.press("Space");
      await expect.poll(() => call.tokens).toEqual(["token-1"]);
      await expect(button).toBeFocused();
      call.answer();
      await expect(inPage(page, t.errRateLimited)).toBeVisible();
    });

    test(`${form.name}: the focus is with the box as the line is drawn (${lang})`, async ({
      page,
    }) => {
      await form.open(page, lang);
      const cloudflare = await fakeTurnstile(page, "ask");
      // Seen before the browser does anything else: a quick Tab must not go past the box.
      await page.evaluate(() => {
        const seen: (string | undefined)[] = [];
        Object.assign(window, { __focus: seen });
        new MutationObserver(() => {
          seen.push(document.activeElement?.className);
        }).observe(document, { attributeFilter: ["data-asked"], subtree: true });
      });
      const button = page.getByRole("button", { name: t[form.button] });
      await button.press("Enter");
      await expect(cloudflare.box).toBeVisible();
      expect(
        await page.evaluate(() => (window as { __focus?: (string | undefined)[] }).__focus),
      ).toEqual(["vp-check"]);
    });

    test(`${form.name}: silence ends in 20 seconds, and the next press starts afresh (${lang})`, async ({
      page,
    }) => {
      const csp = await watchCsp(page);
      await page.clock.install();
      await form.open(page, lang);
      const cloudflare = await fakeTurnstile(page, "silent");
      const call = await held(page, form);
      const button = page.getByRole("button", { name: t[form.button] });
      await button.click();
      await expect.poll(() => cloudflare.checks()).toBe(1);
      await page.clock.fastForward(17_000);
      await expect(button).toHaveAttribute("aria-busy", "true");
      await page.clock.fastForward(4_000);
      await expect(inPage(page, t[form.error])).toBeVisible();
      await expect(inPage(page, t.errCaptchaSilent)).toBeVisible();
      await expect(button).toBeEnabled();
      await shot(page, `${form.name}-silent-${lang}`);
      await expectAccessible(page);
      expect(call.tokens).toEqual([]);

      // Nothing to type again: what was filled in is still there.
      await cloudflare.does("pass");
      await button.click();
      await expect.poll(() => call.tokens).toEqual(["token-2"]);
      await expect(inPage(page, t.errCaptchaSilent)).toHaveCount(0);
      // Let through unseen, nobody is told anything.
      await expect(page.getByText(t[form.line])).toHaveCount(0);
      await expectNoCspViolations(page, csp);
    });
  }

  test(`sign-up: a new code asks for its own tick (${lang})`, async ({ page }) => {
    const signUp = FORMS[1];
    if (signUp === undefined) return;
    await signUp.open(page, lang);
    const cloudflare = await fakeTurnstile(page, "pass");
    const tokens: unknown[] = [];
    await page.route("**/auth/sign-up**", async (route) => {
      tokens.push(bodyToken(route));
      await route.fulfill({ json: { ok: true } });
    });
    await page.getByRole("button", { name: t.createAccountButton }).click();
    await expect(page.getByRole("heading", { level: 1 })).toHaveText(t.emailCodeTitle);
    await cloudflare.does("ask");
    await page.getByRole("button", { name: t.resendCode }).click();
    await expectSeen(page, page.getByText(t.askResend, { exact: true }));
    await expect(page.getByText(t.askSignUp)).toHaveCount(0);
    await expect(page.getByRole("button", { name: t.verifyEmailButton })).toBeDisabled();
    await expect(page.locator('button[aria-busy="true"]')).toHaveCount(0);
    await shot(page, `resend-asked-${lang}`);
    await expectAccessible(page);
    await cloudflare.box.click();
    await expect(page.getByText(t.resendDone)).toBeVisible();
    expect(tokens).toEqual(["token-1", "token-2"]);
    await shot(page, `resend-done-${lang}`);
  });
}

test("a script that never comes is given up on in 20 seconds and fetched again", async ({
  page,
}) => {
  const t = MESSAGES.en;
  const signIn = FORMS[0];
  if (signIn === undefined) return;
  await page.clock.install();
  await signIn.open(page, "en");
  const cloudflare = await fakeTurnstile(page, "pass");
  cloudflare.script = "never";
  const call = await held(page, signIn);
  const button = page.getByRole("button", { name: t.signInButton });
  await button.click();
  await expect.poll(() => cloudflare.fetched).toBe(1);
  await expect(button).toHaveAttribute("aria-busy", "true");
  await page.clock.fastForward(21_000);
  await expect(inPage(page, t.errCaptchaSilent)).toBeVisible();
  expect(call.tokens).toEqual([]);
  // A blocker refuses it at once: said at once.
  cloudflare.script = "refused";
  await button.click();
  await expect.poll(() => cloudflare.fetched).toBe(2);
  await expect(inPage(page, t.errCaptchaSilent)).toBeVisible();
  // The blocker is off: the same button works, with no reload.
  cloudflare.script = "comes";
  await button.click();
  await expect.poll(() => call.tokens).toEqual(["token-1"]);
  expect(cloudflare.fetched).toBe(3);
});

test("a box nobody ticks ends in today's line, with no blocker blamed", async ({ page }) => {
  const t = MESSAGES.en;
  const signIn = FORMS[0];
  if (signIn === undefined) return;
  await page.clock.install();
  await signIn.open(page, "en");
  const cloudflare = await fakeTurnstile(page, "ask");
  const button = page.getByRole("button", { name: t.signInButton });
  await button.click();
  await expect(page.getByText(t.askSignIn)).toBeVisible();
  // Far past the wait for silence: the person has their time.
  await page.clock.fastForward(80_000);
  await expect(cloudflare.box).toBeVisible();
  await page.clock.fastForward(11_000);
  await expect(inPage(page, t.errCaptcha, true)).toBeVisible();
  await expect(page.getByText(t.askSignIn)).toHaveCount(0);
  await expect(inPage(page, t.errCaptchaSilent)).toHaveCount(0);
  await expect(cloudflare.box).toHaveCount(0);
  await expect(button).toBeEnabled();
});

/** A phone that slept: its clock went on and the page's timers stood still. */
const sleeps = async (page: Page, ms: number): Promise<void> => {
  await page.clock.setSystemTime((await page.evaluate(() => Date.now())) + ms);
};

for (const form of FORMS) {
  test(`${form.name}: a phone that slept an hour over the box sends nothing, ticked or not`, async ({
    page,
  }) => {
    const t = MESSAGES.en;
    await page.clock.install();
    await form.open(page, "en");
    const cloudflare = await fakeTurnstile(page, "ask");
    const call = await held(page, form);
    const button = page.getByRole("button", { name: t[form.button] });
    const wakes = (): Promise<boolean> =>
      page.evaluate(() => document.dispatchEvent(new Event("visibilitychange", { bubbles: true })));
    for (const ends of ["looked at again", "ticked"] as const) {
      await button.click();
      await expect(page.getByText(t[form.line], { exact: true })).toBeVisible();
      // Away for a minute, and back: still theirs to tick.
      await sleeps(page, 60_000);
      await wakes();
      await expect(cloudflare.box).toBeVisible();
      await sleeps(page, 3_600_000);
      if (ends === "ticked") await cloudflare.box.click();
      else await wakes();
      // No box is left that no longer works: the form says so and can be pressed again.
      await expect(cloudflare.box).toHaveCount(0);
      await expect(inPage(page, t[form.error], true)).toBeVisible();
      await expect(inPage(page, t.errCaptchaSilent)).toHaveCount(0);
      await expect(button).toBeEnabled();
      expect(call.tokens).toEqual([]);
    }
    // Nothing to type again.
    await cloudflare.does("pass");
    await button.click();
    await expect.poll(() => call.tokens).toEqual(["token-3"]);
  });
}
