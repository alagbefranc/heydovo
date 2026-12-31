import { type Page, expect, test } from "@playwright/test";

import { WORDS } from "../src/lib/words";
import { letIn, sessionCookies, signedIn } from "./browser";

/**
 * Two tabs of one browser, one of them in use or signing out (finding 3). A tab's staff check may be on its
 * way then, and its answer brings session cookies with it. Two things keep them out: the tabs take
 * turns (src/lib/session-lock.ts), and the Worker counts a session this browser signed out of for
 * nothing, however its cookies came back. e2e-real/sign-out.spec.ts has the same with real cookies.
 */

const home = (page: Page) => page.getByRole("heading", { level: 2, name: WORDS.emptyTitle });

async function signOut(page: Page): Promise<void> {
  if ((page.viewportSize()?.width ?? 0) < 768)
    await page.getByRole("button", { name: WORDS.more, exact: true }).click();
  await page.getByRole("button", { name: WORDS.signOut, exact: true }).click();
}

test("the other tab leaves too, to a page that says what the Worker did", async ({
  page,
  context,
}) => {
  await signedIn(page);
  const other = await context.newPage();
  await page.goto("/");
  await other.goto("/");
  await expect(home(page)).toBeVisible();
  await expect(home(other)).toBeVisible();
  await context.unroute("**/auth/sign-out");
  await signOut(page);
  for (const tab of [page, other]) await expect(tab).toHaveURL(/\/sign-in$/);
});

test("a sign-out waits for the other tab's check, so its answer cannot come after", async ({
  page,
  context,
}) => {
  const calls = await signedIn(page);
  const other = await context.newPage();
  await page.goto("/");
  await expect(home(page)).toBeVisible();
  let answer = (): void => undefined;
  const held = new Promise<void>((resolve) => (answer = resolve));
  calls.session = async (route) => {
    await held;
    calls.sent.push("session answered");
    await letIn(route);
  };
  await other.goto("/");
  // The server's own page already says it is checking: only the call shows that it has asked.
  await expect.poll(() => calls.sent).toEqual(["session", "session"]);
  await signOut(page);
  await expect(page.getByText(WORDS.signingOut).filter({ visible: true }).first()).toBeVisible();
  expect(calls.sent).not.toContain("sign-out");
  answer();
  await expect.poll(() => calls.sent).toContain("sign-out");
  expect(calls.sent.indexOf("session answered")).toBeLessThan(calls.sent.indexOf("sign-out"));
});

test("cookies a late answer puts back count for nothing, with no turns taken at all", async ({
  page,
  context,
}) => {
  // An old browser, or a turn that never came: only the Worker is left to stop it.
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, "locks", { get: () => undefined });
  });
  await signedIn(page);
  await page.goto("/");
  await expect(home(page)).toBeVisible();
  await context.unroute("**/auth/sign-out");
  await signOut(page);
  await expect(page).toHaveURL(/\/sign-in$/);

  // The late answer: the browser takes its Set-Cookie headers whatever the page does.
  await context.addCookies(sessionCookies());
  await page.goto("/");
  await expect(page).toHaveURL(/\/sign-in$/);
  const left = (await context.cookies()).map((c) => c.name);
  expect(left).not.toContain("__Host-ap-at");
  expect(left).not.toContain("__Host-ap-rt");

  // Signing in again is another session, and works.
  await context.addCookies(sessionCookies("session-2"));
  await page.goto("/");
  await expect(home(page)).toBeVisible();
});

test("a tab left alone keeps its page while the other one is in use", async ({ page, context }) => {
  // One clock for both tabs, so one of them can be used while the other's minutes pass.
  await context.clock.install();
  const calls = await signedIn(page);
  const idle = await context.newPage();
  await idle.goto("/");
  await expect(home(idle)).toBeVisible();
  // What a person has half-done on the idle tab: gone if its content is ever taken away.
  await home(idle).evaluate((title) => {
    title.setAttribute("data-mark", "kept");
  });
  await page.goto("/");
  await expect(home(page)).toBeVisible();
  for (let i = 1; i <= 3; i += 1) {
    await context.clock.runFor(20 * 60_000);
    await page.keyboard.press("Shift");
    await expect.poll(() => calls.sent).toHaveLength(2 + i);
  }
  await context.clock.runFor(27 * 60_000);
  expect(calls.sent.every((sent) => sent === "session")).toBe(true);
  await expect(home(idle)).toHaveAttribute("data-mark", "kept");
  await expect(idle.getByText(WORDS.soon)).toHaveCount(0);

  // With neither in use, both end.
  calls.signOut = async (route) => {
    await context.clearCookies();
    await route.fulfill({ json: { signedOut: true, everywhere: true } });
  };
  await context.clock.runFor(4 * 60_000);
  for (const tab of [page, idle]) await expect(tab).toHaveURL(/\/sign-in$/);
});
