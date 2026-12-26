import { type BrowserContext, type Page, type Route, expect, test } from "@playwright/test";

import { bankPath, refuse, toStripe } from "../e2e/bank";
import { expectAccessible, expectNoCspViolations, watchCsp } from "../e2e/helpers";
import { type Lang, MESSAGES } from "../src/lib/i18n";
import { STRIPE_LINK } from "../src/lib/payouts";
import { seedApplicant, seedVendorPerson, sql } from "./db";
import { type Person, REAL_PORT, asOwnClient, signInByApi, signedIn, totp } from "./stack";

/**
 * A fresh code without signing out (D-249) on the real stack, asked for by the bank page (D-255):
 * Supabase Auth, the gateway and auth-security-service say when a code is too old for the payout
 * account (docs/AUTH.md §3, 10 minutes) and that one given in the portal's dialog makes it new, on
 * the same session. Then a lost answer and a code given twice, neither of which signs anyone out;
 * and the token a store's owner has right after applying. Stripe's values are made up here, so a
 * call that is let in ends in the page's "We couldn't open Stripe": the way there and back is in
 * e2e/payouts.spec.ts. What a token is worth is also asked of the gateway itself.
 */

test.skip(process.env["E2E_REAL_SKIP"] !== undefined, process.env["E2E_REAL_SKIP"] ?? "");
test.setTimeout(180_000);

test.beforeEach(async ({ context }, info) => {
  await asOwnClient(context, info.testId);
});

const origin = `http://localhost:${String(REAL_PORT)}`;
const gateway = `http://127.0.0.1:${String(REAL_PORT + 1)}`;

async function cookies(context: BrowserContext): Promise<{ access: string; refresh: string }> {
  const all = await context.cookies();
  const of = (name: string): string => all.find((c) => c.name === name)?.value ?? "";
  // The refresh cookie is `<idle deadline>.<token>`: every call moves the first part.
  return { access: of("__Host-vp-at"), refresh: of("__Host-vp-rt").replace(/^\d+\./, "") };
}

interface Claims {
  sub: string;
  session_id: string;
  amr: { method: string; timestamp: number }[];
  app_metadata: { vendor_ids?: string[]; vendor_role?: string };
}
const claims = (jwt: string): Claims =>
  JSON.parse(Buffer.from(jwt.split(".")[1] ?? "", "base64url").toString()) as Claims;
const codeAt = (jwt: string): number =>
  Math.max(...claims(jwt).amr.flatMap((a) => (a.method === "totp" ? [a.timestamp] : [])));

/** What the gateway says to a new payout account with this token: a refusal's code (Stripe's values are made up). */
async function payoutAccount(token: string): Promise<string> {
  const res = await fetch(`${gateway}/api/wallet-payments-service/createConnectOnboardingLink`, {
    method: "POST",
    headers: {
      origin,
      "content-type": "application/json",
      authorization: `Bearer ${token}`,
      // Each person their own client: the gateway takes 10 of these a minute from one address.
      "cf-connecting-ip": `2001:db8:${claims(token).sub.slice(0, 4)}:${claims(token).sub.slice(4, 8)}::1`,
    },
    body: JSON.stringify({ idempotencyKey: `e2e-${crypto.randomUUID()}` }),
    signal: AbortSignal.timeout(40_000),
  });
  return ((await res.json()) as { error: { code: string } }).error.code;
}

/** Signed in, and the code given 11 minutes ago: Supabase's own record of it, then a new token. */
async function signedInAWhileAgo(context: BrowserContext, person: Person): Promise<string> {
  await signedIn(context, person);
  const { access } = await cookies(context);
  sql(`update auth.mfa_amr_claims
          set created_at = now() - interval '11 minutes', updated_at = now() - interval '11 minutes'
        where session_id = '${claims(access).session_id}'`);
  await context.clearCookies({ name: "__Host-vp-at" });
  return access;
}

