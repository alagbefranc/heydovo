/**
 * Setting up where a store is paid (D-255): the rules behind "Continue to Stripe", for the bank page
 * and Get started's step 4. The bank details are typed on Stripe's own page and never reach the
 * portal. No React; test/payouts.test.ts.
 *
 * Whether Stripe has all it needs is the wallet's to say (`getPayoutSetup`, D-256), never the way
 * the person came back: only its `ready` may read as "set up".
 */
import type { Answer } from "./client";
import { LOCALE, nbsp } from "./home";
import { type Lang, MESSAGES, SUPPORT_EMAIL, fill } from "./i18n";
import { LANG_COOKIE } from "./locale";
import type { StoreSummary, VendorStatus } from "./vendor";

/**
 * The feature flag, a public build value: off, step 4 says "Payouts open soon", nothing links to the
 * bank page, and the Worker, built with the same value (scripts/build-stamp.mjs), answers neither
 * the page nor its route.
 */
export const PAYOUTS_ENABLED = process.env["NEXT_PUBLIC_VP_PAYOUTS_ENABLED"] === "true";

export const STRIPE_LINK = "/api/wallet-payments-service/createConnectOnboardingLink";
export const SETUP_LINK = "/api/wallet-payments-service/getPayoutSetup";

/** Who the wallet opens Stripe for: the owner, before approval too, unless the store is over. */
export type Access = "open" | "owner" | "closed" | "rejected";

export function accessOf({ status, isOwner }: { status: VendorStatus; isOwner: boolean }): Access {
  if (!isOwner) return "owner";
  return status === "closed" || status === "rejected" ? status : "open";
}

/** What anyone it does not open for is told, instead of a button. */
export function noAccessText(
  lang: Lang,
  access: Exclude<Access, "open">,
): { title: string; body: string } {
  const t = MESSAGES[lang];
  if (access === "owner") return { title: t.payoutsOwnerTitle, body: t.payoutsOwnerBody };
  return {
    title: access === "closed" ? t.payoutsClosedTitle : t.reviewTitle_rejected,
    body: fill(t.payoutsClosedBody, { email: SUPPORT_EMAIL }),
  };
}

/** The bank page's address for who may use it; undefined: no way in is shown. */
export function bankHref(
  lang: Lang,
  store: Pick<StoreSummary, "status" | "isOwner"> | undefined,
  enabled: boolean = PAYOUTS_ENABLED,
): string | undefined {
  return enabled && store !== undefined && accessOf(store) === "open"
    ? `/${lang}/settings/payouts`
    : undefined;
}

/** How the person came to the page: back from Stripe, or from a page of Stripe's that had expired. */
export type Arrival = "done" | "refresh" | undefined;

export function arrivalOf(search: string): Arrival {
  const asked = new URLSearchParams(search);
  return (["done", "refresh"] as const).find((name) => asked.get(name) === "1");
}

/** The page to open, only when it is Stripe's: the wallet's own rule (its src/stripe-fetch.ts). */
export function stripePage(body: unknown): string | undefined {
  const url = (body as { url?: unknown } | null)?.url;
  return typeof url === "string" && /^https:\/\/(?:connect|accounts)\.stripe\.com\//.test(url)
    ? url
    : undefined;
}

export type HandOff =
  | { kind: "go"; url: string }
  /** The person left the code: nothing to say. */
  | { kind: "cancelled" }
  | { kind: "ended" }
  | { kind: "refused"; code: string; requestId: string | undefined };

/**
 * One press. The wallet makes a page only for an owner whose code is from the last 10 minutes
 * (docs/AUTH.md §3), so a refusal for an old one asks for a new one and sends the same request once
 * more: the refused one left nothing behind, so its key is still this press's. A sign-in whose token
 * is from before the store applied is no owner yet, so it is renewed, once. Nothing else is sent
 * again by itself, and the page's address is only handed on, never kept or shown.
 */
