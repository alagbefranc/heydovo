import { type Page, expect, test } from "@playwright/test";

import { checkRefusal } from "../src/lib/refusals";
import { WORDS } from "../src/lib/words";
import { STATUS } from "../src/worker/http";
import { EMAIL, letIn, refused, signedIn } from "./browser";
import {
  expectAccessible,
  expectFits,
  expectNoBlue,
  expectNoCspViolations,
  shot,
  watchCsp,
} from "./helpers";

/**
 * The signed-in portal without a backend: the shell, each refusal, signing out and the 30 minutes.
 * The Worker's answers are made up (e2e/browser.ts); the clock is Playwright's.
 */

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const alert = (page: Page) => page.getByRole("alert");
const isPhone = (page: Page): boolean => (page.viewportSize()?.width ?? 0) < 768;

/** Sign out as the person finds it: in the menu, which on a phone is behind More. */
async function signOut(page: Page): Promise<void> {
  if (isPhone(page)) await button(page, WORDS.more).click();
  await button(page, WORDS.signOut).click();
}

test("Home: who is signed in, a menu with only what opens, and an honest empty page", async ({
  page,
}) => {
  const csp = await watchCsp(page);
  await signedIn(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.home);
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(WORDS.emptyTitle);
  await expect(page.getByText(EMAIL, { exact: true }).filter({ visible: true })).toHaveCount(1);
  await expectAccessible(page);
  await expectNoBlue(page);
  await expectFits(page);
  await shot(page, "12-home");
  if (isPhone(page)) {
    await button(page, WORDS.more).click();
    await expect(button(page, WORDS.signOut)).toBeVisible();
    await expectAccessible(page);
    await shot(page, "13-menu");
  }
  const links = page.getByRole("navigation").getByRole("link").filter({ visible: true });
  // The wordmark and Home both open Home: no item for a page that is not there.
  for (const link of await links.all()) await expect(link).toHaveAttribute("href", "/");
  await expect(page.locator('nav [aria-disabled="true"], nav [disabled]')).toHaveCount(0);
  await expectNoCspViolations(page, csp);
});

test("nothing of the page or the person shows before the gateway has let them in", async ({
  page,
}) => {
  let answer = (): void => undefined;
  const held = new Promise<void>((resolve) => (answer = resolve));
  const calls = await signedIn(page, {
    session: async (route) => {
      await held;
      await letIn(route);
    },
  });
  await page.goto("/");
  await expect(page.getByText(WORDS.checking)).toBeVisible();
  await expect(page.getByText(WORDS.emptyTitle)).toHaveCount(0);
  await expect(page.getByText(EMAIL)).toHaveCount(0);
  await expect(button(page, WORDS.signOut).filter({ visible: true })).toHaveCount(1);
  await expectAccessible(page);
  await shot(page, "15-checking");
  answer();
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(WORDS.emptyTitle);
  expect(calls.sent).toEqual(["session"]);
});

test("each refusal of the staff check has its own words, its id, and what can help", async ({
  page,
}) => {
  test.slow();
  const calls = await signedIn(page);
  // SESSION_INVALID leaves the page (below); the rest stay on it.
  const codes = Object.keys(STATUS).filter(
    (code) => checkRefusal(code).title !== checkRefusal("?").title && code !== "SESSION_INVALID",
  );
  expect(codes.length).toBeGreaterThanOrEqual(11);
  for (const code of codes) {
    const { title, body, way } = checkRefusal(code);
    calls.session = refused(STATUS[code as keyof typeof STATUS], code, `ref-${code.length}`);
    await page.goto("/");
    const main = page.getByRole("main");
    await expect(main.getByRole("heading", { level: 1 }), code).toHaveText(title);
    await expect(main.getByText(body, { exact: true })).toBeVisible();
    await expect(main.getByText(`ref-${String(code.length)}`)).toBeVisible();
    const label = { again: WORDS.tryAgain, reload: WORDS.reload, out: WORDS.signOut }[way];
    await expect(main.getByRole("button", { name: label }).first()).toBeVisible();
    await expect(page.getByText(EMAIL)).toHaveCount(0);
    await expectAccessible(page);
    await expectFits(page);
    if (["UNAUTHENTICATED", "FORBIDDEN", "UNAVAILABLE"].includes(code)) {
      await expectNoBlue(page);
      await shot(page, `16-refused-${code.toLowerCase()}`);
    }
  }
});

test("a refusal that can pass is asked again on the same page", async ({ page }) => {
  const calls = await signedIn(page, { session: refused(503, "UNAVAILABLE") });
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(
    checkRefusal("UNAVAILABLE").title,
  );
  calls.session = letIn;
  await button(page, WORDS.tryAgain).click();
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.home);
});

test("a session that is over goes to sign-in", async ({ page }) => {
  await signedIn(page, {
    session: async (route) => {
      await page.context().clearCookies();
      await refused(401, "SESSION_INVALID")(route);
    },
  });
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
});

