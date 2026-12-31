import type { BrowserContext, Page, Route } from "@playwright/test";

import { now, token } from "../test/tokens";
import { COOKIES } from "../src/worker/session";

/**
 * A signed-in browser with nothing behind the Worker: cookies as the Worker would have set them
 * (it lets the page open on their shape alone), and the page's calls answered here, in the
 * Worker's own words. Each test says what the answer is; what the page makes of it is the test.
 */

export const EMAIL = "ada@heydovo.example";

export const asCookies = (values: Record<string, string>) =>
  Object.entries(values).map(([name, value]) => ({
    ...{ name, value },
    // Chromium refuses a __Host- cookie given by url; by domain and path "/" it takes it.
    ...{ domain: "localhost", path: "/", httpOnly: true, secure: true },
    sameSite: "Strict" as const,
  }));

/** The session's cookies, as they are after signing in. */
export const sessionCookies = (sessionId = "session-1") =>
  asCookies({
    [COOKIES.access]: token("aal2", sessionId, { email: EMAIL }),
    [COOKIES.refresh]: `${String(now() + 1_800)}.rt-1`,
    [COOKIES.seen]: "1",
  });

type Answer = (route: Route) => Promise<void>;

export const letIn: Answer = (route) =>
  route.fulfill({ json: { ok: true, email: EMAIL, idleInS: 1_800 } });

export const refused =
  (status: number, code: string, requestId = "0b8f1c2e-ref"): Answer =>
  (route) =>
    route.fulfill({ status, json: { error: { code, message: "x", requestId } } });

export interface Calls {
  /** What the staff check and the sign-out answer from now on. */
  session: Answer;
  signOut: Answer;
  /** What the page sent, in order: the path, and a sign-out's reason. */
  sent: string[];
}

/** Every answer of `/auth/session` and `/auth/sign-out` made up, for each tab of the browser. */
export async function answerCalls(
  context: BrowserContext,
  answers: Partial<Calls> = {},
): Promise<Calls> {
  const calls: Calls = {
    session: letIn,
    signOut: (route) => route.fulfill({ json: { signedOut: true, everywhere: true } }),
    sent: [],
    ...answers,
  };
  await context.route("**/auth/session", async (route) => {
    calls.sent.push("session");
    await calls.session(route);
  });
  await context.route("**/auth/sign-out", async (route) => {
    const { reason } = route.request().postDataJSON() as { reason?: string };
    calls.sent.push(reason === undefined ? "sign-out" : `sign-out ${reason}`);
    await calls.signOut(route);
  });
  return calls;
}

export async function signedIn(page: Page, answers: Partial<Calls> = {}): Promise<Calls> {
  await page.context().addCookies(sessionCookies());
  return answerCalls(page.context(), answers);
}
