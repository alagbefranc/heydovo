import type { Locale } from "@heydovo/contracts";

import { PAID_RETURN_PATH } from "./pay";
import { STRIPE_SCRIPT } from "./security-headers";

/**
 * Stripe.js for the Payment Element (the pay page, D-152; the Vault's add a card, D-156), without a
 * new dependency: Stripe's script loaded from js.stripe.com (never bundled or self-hosted, as
 * Stripe requires) and typed here for the few calls the pages make. Loaded only by the card form
 * (src/components/PayForm.tsx), after the summary and the tap to pay, or after the PIN to add a
 * card (docs/SECURITY.md "Stripe on the pay page"). The client secret is handed to Stripe.js only:
 * never logged, stored or put in a URL.
 */

export type StripeLocale = "en" | "fr-CA";

export interface Appearance {
  theme: "flat";
  variables: Record<string, string>;
  rules: Record<string, Record<string, string>>;
}

export interface PaymentElementOptions {
  layout: { type: "tabs" };
  wallets: { applePay: "auto"; googlePay: "auto"; link: "never" };
}

export interface ConfirmResult {
  error?: {
    type?: string;
    code?: string;
    message?: string;
    /** The intent as it stands when it can no longer be confirmed (for example already authorised). */
    payment_intent?: { status: string };
  };
  paymentIntent?: { status: string };
}

/** What `confirmSetup` answers for the Vault's SetupIntent (D-156). */
export interface SetupConfirmResult {
  error?: {
    type?: string;
    code?: string;
    message?: string;
    /** The SetupIntent as it stands when it can no longer be confirmed (for example succeeded). */
    setup_intent?: { status: string };
  };
  setupIntent?: { status: string };
}

interface StripeElement {
  mount(container: HTMLElement): void;
  on(event: "ready" | "loaderror", handler: () => void): void;
  destroy(): void;
}

interface StripeElements {
  create(type: "payment", options: PaymentElementOptions): StripeElement;
  update(options: { locale: StripeLocale }): void;
}

export interface StripeApi {
  elements(options: {
    clientSecret: string;
    appearance: Appearance;
    locale: StripeLocale;
  }): StripeElements;
  confirmPayment(options: {
    elements: StripeElements;
    redirect: "if_required";
    confirmParams: { return_url: string };
  }): Promise<ConfirmResult>;
  confirmSetup(options: {
    elements: StripeElements;
    redirect: "if_required";
    confirmParams: { return_url: string };
  }): Promise<SetupConfirmResult>;
}

export interface StripeOptions {
  locale: StripeLocale;
  /** Stripe's sandbox testing assistant (an overlay with autofill): never on a customer's page. */
  developerTools: { assistant: { enabled: false } };
}

export type StripeFactory = (publishableKey: string, options: StripeOptions) => StripeApi;

declare global {
  interface Window {
    Stripe?: StripeFactory;
  }
}

let scriptPromise: Promise<StripeFactory> | undefined;

/**
 * Loads Stripe.js once. A script element created by this (nonce-trusted) bundle runs under
 * 'strict-dynamic'; the CSP lists js.stripe.com for CSP level 2 browsers.
 */
export function loadStripeScript(): Promise<StripeFactory> {
  scriptPromise ??= new Promise<StripeFactory>((resolve, reject) => {
    if (window.Stripe !== undefined) {
      resolve(window.Stripe);
      return;
    }
    const script = document.createElement("script");
    script.src = STRIPE_SCRIPT;
    script.async = true;
    script.onload = () => {
      if (window.Stripe !== undefined) {
        resolve(window.Stripe);
        return;
      }
      scriptPromise = undefined;
      script.remove();
      reject(new Error("Stripe.js did not start"));
    };
    script.onerror = () => {
      scriptPromise = undefined;
      script.remove();
      reject(new Error("Stripe.js could not load"));
    };
    document.head.appendChild(script);
  });
  return scriptPromise;
}

/**
 * The address the pay page shows once Stripe.js is about to load (D-152 amendment, the owner
 * 2026-12-05): Stripe.js reads the page's address into its frames, and the link token is in the
 * path, so the token leaves the address first and lives on only in memory (the API client) for the
 * flow's calls. Not a token (43 characters), so a reload lands on the static page at this path
 * (src/app/pay/page.tsx, "if you already paid, Dovo will text you"): move both together.
 */
export const TOKEN_FREE_PATH = "/l/pay";

