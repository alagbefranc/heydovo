import { type Page, type Route, expect, test } from "@playwright/test";

import { signInError } from "../src/lib/refusals";
import { WORDS } from "../src/lib/words";
import { COOKIES } from "../src/worker/session";
import { token } from "../test/tokens";
import { EMAIL, answerCalls, asCookies } from "./browser";
import { fakeTurnstile } from "./fake-turnstile";
import {
  expectAccessible,
  expectErrorUnder,
  expectFits,
  expectNoBlue,
  expectNoCspViolations,
  inPage,
  shot,
  watchCsp,
} from "./helpers";

/**
 * The sign-in screens without a backend: what each asks, what it sends, and what it says to each
 * answer. The answers are the Worker's own, made up here; the real ones are in e2e-real/.
 */

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

const code = (page: Page) => page.getByLabel(WORDS.codeLabel);

async function toPassword(page: Page): Promise<void> {
  await page.goto("/sign-in");
  await page.getByLabel(WORDS.emailLabel).fill(EMAIL);
  await button(page, WORDS.continue).click();
  await expect(page.getByLabel(WORDS.passwordLabel)).toBeFocused();
}

/** The route's answers in turn; the last one stays. What was sent is kept. */
async function answers(page: Page, path: string, ...list: ((route: Route) => Promise<void>)[]) {
  const sent: unknown[] = [];
  await page.route(`**${path}`, async (route) => {
    const answer = list[Math.min(sent.length, list.length - 1)];
    sent.push(route.request().postDataJSON());
    await answer?.(route);
  });
  return sent;
}
const no = (status: number, name: string) => (route: Route) =>
  route.fulfill({ status, json: { error: { code: name, message: "x", requestId: "r-1" } } });
const yes = (json: object) => (route: Route) => route.fulfill({ json });

/** A browser half-way: `name`'s cookie, with a made-up one-step token. */
const step = (page: Page, name: string) =>
  page.context().addCookies(
    asCookies({
      [name]: Buffer.from(
        JSON.stringify({ a: token("aal1", "s-1"), r: "rt", f: "factor-1" }),
      ).toString("base64url"),
    }),
  );

test("the email is asked for first, and nothing is sent for it", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", (r) => {
    if (r.method() !== "GET") calls.push(r.url());
  });
  await page.goto("/sign-in");
  const email = page.getByLabel(WORDS.emailLabel);
  await expect(page.getByLabel(WORDS.passwordLabel)).toHaveCount(0);
  await button(page, WORDS.continue).click();
  await expectErrorUnder(email, inPage(page, WORDS.noEmail));
  await expect(email).toBeFocused();
  await email.fill("ada-at-heydovo");
  await email.press("Enter");
  await expectErrorUnder(email, inPage(page, WORDS.badEmail));
  await expectAccessible(page);
  await shot(page, "03-email-malformed");
  await email.fill(EMAIL);
  await email.press("Enter");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.passwordTitle);
  expect(calls).toEqual([]);
  expect(page.url()).not.toContain("ada");
});

test("the password: its own step, never in the page's markup, and a way back", async ({ page }) => {
  const csp = await watchCsp(page);
  await toPassword(page);
  const password = page.getByLabel(WORDS.passwordLabel);
  await expect(password).toHaveAttribute("type", "password");
  await expect(page.getByText(EMAIL, { exact: true })).toBeVisible();
  await button(page, WORDS.signIn).click();
  await expectErrorUnder(password, inPage(page, WORDS.noPassword));
  await password.fill("not-a-real-password");
  expect(await page.locator("[value='not-a-real-password']").count()).toBe(0);
  await expectAccessible(page);
  await expectNoBlue(page);
  await shot(page, "04-password");
  await button(page, WORDS.changeLabel).click();
  await expect(page.getByLabel(WORDS.emailLabel)).toHaveValue(EMAIL);
  await expect(page.getByLabel(WORDS.emailLabel)).toBeFocused();
  await expectNoCspViolations(page, csp);
});

