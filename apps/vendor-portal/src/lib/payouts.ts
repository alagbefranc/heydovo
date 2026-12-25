/**
 * Setting up where a store is paid (D-255): the rules behind "Continue to Stripe", for the bank page
 * and Get started's step 4. The bank details are typed on Stripe's own page and never reach the
 * portal. No React; test/payouts.test.ts.
 *
 * What this page knows is only where to send the person and that they came back. Whether Stripe has
 * all it needs is the wallet's to say, and no method tells the portal yet (docs/PENDING.md), so
 * nothing here may read as "done".
 */
import type { Answer } from "./client";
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