/**
 * The Vault's address once Stripe.js is about to load for adding a card (D-156), for the same
 * reason; a reload lands on its own static page (src/app/vault/page.tsx), which is also where
 * Stripe would send the browser back if a card ever needed a full-page redirect.
 */
export const VAULT_TOKEN_FREE_PATH = "/l/vault";

/** Replaces the address without a new history entry (Back never shows the token again here). */
export function hideTokenFromAddress(win: Window = window, path: string = TOKEN_FREE_PATH): void {
  win.history.replaceState(null, "", path);
}

export function stripeLocale(locale: Locale): StripeLocale {
  return locale === "fr" ? "fr-CA" : "en";
}

/**
 * Card, Apple Pay and Google Pay (the wallets ride on `card` where the device has them); Stripe
 * Link is off (D-152).
 */
export const PAYMENT_ELEMENT_OPTIONS: PaymentElementOptions = {
  layout: { type: "tabs" },
  wallets: { applePay: "auto", googlePay: "auto", link: "never" },
};

/** The system stack: the frames cannot load our self-hosted fonts, and the CSP allows no other. */
const FONT_FAMILY = 'system-ui, -apple-system, "Segoe UI", Roboto, sans-serif';

/**
 * Stripe's flat theme coloured from the Hey Dovo tokens (packages/ui), read from the page as
 * resolved colours (`read` gives a token's computed value): text and muted text, the white
 * canvas, fields on the soft grey of the PIN and code fields, the focus outline and errors. A token
 * that reads empty is left out, so Stripe's own default stays.
 */
export function stripeAppearance(read: (token: string) => string): Appearance {
  const pick = (entries: [string, string][]) =>
    Object.fromEntries(entries.filter(([, v]) => v !== ""));
  const focus = read("--color-wayfinding-strong");
  const danger = read("--color-text-error");
  return {
    theme: "flat",
    variables: pick([
      ["colorText", read("--color-text")],
      ["colorTextSecondary", read("--color-text-muted")],
      ["colorTextPlaceholder", read("--color-text-muted")],
      ["colorBackground", read("--color-canvas")],
      ["colorPrimary", focus],
      ["colorDanger", danger],
      ["borderRadius", read("--radius-inner")],
      ["fontFamily", FONT_FAMILY],
      ["fontSizeBase", "16px"],
      ["spacingUnit", "4px"],
    ]),
    rules: {
      ".Input": pick([
        ["backgroundColor", read("--color-soft")],
        ["border", "1px solid transparent"],
        ["boxShadow", "none"],
      ]),
      ".Input:focus": pick([
        ["boxShadow", focus === "" ? "" : `0 0 0 2px ${focus}`],
        ["border", "1px solid transparent"],
      ]),
      // Red text on the grey field is under 4.5:1: an invalid field keeps the ink and gets a red
      // outline; the message under it stays red on white.
      ".Input--invalid": pick([
        ["color", read("--color-text")],
        ["boxShadow", danger === "" ? "" : `0 0 0 2px ${danger}`],
      ]),
      ".Label": { fontWeight: "500" },
      ".Tab": pick([
        ["backgroundColor", read("--color-canvas")],
        ["border", `1px solid ${read("--color-hairline") || "currentColor"}`],
        ["boxShadow", "none"],
      ]),
      ".Tab--selected": pick([["border", focus === "" ? "" : `1px solid ${focus}`]]),
    },
  };
}

/** What the page shows after Stripe answers the confirmation. */
export type ConfirmOutcome =
  | { kind: "confirming" }
  | { kind: "declined"; message: string; shownInForm: boolean }
  | { kind: "invalid" }
  | { kind: "failed" };

/** Statuses after which only the webhook's confirmation is awaited (authorised, or further). */
const AUTHORISED = new Set(["requires_capture", "succeeded", "processing"]);

/**
 * The decline Stripe's form shows under its own field, as seen in test mode (4000000000000002): the
 * page then only announces it, so it is not shown twice. Any other code is shown under the form.
 */
const SHOWN_IN_FORM = new Set(["card_declined"]);