test("each refusal of the password says its own reason, and the password is gone", async ({
  page,
}) => {
  const refusals: [number, string][] = [
    [401, "INVALID_CREDENTIALS"],
    [403, "TWO_FACTOR_REQUIRED"],
    [429, "RATE_LIMITED"],
    [503, "UNAVAILABLE"],
  ];
  await fakeTurnstile(page, "pass");
  const sent = await answers(page, "/auth/sign-in", ...refusals.map((r) => no(...r)));
  await toPassword(page);
  const password = page.getByLabel(WORDS.passwordLabel);
  for (const [, name] of refusals) {
    await password.fill("a-long-made-up-password");
    await button(page, WORDS.signIn).click();
    await expectErrorUnder(password, inPage(page, signInError(name)));
    await expect(password).toHaveValue("");
    await expect(password).toBeFocused();
    if (name === "INVALID_CREDENTIALS") {
      await expectAccessible(page);
      await expectNoBlue(page);
      await shot(page, "05-password-wrong");
    }
  }
  expect(sent[0]).toEqual({
    ...{ email: EMAIL, password: "a-long-made-up-password", turnstileToken: "token-1" },
  });
});

test("the right password goes to the code, or to the first authenticator", async ({ page }) => {
  await fakeTurnstile(page, "pass");
  for (const [next, path, cookie] of [
    ["code", "/sign-in/code", COOKIES.pending],
    ["enrol", "/sign-in/authenticator", COOKIES.enrol],
  ] as const) {
    await page.context().clearCookies();
    await page.unroute("**/auth/sign-in");
    await toPassword(page);
    await step(page, cookie);
    await answers(page, "/auth/sign-in", yes({ next }));
    await page.route("**/auth/enrol/start", yes({ secret: "x", uri: "x", qr: "" }));
    await page.getByLabel(WORDS.passwordLabel).fill("a-long-made-up-password");
    await button(page, WORDS.signIn).click();
    await expect(page).toHaveURL(new RegExp(`${path}$`));
  }
});

test("when Cloudflare asks for a tick, the page says so and waits", async ({ page }) => {
  const cloudflare = await fakeTurnstile(page, "ask");
  const sent = await answers(page, "/auth/sign-in", no(429, "RATE_LIMITED"));
  await toPassword(page);
  await page.getByLabel(WORDS.passwordLabel).fill("a-long-made-up-password");
  await button(page, WORDS.signIn).click();
  await expect(page.getByText(WORDS.tick, { exact: true })).toBeVisible();
  await expect(cloudflare.box).toBeVisible();
  await expect(button(page, WORDS.signIn)).toBeDisabled();
  await expect(button(page, WORDS.signIn)).not.toHaveAttribute("aria-busy", "true");
  expect(sent).toEqual([]);
  await expectAccessible(page);
  await shot(page, "06-human-check");
  await cloudflare.box.click();
  await expect(inPage(page, signInError("RATE_LIMITED"))).toBeVisible();
  expect(sent).toHaveLength(1);
});

test("a check that never answers ends, and the password is still there", async ({ page }) => {
  await page.clock.install();
  await fakeTurnstile(page, "silent");
  await toPassword(page);
  const password = page.getByLabel(WORDS.passwordLabel);
  await password.fill("a-long-made-up-password");
  await button(page, WORDS.signIn).click();
  await expect(button(page, WORDS.signIn)).toHaveAttribute("aria-busy", "true");
  await page.clock.runFor(45_000);
  await expect(page.getByRole("main").getByText(WORDS.silent)).toBeVisible();
  await expect(password).toHaveValue("a-long-made-up-password");
  await expectAccessible(page);
});

test("the code: sent at six digits, each refusal in its own words", async ({ page }) => {
  const csp = await watchCsp(page);
  await step(page, COOKIES.pending);
  const sent = await answers(
    page,
    "/auth/verify",
    no(401, "CODE_INVALID"),
    no(503, "UNAVAILABLE"),
    yes({ ok: true }),
  );
  await page.goto("/sign-in/code");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.codeTitle);
  await expect(code(page)).toBeFocused();
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectFits(page);
  await shot(page, "07-code");
  await button(page, WORDS.verify).click();
  await expectErrorUnder(code(page), inPage(page, WORDS.badCode));
  expect(sent).toEqual([]);
  await code(page).pressSequentially("111111");
  await expectErrorUnder(code(page), inPage(page, signInError("CODE_INVALID")));
  await expect(code(page)).toHaveValue("");
  await expectAccessible(page);
  await shot(page, "08-code-wrong");
  await code(page).pressSequentially("222222");
  await expect(inPage(page, signInError("UNAVAILABLE"))).toBeVisible();
  expect(sent).toEqual([{ code: "111111" }, { code: "222222" }]);
  await expectNoCspViolations(page, csp);
  await code(page).pressSequentially("333333");
  await expect(page).toHaveURL(/\/sign-in\/?$|:\d+\/$/);
});