export async function openStripe({
  key,
  post,
  ask,
  renew,
}: {
  /** This press's own idempotency key. */
  key: string;
  post: (path: string, body: unknown) => Promise<Answer>;
  /** src/components/StepUpDialog.tsx */
  ask: () => Promise<"done" | "cancelled">;
  renew: () => Promise<void>;
}): Promise<HandOff> {
  const send = (): Promise<Answer> => post(STRIPE_LINK, { idempotencyKey: key });
  let answer = await send();
  if (!answer.ok && answer.code === "OWNER_ONLY") {
    await renew();
    answer = await send();
  }
  if (!answer.ok && answer.code === "TWO_FACTOR_REQUIRED") {
    if ((await ask()) === "cancelled") return { kind: "cancelled" };
    answer = await send();
  }
  if (!answer.ok) {
    return answer.status === 401
      ? { kind: "ended" }
      : { kind: "refused", code: answer.code, requestId: answer.requestId };
  }
  const url = stripePage(answer.body);
  return url === undefined
    ? { kind: "refused", code: "UNAVAILABLE", requestId: undefined }
    : { kind: "go", url };
}

const STATES = [
  "not_started",
  "action_needed",
  "in_review",
  "ready",
  "blocked",
  "unknown",
] as const;

/** Where the set-up stands: the wallet's word, or `refused`, when it was not for this person to ask. */
export interface PayoutSetup {
  state: (typeof STATES)[number] | "refused";
  /** With `action_needed` only, when Stripe gave a time (UTC). */
  dueBy?: string;
}

const UNKNOWN: PayoutSetup = { state: "unknown" };
const UTC_TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/;

/** getPayoutSetup's answer. One that cannot be read whole is not known, and so never `ready`. */
export function payoutSetup(body: unknown): PayoutSetup {
  if (typeof body !== "object" || body === null) return UNKNOWN;
  const { state: word, dueBy } = body as { state?: unknown; dueBy?: unknown };
  const state = STATES.find((one) => one === word);
  if (state === undefined) return UNKNOWN;
  if (dueBy === undefined) return { state };
  const isTime =
    typeof dueBy === "string" && UTC_TIME.test(dueBy) && !Number.isNaN(Date.parse(dueBy));
  if (!isTime) return UNKNOWN;
  return state === "action_needed" ? { state, dueBy } : { state };
}

/** The gateway gives the wallet three tries of 3 seconds. Longer is no answer: the page goes on. */
const SETUP_WAIT_MS = 10_000;

/**
 * Where the set-up stands, asked once. As for the link above, a token from before the store applied
 * is renewed, once, and any other no is `refused`. Whatever else keeps the answer away is `unknown`.
 */
export async function askPayoutSetup({
  post,
  renew,
}: {
  post: (path: string) => Promise<Answer>;
  renew: () => Promise<void>;
}): Promise<PayoutSetup | "ended"> {
  // Once the page has been told, nothing more is asked in its name.
  let isTold = false;
  const isOver = (): boolean => isTold;
  const ask = async (): Promise<PayoutSetup | "ended"> => {
    let answer = await post(SETUP_LINK);
    if (!answer.ok && answer.code === "OWNER_ONLY") {
      if (isOver()) return UNKNOWN;
      await renew();
      if (isOver()) return UNKNOWN;
      answer = await post(SETUP_LINK);
    }
    if (answer.ok) return payoutSetup(answer.body);
    if (answer.status === 401) return "ended";
    return answer.status === 403 ? { state: "refused" } : UNKNOWN;
  };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<PayoutSetup>((resolve) => {
    timer = setTimeout(resolve, SETUP_WAIT_MS, UNKNOWN);
  });
  try {
    return await Promise.race([ask(), late]);
  } finally {
    isTold = true;
    clearTimeout(timer);
  }
}

/** `open` and `again` are the one press, "Continue to Stripe" and "Open Stripe again". */
export type BankAct = "open" | "again" | "check" | "home" | "support";

/** The bank page's card: what it says, the one next step (lime), and what else can be done. */
export interface BankCard {
  title: string;
  body: string;
  /** Marked as a done step is. */
  isDone?: true;
  next: BankAct | undefined;
  quiet: BankAct[];
}

/**
 * What the bank page says and offers for each state. The state decides; how the person came is said
 * only while there may be something left to do. A store that is not open yet has its other steps to
 * go back to, so those are its next step once there is nothing to do here.
 */
