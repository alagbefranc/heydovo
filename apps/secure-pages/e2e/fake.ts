import AxeBuilder from "@axe-core/playwright";
import { type Page, type Request, expect } from "@playwright/test";

/**
 * The E2E harness (docs/TESTING.md): the real Worker build (OpenNext under `wrangler dev`) serves
 * the pages; the browser's calls to `/l/api/*` and Cloudflare's Turnstile script are answered here,
 * inside the browser, so no live third-party or gateway call is made.
 */

/** A well-formed link token (43 base64url characters). */
export const TOKEN = "e2eTokenAbcdefghijklmnopqrstuvwxyz0123456_-";
export const PAGE = `/l/${TOKEN}`;

export interface Answer {
  status?: number;
  body: unknown;
  /** No answer at all (the network dropped): the browser's fetch fails. */
  abort?: true;
}

/** A dropped connection: the call never answers. */
export const DROPPED: Answer = { body: null, abort: true };
/** `service/method` → the answer, or a function of the call's JSON body and the count so far. */
export type Routes = Record<string, Answer | ((body: unknown, n: number) => Answer)>;

export interface Gateway {
  calls: { path: string; body: unknown; headers: Record<string, string>; url: string }[];
}

export const err = (code: string, status = 400): Answer => ({
  status,
  body: { error: { code, message: "x", requestId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f" } },
});

export const CHALLENGE = {
  body: { challengeId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f", expiresAt: "2026-12-04T23:00:00Z" },
};

export function view(purpose: string, extra: Record<string, unknown> = {}): Answer {
  return {
    body: {
      purpose,
      locale: "en",
      expiresAt: "2026-12-04T23:00:00Z",
      pinState: "ok",
      ...extra,
    },
  };
}

/** An order waiting for the customer's approval (the approve and pay pages' state). */
export const ORDER = {
  refType: "order",
  refId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
  ref: "D4821",
  status: "AWAITING_PAYMENT",
  vendorName: "Épicerie Fine Aleksandra Wiśniewska-Kowalczyk & Fils, Marché Jean-Talon",
  fulfilment: "delivery",
  lines: [
    {
      productId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
      name: "Fromage à pâte molle et à croûte fleurie au lait cru, affiné 60 jours",
      qty: 2,
      unitPriceCents: 1450,
    },
  ],
  totals: {
    itemsSubtotalCents: 2900,
    itemsTaxCents: 0,
    feesTaxCents: 120,
    taxCents: 120,
    deliveryFeeCents: 799,
    serviceFeeCents: 250,
    totalCents: 4069,
  },
  timeline: [{ status: "AWAITING_PAYMENT", at: "2026-12-04T15:00:00Z" }],
} as const;

/** Made-up Vault ids (D-156): the Vault's own card ids, never Stripe's. */
export const VISA = "01936b2e-7c4a-7d3e-9f21-000000000001";
export const MASTERCARD = "01936b2e-7c4a-7d3e-9f21-000000000002";

/** A one-time Vault pass of the contract's shape (43 base64url characters), one per PIN. */
export const pass = (n: number): string => `pass${String(n)}`.padEnd(43, "x");

/** The approve page's saved cards (wallet listCards): none, so no PIN is asked (pay by link). */
export const NO_CARDS: Routes = { "wallet-payments-service/listCards": { body: { cards: [] } } };

/** The approve page's one saved card: "Paying with Visa •••• 4242", no Change. */
export const ONE_CARD: Routes = {
  "wallet-payments-service/listCards": {
    body: { cards: [{ cardId: VISA, brand: "visa", last4: "4242", isDefault: true }] },
  },
};

/** The approve page's two saved cards (brand, last 4, default; never the expiry). */
export const TWO_CARDS: Routes = {
  "wallet-payments-service/listCards": {
    body: {
      cards: [
        { cardId: VISA, brand: "visa", last4: "4242", isDefault: true },
        { cardId: MASTERCARD, brand: "mastercard", last4: "5100", isDefault: false },
      ],
    },
  },
};

/** What getVault answers: two cards (the Visa the default) and some points. */
export const VAULT = {
  cards: [
    { cardId: VISA, brand: "visa", last4: "4242", expMonth: 8, expYear: 2028, isDefault: true },
    {
      cardId: MASTERCARD,
      brand: "mastercard",
      last4: "5100",
      expMonth: 11,
      expYear: 2029,
      isDefault: false,
    },
  ],
  points: { balance: 7, arriving: [{ points: 2, arrivesAt: "2026-12-09T17:00:00Z" }] },
};

/**
 * A stand-in for Stripe.js (js.stripe.com) for the Vault's add a card: draws a placeholder where
 * the Payment Element would be, says it is ready, and confirms the SetupIntent. It records the
 * page's address when it loaded (the token must already be gone) and what it was asked.
 */
const FAKE_STRIPE = `
window.__stripe = { pathAtLoad: location.pathname, confirmed: [] };
window.Stripe = function (key, options) {
  window.__stripe.key = key;
  return {
    elements(o) {
      window.__stripe.clientSecret = o.clientSecret;
      return {
        create() {
          return {
            mount(el) { const p = document.createElement("p"); p.textContent = "Card form stand-in"; el.appendChild(p); },
            on(event, handler) { if (event === "ready") setTimeout(handler, 0); },
            destroy() {},
          };
        },
        update() {},
      };
    },
    confirmSetup(o) {
      window.__stripe.confirmed.push(o.confirmParams.return_url);
      const done = { setupIntent: { status: "succeeded" } };
      // window.__stripeHold: the confirmation waits until the test calls window.__stripeRelease().
      if (!window.__stripeHold) return Promise.resolve(done);
      return new Promise((resolve) => { window.__stripeRelease = () => resolve(done); });
    },
    // window.__stripePays: the card is authorised; otherwise Stripe answers with an error.
    confirmPayment() {
      return Promise.resolve(window.__stripePays
        ? { paymentIntent: { status: "requires_capture" } }
        : { error: { type: "api_error" } });
    },
  };
};`;

/** Serves the Stripe.js stand-in; returns every URL the browser asked of stripe.com. */
export async function fakeStripe(page: Page): Promise<string[]> {
  const asked: string[] = [];
  await page.route(/^https:\/\/([a-z0-9-]+\.)*stripe\.com\//, (route) => {
    asked.push(route.request().url());
    return route.fulfill({ contentType: "text/javascript", body: FAKE_STRIPE });
  });
  return asked;
}

/** A stand-in for Cloudflare's script: renders nothing, answers each execute with a token. */
const FAKE_TURNSTILE = `
window.turnstile = {
  render(el, o) { window.__ts = o; return "w1"; },
  remove() {},
  execute() { const o = window.__ts; setTimeout(() => o.callback("ts-" + Math.random().toString(36).slice(2)), 0); },
};`;

export async function fakeServices(page: Page, routes: Routes): Promise<Gateway> {
  const gateway: Gateway = { calls: [] };
  const counts = new Map<string, number>();
  await page.route("https://challenges.cloudflare.com/**", (route) =>
    route.fulfill({ contentType: "text/javascript", body: FAKE_TURNSTILE }),
  );
  await page.route("**/l/api/**", async (route, request: Request) => {
    const url = new URL(request.url());
    const path = url.pathname.replace(/^\/l\/api\//, "");
    const body: unknown = request.postDataJSON();
    gateway.calls.push({ path, body, headers: request.headers(), url: request.url() });
    const n = (counts.get(path) ?? 0) + 1;
    counts.set(path, n);
    const entry = routes[path];
    const answer: Answer =
      entry === undefined
        ? err("NOT_FOUND", 404)
        : typeof entry === "function"
          ? entry(body, n)
          : entry;
    if (answer.abort === true) {
      await route.abort("connectionreset");
      return;
    }
    await route.fulfill({
      status: answer.status ?? 200,
      contentType: "application/json",
      body: JSON.stringify(answer.body),
    });
  });
  return gateway;
}

declare global {
  interface Window {
    __cspViolations?: string[];
  }
}

/** Collects CSP violations from the page; `expectNoCspViolations` fails the test on any. */
export async function watchCsp(page: Page): Promise<string[]> {
  const fromConsole: string[] = [];
  await page.addInitScript(() => {
    window.__cspViolations = [];
    document.addEventListener("securitypolicyviolation", (e) => {
      window.__cspViolations?.push(`${e.violatedDirective} ${e.blockedURI}`);
    });
  });
  page.on("console", (msg) => {
    // Our pages only: a third party's frame (Stripe's test bank) reports its own policy's refusals.
    const from = URL.parse(msg.location().url);
    if (from !== null && from.origin !== URL.parse(page.url())?.origin) return;
    if (/Content[- ]Security[- ]Policy|Refused to (load|execute|apply)/i.test(msg.text())) {
      fromConsole.push(msg.text());
    }
  });
  return fromConsole;
}

export async function expectNoCspViolations(page: Page, fromConsole: string[]): Promise<void> {
  const inPage = await page.evaluate(() => window.__cspViolations ?? []);
  expect([...inPage, ...fromConsole]).toEqual([]);
}

/** WCAG 2.x A and AA (docs/TESTING.md: axe AA on every page). */
export async function expectAccessible(page: Page): Promise<void> {
  // A step enters with a 200 ms fade (docs/overnight D7): measure contrast once it has settled.
  await page.waitForFunction(() =>
    document.getAnimations().every((a) => a.playState !== "running"),
  );
  const results = await new AxeBuilder({ page })
    .withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"])
    .analyze();
  expect(results.violations.map((v) => `${v.id}: ${v.nodes.length}`)).toEqual([]);
}

/** The final price's summary hash (D-169 M2), as resolveLink and getFinalQuote give it. */
export const FINAL_HASH = "c".repeat(64);

/** getFinalQuote: a job within what was approved (no difference). */
export const FINAL_QUOTE = {
  ref: "B2210",
  vendorName: "Plomberie Wiśniewska & Fils",
  serviceName: "Leaking kitchen tap",
  work: "Replaced the cartridge and both supply lines under the sink.",
  totals: {
    itemsSubtotalCents: 12000,
    itemsTaxCents: 1560,
    feesTaxCents: 33,
    taxCents: 1593,
    deliveryFeeCents: 0,
    serviceFeeCents: 250,
    totalCents: 13843,
  },
  approvedCents: 13843,
  extraCents: 0,
  needsPin: false,
  revision: 1,
  state: "pending",
  summaryHash: FINAL_HASH,
};

/** The same job, priced higher: $45.20 more than the call-out approved. */
export const FINAL_HIGHER = {
  ...FINAL_QUOTE,
  totals: {
    ...FINAL_QUOTE.totals,
    itemsSubtotalCents: 16000,
    itemsTaxCents: 2080,
    taxCents: 2113,
    totalCents: 18363,
  },
  extraCents: 4520,
};

/** getStatus for a booking: booked for tomorrow afternoon, the call-out paid. */
export const BOOKING = {
  refType: "booking",
  refId: "01936b2e-7c4a-7d3e-9f21-5a6b7c8d9e0f",
  ref: "B2210",
  status: "BOOKED",
  vendorName: "Plomberie Wiśniewska & Fils",
  totals: FINAL_QUOTE.totals,
  booking: {
    serviceName: "Leaking kitchen tap",
    slotStart: "2026-12-09T19:00:00Z",
    slotEnd: "2026-12-09T21:00:00Z",
    emergency: false,
    calloutFeeCents: 12000,
  },
  timeline: [{ status: "BOOKED", at: "2026-12-08T15:00:00Z" }],
};