test("too many wrong codes: back to the start, which says so", async ({ page }) => {
  const csp = await watchCsp(page);
  await step(page, COOKIES.pending);
  await page.goto("/sign-in/code");
  // The Worker's answer: the step's cookie gone, and the word for the sign-in page.
  await page.route("**/auth/verify", async (route) => {
    await page.context().clearCookies();
    await page.context().addCookies(asCookies({ [COOKIES.said]: "codes" }));
    await no(429, "TOO_MANY_CODES")(route);
  });
  await code(page).pressSequentially("111111");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.lockedTitle);
  await expect(page.getByLabel(WORDS.emailLabel)).toHaveCount(0);
  await expectAccessible(page);
  await expectNoBlue(page);
  await shot(page, "09-too-many-codes");
  await button(page, WORDS.startAgain).click();
  await expect(page.getByLabel(WORDS.emailLabel)).toBeFocused();
  await expectNoCspViolations(page, csp);
});

test("another account: only once the Worker has dropped this one", async ({ page }) => {
  await step(page, COOKIES.pending);
  const calls = await answerCalls(page.context(), { signOut: (route) => route.abort() });
  await page.goto("/sign-in/code");
  await button(page, WORDS.otherAccount).click();
  await expect(page.getByRole("alert").getByText(WORDS.notCancelled)).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in\/code$/);
  await expectAccessible(page);
  await shot(page, "10-not-cancelled");
  calls.signOut = async (route) => {
    await page.context().clearCookies();
    await route.fulfill({ json: { signedOut: true, everywhere: true } });
  };
  await button(page, WORDS.otherAccount).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  expect(calls.sent).toEqual(["sign-out cancel", "sign-out cancel"]);
});

/** As long as Supabase's, and plainly nobody's. */
const MADE_UP = "ABCDEFGH".repeat(4);
const setup = {
  secret: MADE_UP,
  uri: `otpauth://totp/Hey%20Dovo%20staff:ada?secret=${MADE_UP}`,
  qr: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 4 4"><path d="M0 0h2v2H0z"/></svg>',
};

test("the first authenticator: the key asked for once, then its first code", async ({ page }) => {
  const csp = await watchCsp(page);
  await step(page, COOKIES.enrol);
  const started = await answers(page, "/auth/enrol/start", yes(setup));
  const sent = await answers(page, "/auth/enrol/verify", no(401, "CODE_INVALID"));
  await page.goto("/sign-in/authenticator");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.enrolTitle);
  await expect(page.getByAltText(WORDS.enrolQrAlt)).toBeVisible();
  await expect(page.getByTestId("ap-secret")).toHaveText(MADE_UP.replace(/(.{4})(?=.)/g, "$1 "));
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectFits(page);
  await shot(page, "11-authenticator");
  const first = page.getByLabel(WORDS.enrolCode);
  await first.fill("123456");
  await expectErrorUnder(first, inPage(page, WORDS.enrolBadCode));
  await expect(page.getByTestId("ap-secret")).toBeVisible();
  expect(started).toHaveLength(1);
  expect(sent).toEqual([{ code: "123456" }]);
  await expectNoCspViolations(page, csp);
});

test("a key that never came can be asked for again; a step that is over starts again", async ({
  page,
}) => {
  await step(page, COOKIES.enrol);
  await answers(page, "/auth/enrol/start", no(503, "UNAVAILABLE"), no(401, "SESSION_INVALID"));
  await page.goto("/sign-in/authenticator");
  await expect(page.getByRole("alert").getByText(signInError("UNAVAILABLE"))).toBeVisible();
  await expectAccessible(page);
  await page.context().clearCookies();
  await button(page, WORDS.tryAgain).click();
  await expect(page).toHaveURL(/\/sign-in$/);
});