/** Everything that is not the Worker saying "signed out": lost, another's page, a login, an error. */
const NOT_SIGNED_OUT = {
  "the connection is gone": (route) => route.abort("internetdisconnected"),
  "a proxy answers with its page": (route) =>
    route.fulfill({ status: 200, contentType: "text/html", body: "<h1>ok</h1>" }),
  "Cloudflare's login answers": (route) =>
    route.fulfill({ status: 302, headers: { location: "https://login.example/" } }),
  "the Worker fails": refused(503, "UNAVAILABLE"),
  "an answer that does not say it": (route) => route.fulfill({ json: { ok: true } }),
} satisfies Record<
  string,
  Parameters<typeof signedIn>[1] extends infer A
    ? NonNullable<NonNullable<A>["signOut" & keyof NonNullable<A>]>
    : never
>;

for (const [what, answer] of Object.entries(NOT_SIGNED_OUT)) {
  test(`signing out when ${what}: never shown as signed out, and offered again (finding 1)`, async ({
    page,
  }) => {
    const csp = await watchCsp(page);
    const calls = await signedIn(page, { signOut: answer });
    await page.goto("/");
    await expect(page.getByRole("heading", { level: 2 })).toHaveText(WORDS.emptyTitle);
    await signOut(page);
    await expect(alert(page).getByText(WORDS.notSignedOut, { exact: true })).toBeVisible();
    await expect(alert(page).getByText(WORDS.notSignedOutBody)).toBeVisible();
    await expect(page).toHaveURL(/:\d+\/$/);
    // The truth of it: the cookies are still there, so the browser is signed in.
    expect((await page.context().cookies()).map((c) => c.name)).toContain("__Host-ap-rt");
    if (what === "the connection is gone") {
      await expectAccessible(page);
      await expectNoBlue(page);
      await expectFits(page);
      await shot(page, "17-sign-out-failed");
    }
    calls.signOut = async (route) => {
      await page.context().clearCookies();
      await route.fulfill({ json: { signedOut: true, everywhere: true } });
    };
    await button(page, WORDS.tryAgain).click();
    await expect(page).toHaveURL(/\/sign-in$/);
    expect(calls.sent.filter((s) => s.startsWith("sign-out"))).toHaveLength(2);
    await expectNoCspViolations(page, csp);
  });
}

test("the real Worker's sign-out: its cookies go, and the page says what it confirmed", async ({
  page,
}) => {
  await signedIn(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(WORDS.emptyTitle);
  // Nothing behind the Worker here, so it can sign out this browser only, and says just that.
  await page.context().unroute("**/auth/sign-out");
  await signOut(page);
  await expect(page).toHaveURL(/\/sign-in$/);
  await expect(page.getByText(/signed out on this browser/)).toBeVisible();
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
});

test("the 30 minutes: a warning, more time when asked, then nothing left on the page", async ({
  page,
}) => {
  await page.clock.install();
  const calls = await signedIn(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(WORDS.emptyTitle);
  await page.clock.runFor(27 * 60_000);
  await expect(page.getByText(WORDS.soon)).toHaveCount(0);
  // Nobody touched the page, so nothing was asked: an open tab must not keep a session alive.
  expect(calls.sent).toEqual(["session"]);
  await page.clock.runFor(70_000);
  await expect(alert(page).getByText(WORDS.soon, { exact: true })).toBeVisible();
  await expectAccessible(page);
  await expectFits(page);
  await shot(page, "18-soon");
  await button(page, WORDS.stay).click();
  await expect(page.getByText(WORDS.soon)).toHaveCount(0);
  expect(calls.sent).toEqual(["session", "session"]);
  // Any use of the page is an answer too: going through it with the keyboard (as this check does).
  await page.clock.runFor(28 * 60_000 + 10_000);
  await expect(alert(page).getByText(WORDS.soon, { exact: true })).toBeVisible();
  await expectNoBlue(page);
  await expect(page.getByText(WORDS.soon)).toHaveCount(0);
  expect(calls.sent).toEqual(["session", "session", "session"]);

  calls.signOut = (route) => route.abort();
  await page.clock.runFor(31 * 60_000);
  await expect(page.getByRole("heading", { level: 1 })).toHaveText(WORDS.awayTitle);
  await expect(page.getByText(WORDS.awayFailed)).toBeVisible();
  await expect(page.getByText(WORDS.emptyTitle)).toHaveCount(0);
  await expect(page.getByText(EMAIL)).toHaveCount(0);
  await expectAccessible(page);
  await expectNoBlue(page);
  await shot(page, "19-away-failed");
  calls.signOut = async (route) => {
    await page.context().clearCookies();
    await route.fulfill({ json: { signedOut: true, everywhere: true } });
  };
  await button(page, WORDS.tryAgain).click();
  await expect(page).toHaveURL(/\/sign-in$/);
  expect(calls.sent.slice(-2)).toEqual(["sign-out idle", "sign-out idle"]);
});

test("using the page keeps the session, asked at most once a minute", async ({ page }) => {
  await page.clock.install();
  const calls = await signedIn(page);
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 2 })).toHaveText(WORDS.emptyTitle);
  await page.keyboard.press("Shift");
  await page.keyboard.press("Shift");
  expect(calls.sent).toEqual(["session"]);
  await page.clock.runFor(61_000);
  await page.keyboard.press("Shift");
  await page.keyboard.press("Shift");
  await expect.poll(() => calls.sent).toEqual(["session", "session"]);
});
