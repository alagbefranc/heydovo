import type { BrowserContext, Page, Route } from "@playwright/test";

import { type Lang, MESSAGES } from "../src/lib/i18n";
import { SETUP_LINK, STRIPE_LINK } from "../src/lib/payouts";

/** A page of Stripe's, answered here: what it would show, and its ways back to the wallet's addresses. */
export const STRIPE_PAGE = "https://connect.stripe.com/setup/e/acct_made_up/link";

export const refuse =
  (status: number, code: string, headers: Record<string, string> = {}) =>
  (route: Route): Promise<void> =>
    route.fulfill({ status, headers, json: { error: { code, requestId: "r-1" } } });

/** The wallet's side of the bank page: each ask, by its key, where the set-up stands, and how each is answered. */
export async function fakeBank(context: BrowserContext, origin: string) {
  const bank = {
    /** The idempotency key of each ask, in order. */
    keys: [] as string[],
    /** Whether the person's last code is older than ten minutes. */
    isOldCode: false,
    /** Anything but a page of Stripe's: a refusal, a late or a lost answer. */
    onAsk: undefined as ((route: Route) => Promise<void>) | undefined,
    url: STRIPE_PAGE as unknown,
    /** Where the set-up stands (D-256), and how often it was asked. */
    setup: { state: "not_started" } as unknown,
    checks: 0,
    onCheck: undefined as ((route: Route) => Promise<void>) | undefined,
  };
  await context.route(`**${SETUP_LINK}`, async (route) => {
    bank.checks += 1;
    if (bank.onCheck !== undefined) return bank.onCheck(route);
    return route.fulfill({ json: bank.setup });
  });
  await context.route(`**${STRIPE_LINK}`, async (route) => {
    bank.keys.push((route.request().postDataJSON() as { idempotencyKey: string }).idempotencyKey);
    if (bank.onAsk !== undefined) return bank.onAsk(route);
    if (bank.isOldCode) return refuse(403, "TWO_FACTOR_REQUIRED")(route);
    return route.fulfill({ json: { url: bank.url, expiresAt: "2026-12-24T20:00:00.000Z" } });
  });
  await context.route("https://connect.stripe.com/**", (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><title>Stripe</title><h1>Made-up Stripe page</h1>
        <a href="${origin}/settings/payouts?done=1">Done</a>
        <a href="${origin}/settings/payouts?refresh=1">Expired</a>`,
    }),
  );
  return bank;
}

export const bankPath = (lang: Lang): string => `/${lang}/settings/payouts`;
export const toStripe = (page: Page, lang: Lang) =>
  page.getByRole("button", { name: MESSAGES[lang].payoutsButton });