const boxes = (page: Page, lang: Lang) => page.getByLabel(MESSAGES[lang].codeLabel);
/** What each of the page's own calls for the payout account was answered, in order. */
function answersTo(page: Page): string[] {
  const codes: string[] = [];
  page.on("response", (response) => {
    if (!response.url().endsWith(STRIPE_LINK)) return;
    void response.json().then(
      (body: { error?: { code?: string } }) => codes.push(body.error?.code ?? "none"),
      () => codes.push("unread"),
    );
  });
  return codes;
}
const cantOpen = (page: Page, lang: Lang) =>
  page.getByRole("alert").getByText(MESSAGES[lang].errPayoutsOpen);
/**
 * The page's call was let in with the new code, and got as far as made-up Stripe values do. The
 * words are the same when a code is refused once more, so the answer itself is read.
 */
async function expectLetIn(page: Page, lang: Lang, answers: string[]): Promise<void> {
  await expect(cantOpen(page, lang)).toBeVisible({ timeout: 60_000 });
  await expect.poll(() => answers.slice(-2)).toEqual(["TWO_FACTOR_REQUIRED", "UNAVAILABLE"]);
}
async function open(page: Page, lang: Lang): Promise<void> {
  await toStripe(page, lang).click();
  await expect(boxes(page, lang)).toBeFocused({ timeout: 30_000 });
}
/** The code is new by now, so the page is told once that it is not: it asks for another. */
async function openAgain(page: Page, lang: Lang): Promise<void> {
  await page.route(`**${STRIPE_LINK}`, refuse(403, "TWO_FACTOR_REQUIRED"), { times: 1 });
  await open(page, lang);
}