export function bankCard(
  lang: Lang,
  { state, dueBy }: PayoutSetup,
  {
    arrival,
    isNotOpenYet,
    timezone,
  }: {
    arrival: Arrival;
    isNotOpenYet: boolean;
    /** The store's own; without it no day is named, for it could be another one there. */
    timezone: string | undefined;
  },
): BankCard {
  const t = MESSAGES[lang];
  const home = isNotOpenYet ? "home" : undefined;
  const isExpired = arrival === "refresh";
  switch (state) {
    case "ready":
      return {
        title: t.payoutsReadyTitle,
        body: t.payoutsReadyBody,
        isDone: true,
        next: home,
        quiet: ["again"],
      };
    case "in_review":
      return {
        title: t.payoutsReviewTitle,
        body: t.payoutsReviewBody,
        next: home,
        quiet: ["check", "again"],
      };
    case "blocked":
      return {
        title: t.payoutsBlockedTitle,
        body: fill(t.payoutsBlockedBody, { email: SUPPORT_EMAIL }),
        next: "support",
        quiet: [],
      };
    case "action_needed": {
      const needs =
        dueBy === undefined || timezone === undefined
          ? t.payoutsNeedsBody
          : fill(t.payoutsNeedsBy, { date: dayAt(dueBy, timezone, lang) });
      return {
        title: isExpired ? t.payoutsExpiredTitle : t.payoutsNeedsTitle,
        body: isExpired ? `${t.payoutsExpiredBody} ${needs}` : needs,
        next: "open",
        quiet: [],
      };
    }
    case "unknown":
      return {
        ...(arrival === undefined
          ? { title: t.payoutsUnknownTitle, body: t.payoutsUnknownBody }
          : {
              title: isExpired ? t.payoutsExpiredTitle : t.payoutsBackTitle,
              body: `${t.payoutsUnknownTitle}. ${t.payoutsUnknownBody}`,
            }),
        next: "check",
        quiet: ["open"],
      };
    case "refused":
    case "not_started":
      if (state === "refused" && arrival === "done") {
        return {
          title: t.payoutsBackTitle,
          body: t.payoutsBackBody,
          next: home,
          quiet: ["again"],
        };
      }
      return {
        ...(isExpired
          ? { title: t.payoutsExpiredTitle, body: t.payoutsExpiredBody }
          : {
              title: t.payoutsSetUp,
              body: `${t.payoutsBody} ${t.payoutsNeed} ${t.payoutsStripeOnly}`,
            }),
        next: "open",
        quiet: [],
      };
  }
}

/** The day of a moment on the store's own calendar: "January 14, 2027"; in French the 1st is "1er". */
const dayAt = (at: string, timeZone: string, lang: Lang): string => {
  const day = new Intl.DateTimeFormat(LOCALE[lang], {
    timeZone,
    month: "long",
    day: "numeric",
    year: "numeric",
  }).format(Date.parse(at));
  return nbsp(lang === "fr" ? day.replace(/^1(?=\s)/, "1er") : day);
};

/** What a refusal says; `ref` apart, so the page keeps it on one line. */
export interface Problem {
  title: string;
  detail?: string;
  ref?: string;
}

export function payoutsProblem(lang: Lang, code: string, requestId: string | undefined): Problem {
  const t = MESSAGES[lang];
  if (code === "RATE_LIMITED") return { title: t.errRateLimited };
  // This portal's Worker, of anyone but the owner. The services' FORBIDDEN is not that: an owner gets
  // it too, for a store closed or rejected since the page opened.
  if (code === "OWNER_ONLY") return { title: t.errPayoutsOwner };
  const title = code === "FORBIDDEN" ? t.errPayoutsRefused : t.errPayoutsOpen;
  return requestId === undefined
    ? { title }
    : {
        title,
        detail: fill(t.errPayoutsHelp, { email: SUPPORT_EMAIL }),
        ref: requestId,
      };
}

/** An afternoon at Stripe, and then some. */
const LANG_KEPT_S = 24 * 3_600;

/**
 * The page's language for the way back: Stripe returns to one address, whatever the language, and
 * the Worker reads this there (`backFromStripe`). Lax, since the return comes from another site.
 */
export function keepLang(lang: Lang): void {
  document.cookie = `${LANG_COOKIE}=${lang}; Path=/; Max-Age=${String(LANG_KEPT_S)}; Secure; SameSite=Lax`;
}