export function confirmOutcome(result: ConfirmResult): ConfirmOutcome {
  const { error } = result;
  if (error !== undefined) {
    // Already authorised (a retry after a lost answer): wait for the confirmation.
    if (AUTHORISED.has(error.payment_intent?.status ?? "")) return { kind: "confirming" };
    // An incomplete or wrong field: the Payment Element marks it itself.
    if (error.type === "validation_error") return { kind: "invalid" };
    // A decline or a failed authentication: Stripe's own message, in the form's language.
    const declined =
      error.type === "card_error" || error.code === "payment_intent_authentication_failure";
    if (declined && error.message !== undefined) {
      return {
        kind: "declined",
        message: error.message,
        shownInForm: error.type === "card_error" && SHOWN_IN_FORM.has(error.code ?? ""),
      };
    }
    return { kind: "failed" };
  }
  return result.paymentIntent !== undefined && AUTHORISED.has(result.paymentIntent.status)
    ? { kind: "confirming" }
    : { kind: "failed" };
}

/** Statuses of a SetupIntent Stripe confirmed: only the webhook saves the card (D-156). */
const SET_UP = new Set(["succeeded", "processing"]);

/**
 * The same reading for the Vault's card form: a confirmed SetupIntent waits for the webhook, a
 * decline or a failed bank check (3D Secure, in Stripe's frame) shows Stripe's message.
 */
export function setupOutcome(result: SetupConfirmResult): ConfirmOutcome {
  const { error } = result;
  if (error !== undefined) {
    if (SET_UP.has(error.setup_intent?.status ?? "")) return { kind: "confirming" };
    if (error.type === "validation_error") return { kind: "invalid" };
    const declined =
      error.type === "card_error" || error.code === "setup_intent_authentication_failure";
    if (declined && error.message !== undefined) {
      return {
        kind: "declined",
        message: error.message,
        shownInForm: error.type === "card_error" && SHOWN_IN_FORM.has(error.code ?? ""),
      };
    }
    return { kind: "failed" };
  }
  return result.setupIntent !== undefined && SET_UP.has(result.setupIntent.status)
    ? { kind: "confirming" }
    : { kind: "failed" };
}

/** What the card form is for: paying an order (D-152) or saving a card in the Vault (D-156). */
export type CardFormMode = "payment" | "setup";

export interface PaymentForm {
  /**
   * Asks Stripe to authorise the card (payment) or confirm the SetupIntent (setup); 3D Secure
   * opens in Stripe's frame on this page.
   */
  confirm(origin: string): Promise<ConfirmOutcome>;
  setLocale(locale: Locale): void;
  onReady(handler: () => void): void;
  onLoadError(handler: () => void): void;
  destroy(): void;
}

export interface MountOptions {
  /** Payment by default (the pay page); setup for the Vault's add a card. */
  mode?: CardFormMode;
  publishableKey: string;
  clientSecret: string;
  locale: Locale;
  appearance: Appearance;
  container: HTMLElement;
  load?: () => Promise<StripeFactory>;
  hide?: () => void;
}

/**
 * Starts Stripe.js and mounts one Payment Element in `container`, for the PaymentIntent (payment)
 * or the SetupIntent (setup) whose client secret it is given.
 */
export async function mountPaymentElement({
  mode = "payment",
  publishableKey,
  clientSecret,
  locale,
  appearance,
  container,
  load = loadStripeScript,
  hide = () => {
    hideTokenFromAddress(window, mode === "setup" ? VAULT_TOKEN_FREE_PATH : TOKEN_FREE_PATH);
  },
}: MountOptions): Promise<PaymentForm> {
  if (publishableKey === "") throw new Error("No Stripe publishable key in this build");
  // Before Stripe.js exists on the page: it never sees the token in the address.
  hide();
  const Stripe = await load();
  const stripe = Stripe(publishableKey, {
    locale: stripeLocale(locale),
    developerTools: { assistant: { enabled: false } },
  });
  const elements = stripe.elements({ clientSecret, appearance, locale: stripeLocale(locale) });
  const element = elements.create("payment", PAYMENT_ELEMENT_OPTIONS);
  element.mount(container);
  return {
    async confirm(origin) {
      if (mode === "setup") {
        const result = await stripe.confirmSetup({
          elements,
          redirect: "if_required",
          confirmParams: { return_url: `${origin}${VAULT_TOKEN_FREE_PATH}` },
        });
        return setupOutcome(result);
      }
      const result = await stripe.confirmPayment({
        elements,
        redirect: "if_required",
        confirmParams: { return_url: `${origin}${PAID_RETURN_PATH}` },
      });
      return confirmOutcome(result);
    },
    setLocale(next) {
      elements.update({ locale: stripeLocale(next) });
    },
    onReady(handler) {
      element.on("ready", handler);
    },
    onLoadError(handler) {
      element.on("loaderror", handler);
    },
    destroy() {
      element.destroy();
    },
  };
}