for (const lang of ["en", "fr"] as const) {
  test(`${lang}: a code in the dialog opens the payout account again, on the same session`, async ({
    page,
    context,
  }) => {
    const t = MESSAGES[lang];
    const csp = await watchCsp(page);
    const person = await seedVendorPerson();
    const secret = person.secret ?? "";
    const atSignIn = await signedInAWhileAgo(context, person);
    const allowed = await payoutAccount(atSignIn);
    expect(allowed).not.toBe("TWO_FACTOR_REQUIRED");

    // Orders in another tab, reading its list all along (and renewing the token, now an old one).
    const orders = await context.newPage();
    const refused: number[] = [];
    orders.on("response", (r) => {
      if (r.url().includes("/api/") && r.status() === 401) refused.push(r.status());
    });
    await orders.goto(`/${lang}/orders`);
    await expect.poll(async () => (await cookies(context)).access).not.toBe("");
    const old = (await cookies(context)).access;
    expect(Date.now() / 1000 - codeAt(old)).toBeGreaterThan(600);
    expect(await payoutAccount(old)).toBe("TWO_FACTOR_REQUIRED");

    const answers = answersTo(page);
    await page.goto(bankPath(lang));
    await open(page, lang);
    const right = totp(secret);
    await boxes(page, lang).pressSequentially(right === "000000" ? "111111" : "000000");
    await expect(page.getByRole("dialog").locator("form").getByText(t.errCode)).toBeVisible({
      timeout: 30_000,
    });
    // Refused: still signed in, and still too old.
    expect(await payoutAccount((await cookies(context)).access)).toBe("TWO_FACTOR_REQUIRED");
    const before = await cookies(context);
    const code = totp(secret);
    await boxes(page, lang).pressSequentially(code);
    await expectLetIn(page, lang, answers);

    const after = await cookies(context);
    expect(after.access).not.toBe(before.access);
    expect(after.refresh).not.toBe(before.refresh);
    expect(claims(after.access).session_id).toBe(claims(old).session_id);
    expect(Date.now() / 1000 - codeAt(after.access)).toBeLessThan(60);
    expect(await payoutAccount(after.access)).toBe(allowed);
    // It is this new token that says so, not the session: the one before it is still refused.
    expect(await payoutAccount(before.access)).toBe("TWO_FACTOR_REQUIRED");

    // The same code again, as a second tap on a slow phone would send it: Supabase takes it, or
    // says no; the person is signed in either way.
    await openAgain(page, lang);
    await boxes(page, lang).pressSequentially(code);
    const refusal = page.getByRole("dialog").locator("form").getByText(t.errCode);
    await expect(cantOpen(page, lang).or(refusal)).toBeVisible({ timeout: 60_000 });
    // Past the ten seconds in which Supabase forgives an older token.
    await page.waitForTimeout(12_000);
    const still = await page.request.post("/auth/refresh", { headers: { origin }, data: {} });
    expect(still.status()).toBe(200);
    await orders.bringToFront();
    await orders.reload();
    await expect(orders).toHaveURL(new RegExp(`/${lang}/orders$`));
    await expect(orders.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
    expect(refused).toEqual([]);
    await expectAccessible(page);
    await expectNoCspViolations(page, csp);
  });
}

test("ten wrong codes stop codes for that session, the right one too, and it stays signed in (D-257)", async ({
  page,
  context,
}, info) => {
  // Nothing here depends on the width (the words at both are in e2e/step-up.spec.ts), and it is slow.
  test.skip(info.project.name !== "chromium-mobile-390", "once is enough");
  test.setTimeout(300_000);
  const person = await seedVendorPerson();
  const secret = person.secret ?? "";
  await signedInAWhileAgo(context, person);
  await page.goto(bankPath("en"));
  await open(page, "en");
  const wrongOne = (): string => (totp(secret) === "000000" ? "111111" : "000000");
  /** One code in the dialog, and what the Worker answered. */
  const give = async (code: string): Promise<{ code: string; wait: number; cookies: string }> => {
    await expect(boxes(page, "en")).toBeEnabled();
    await expect(boxes(page, "en")).toHaveValue("");
    const answered = page.waitForResponse("**/auth/step-up", { timeout: 40_000 });
    await boxes(page, "en").pressSequentially(code);
    const res = await answered;
    const { error } = (await res.json()) as { error?: { code: string } };
    const { "retry-after": wait, "set-cookie": set = "" } = await res.allHeaders();
    return { code: error?.code ?? "none", wait: Number(wait), cookies: set };
  };
  // The minute's own limit of five stays, and what it refuses is not one of the ten.
  let minutes = 0;
  for (let wrong = 0; wrong < 9;) {
    const { code } = await give(wrongOne());
    if (code === "RATE_LIMITED") {
      minutes += 1;
      await page.waitForTimeout(60_200 - (Date.now() % 60_000));
      continue;
    }
    expect(code, `wrong code ${String(wrong + 1)}`).toBe("CODE_INVALID");
    wrong += 1;
  }
  expect(minutes).toBeGreaterThanOrEqual(1);
  // Room for three more codes in this minute, whatever the nine left of it.
  await page.waitForTimeout(60_200 - (Date.now() % 60_000));

  const before = await cookies(context);
  const tenth = await give(wrongOne());
  expect(tenth).toEqual({ code: "TOO_MANY_CODES", wait: 3_600, cookies: "" });
  const words = page
    .getByRole("dialog")
    .locator("form")
    .getByText(/^Too many wrong codes\. You're still/);
  await expect(words).toBeVisible();
  const right = await give(totp(secret));
  expect(right.code).toBe("TOO_MANY_CODES");
  expect(right.wait).toBeGreaterThan(3_500);
  expect(right.cookies).toBe("");
  await expect(words).toBeVisible();
  await expectAccessible(page);

  // Still signed in, on the same session, whose newest code is still the old one.
  await page.getByRole("button", { name: MESSAGES.en.stepUpCancel, exact: true }).click();
  await page.goto("/en/orders");
  await expect(page).toHaveURL(/\/en\/orders$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
  const { access } = await cookies(context);
  expect(claims(access).session_id).toBe(claims(before.access).session_id);
  expect(Date.now() / 1000 - codeAt(access)).toBeGreaterThan(600);

  // The same person's other session is not paused.
  const elsewhere = await fetch(`${origin}/auth/step-up`, {
    method: "POST",
    headers: {
      origin,
      cookie: await signInByApi(origin, person),
      "content-type": "application/json",
      "cf-connecting-ip": "10.249.0.3",
    },
    body: JSON.stringify({ code: wrongOne() }),
    signal: AbortSignal.timeout(30_000),
  });
  expect(await elsewhere.json()).toMatchObject({ error: { code: "CODE_INVALID" } });
});

/** Sends the call as the browser would and gives the page nothing: what the Worker did stands. */
const answerLost =
  (statuses: number[]) =>
  async (route: Route): Promise<void> => {
    const request = route.request();
    // Not route.fetch: it would keep the answer's cookies in the browser.
    const { cookie = "", "cf-connecting-ip": ip = "10.249.0.1" } = await request.allHeaders();
    const answer = await fetch(request.url(), {
      method: "POST",
      headers: { origin, cookie, "content-type": "application/json", "cf-connecting-ip": ip },
      body: request.postData() ?? "{}",
      signal: AbortSignal.timeout(30_000),
    });
    statuses.push(answer.status);
    await route.abort();
  };

test("an accepted code whose answer is lost still answers done, and nobody is signed out", async ({
  page,
  context,
}) => {
  const person = await seedVendorPerson();
  await signedInAWhileAgo(context, person);
  const answers = answersTo(page);
  await page.goto(bankPath("en"));
  const statuses: number[] = [];
  await page.route("**/auth/step-up", answerLost(statuses));
  await open(page, "en");
  await boxes(page, "en").pressSequentially(totp(person.secret ?? ""));
  await expectLetIn(page, "en", answers);
  expect(statuses).toEqual([200]);
  expect(Date.now() / 1000 - codeAt((await cookies(context)).access)).toBeLessThan(60);

  // The answer after it lost as well: this browser is then one token behind, for a long time.
  const lostToo: number[] = [];
  await page.route("**/auth/refresh", answerLost(lostToo));
  await openAgain(page, "en");
  await boxes(page, "en").pressSequentially(totp(person.secret ?? ""));
  const words = page.getByRole("dialog").locator("form").getByText(MESSAGES.en.stepUpFailed);
  await expect(words).toBeVisible({ timeout: 30_000 });
  // The tokens could not be renewed first, so no second code was sent.
  expect(lostToo).toEqual([200]);
  expect(statuses).toEqual([200]);
  await page.waitForTimeout(12_000);
  await page.unroute("**/auth/refresh");
  await page.unroute("**/auth/step-up");
  await boxes(page, "en").pressSequentially(totp(person.secret ?? ""));
  await expectLetIn(page, "en", answers);
  await page.goto("/en");
  await expect(page).toHaveURL(/\/en$/);
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible({ timeout: 30_000 });
});

/** Step 1's three screens, filled in and sent. */
async function apply(page: Page, lang: Lang): Promise<void> {
  const t = MESSAGES[lang];
  await page.goto(`/${lang}/setup/business`);
  await page.getByRole("button", { name: t.group_restaurant }).click();
  await page.getByRole("button", { name: t.next }).click();
  await page.getByLabel(t.displayNameLabel).fill("Lavoie");
  await page.getByLabel(t.legalNameLabel).fill("Lavoie Inc.");
  await page.getByRole("button", { name: t.next }).click();
  await page.getByLabel(t.line1Label).fill("1 Main St");
  await page.getByLabel(t.cityLabel).fill("Winnipeg");
  await page.getByRole("combobox", { name: t.provinceLabel }).click();
  await page.getByRole("option", { name: t.prov_MB }).click();
  await page.getByLabel(t.postalCodeLabel).fill("R3C 1A1");
  await page.getByRole("button", { name: t.next }).click();
  await expect(page.getByRole("heading", { level: 1, name: t.doneTitle })).toBeVisible({
    timeout: 30_000,
  });
}

test("right after applying, the session is the store's owner, and the next step opens on it", async ({
  page,
  context,
}) => {
  const person = await seedApplicant();
  await signedIn(context, person);
  let renewed = 0;
  page.on("request", (r) => {
    if (r.url().endsWith("/auth/refresh")) renewed += 1;
  });
  expect(claims((await cookies(context)).access).app_metadata.vendor_ids ?? []).toEqual([]);
  await apply(page, "en");
  await expect
    .poll(async () => claims((await cookies(context)).access).app_metadata, { timeout: 30_000 })
    .toMatchObject({
      vendor_ids: [
        sql(`select vendor_id from vendors.vendor_staff where auth_user_id = '${person.userId}'`),
      ],
      vendor_role: "owner",
    });

  // auth-security-service hears of the store from vendor-service's event. Here it always has by
  // now; on a slow day it has not, so what it wrote is taken away for a moment.
  const known = ["vendor_staff_index", "vendor_status_cache"].map((table) => `authsec.${table}`);
  const store = `(select vendor_id from vendors.vendor_staff where auth_user_id = '${person.userId}')`;
  const read = (table: string): string =>
    sql(`select row_to_json(t) from ${table} t where vendor_id = ${store}`);
  await expect
    .poll(() => known.every((table) => read(table) !== ""), { timeout: 30_000 })
    .toBe(true);
  const rows = known.map(read);
  for (const table of known) sql(`delete from ${table} where vendor_id = ${store}`);
  const refusals: string[] = [];
  page.on("response", (r) => {
    if (r.url().includes("/api/vendor-service/") && !r.ok()) refusals.push(r.url());
  });
  await page.goto("/en/setup/where");
  await expect.poll(() => refusals.length, { timeout: 60_000 }).toBeGreaterThanOrEqual(2);
  await expect(page.getByText(MESSAGES.en.loadFailedTitle)).toHaveCount(0);
  for (const [n, table] of known.entries()) {
    sql(`insert into ${table}
         select * from json_populate_record(null::${table}, '${rows[n] ?? ""}')`);
  }
  await expect(page.getByRole("button", { name: MESSAGES.en.next })).toBeVisible({
    timeout: 60_000,
  });
  await page.goto("/en");
  await expect(page.getByRole("link", { name: MESSAGES.en.cta_where })).toBeVisible({
    timeout: 60_000,
  });
  expect(renewed).toBe(1);
});

test("a refresh that fails after applying changes nothing: they go on as an applicant", async ({
  page,
  context,
}) => {
  await signedIn(context, await seedApplicant());
  const before = await cookies(context);
  let renewed = 0;
  await page.route("**/auth/refresh", async (route) => {
    renewed += 1;
    await route.abort();
  });
  await apply(page, "fr");
  await expect.poll(() => renewed).toBe(1);
  expect(await cookies(context)).toEqual(before);
  await page.getByRole("link", { name: MESSAGES.fr.doneButton }).click();
  await expect(page.getByRole("link", { name: MESSAGES.fr.cta_where })).toBeVisible({
    timeout: 60_000,
  });
  await expect(page).toHaveURL(/\/fr$/);
  expect(renewed).toBe(1);
});

test("no route takes a code from a session that never gave one, and a revoked one is refused", async () => {
  const person = await seedVendorPerson();
  const cookie = await signInByApi(origin, person);
  const ask = (path: string, body: unknown, jar = cookie) =>
    fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        origin,
        cookie: jar,
        "content-type": "application/json",
        "cf-connecting-ip": "10.249.0.2",
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  // The password alone (the code step's own cookie) is no session here.
  const first = await ask("/auth/sign-in", {
    email: person.email,
    password: person.password,
    turnstileToken: "XXXX.DUMMY.TOKEN.XXXX",
  });
  const pending = first.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  for (const path of ["/auth/step-up", "/auth/refresh"]) {
    const res = await ask(path, { code: totp(person.secret ?? "") }, pending);
    expect(res.status).toBe(401);
    expect(res.headers.getSetCookie()).toEqual([]);
  }
  // Signed out on another device: both refuse, and neither touches a cookie.
  sql(`delete from auth.sessions where user_id = '${person.userId}'`);
  for (const path of ["/auth/step-up", "/auth/refresh"]) {
    const res = await ask(path, { code: totp(person.secret ?? "") });
    expect(res.status).toBe(401);
    expect(await res.json()).toMatchObject({ error: { code: "SESSION_INVALID" } });
    expect(res.headers.getSetCookie()).toEqual([]);
  }
});
