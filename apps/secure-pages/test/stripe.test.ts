import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  type StripeApi,
  type StripeFactory,
  PAYMENT_ELEMENT_OPTIONS,
  TOKEN_FREE_PATH,
  confirmOutcome,
  hideTokenFromAddress,
  mountPaymentElement,
  stripeAppearance,
  stripeLocale,
} from "../src/lib/stripe";

// Made-up values of the right shape (never real ones).
const KEY = "pk_test_51Example0000000000000000000000";
const SECRET = "pi_3Example000_secret_Example000";

/** A stand-in for Stripe.js's object model, recording what the page asked of it. */
function fakeStripe(result: Awaited<ReturnType<StripeApi["confirmPayment"]>>) {
  const element = { mount: vi.fn(), on: vi.fn(), destroy: vi.fn() };
  const elements = { create: vi.fn(() => element), update: vi.fn() };
  const start = vi.fn(() => elements);
  const confirmPayment = vi.fn(() => Promise.resolve(result));
  const stripe: StripeApi = { elements: start, confirmPayment };
  const factory = vi.fn(() => stripe) as unknown as StripeFactory & ReturnType<typeof vi.fn>;
  return { factory, start, confirmPayment, elements, element };
}

const TOKENS: Record<string, string> = {
  "--color-text": "rgb(15, 15, 15)",
  "--color-text-muted": "rgb(76, 76, 76)",
  "--color-canvas": "rgb(255, 255, 255)",
  "--color-soft": "rgb(239, 239, 239)",
  "--color-hairline": "rgb(219, 219, 219)",
  "--color-wayfinding-strong": "rgb(1, 100, 227)",
  "--color-text-error": "rgb(227, 25, 59)",
  "--radius-inner": "8px",
};
const read = (name: string) => TOKENS[name] ?? "";

describe("stripeAppearance", () => {
  const appearance = stripeAppearance(read);

  it("is Stripe's flat theme, coloured from the Hey Dovo tokens (packages/ui)", () => {
    expect(appearance.theme).toBe("flat");
    expect(appearance.variables).toMatchObject({
      colorText: "rgb(15, 15, 15)",
      colorTextSecondary: "rgb(76, 76, 76)",
      colorBackground: "rgb(255, 255, 255)",
      colorPrimary: "rgb(1, 100, 227)",
      colorDanger: "rgb(227, 25, 59)",
      borderRadius: "8px",
    });
    // Fields sit on the soft grey of the PIN and code fields, outlined when focused.
    expect(appearance.rules[".Input"]).toMatchObject({ backgroundColor: "rgb(239, 239, 239)" });
    expect(appearance.rules[".Input:focus"]?.["boxShadow"]).toContain("rgb(1, 100, 227)");
  });

  it("keeps an invalid field's text in the ink colour, outlined in red (red on the grey field is under 4.5:1)", () => {
    expect(appearance.rules[".Input--invalid"]).toMatchObject({ color: "rgb(15, 15, 15)" });
    expect(appearance.rules[".Input--invalid"]?.["boxShadow"]).toContain("rgb(227, 25, 59)");
  });

  it("loads no font from another origin (the CSP allows none)", () => {
    expect(appearance.variables["fontFamily"]).not.toMatch(/url\(|https?:/);
    expect(JSON.stringify(appearance)).not.toContain("http");
  });

  it("leaves a token out rather than send Stripe an empty value", () => {
    const sparse = stripeAppearance(() => "");
    expect(Object.values(sparse.variables).every((v) => v !== "")).toBe(true);
  });
});

describe("Payment Element options", () => {
  it("offers Apple Pay and Google Pay where the device has them, and never Link (D-152)", () => {
    expect(PAYMENT_ELEMENT_OPTIONS.wallets).toEqual({
      applePay: "auto",
      googlePay: "auto",
      link: "never",
    });
  });

  it("speaks the page's language", () => {
    expect(stripeLocale("en")).toBe("en");
    expect(stripeLocale("fr")).toBe("fr-CA");
  });
});

describe("mountPaymentElement", () => {
  it("starts Stripe with the publishable key and the page's locale, and mounts one Payment Element", async () => {
    const s = fakeStripe({});
    const container = {} as HTMLElement;
    const appearance = stripeAppearance(read);
    const form = await mountPaymentElement({
      publishableKey: KEY,
      clientSecret: SECRET,
      locale: "fr",
      appearance,
      container,
      hide: () => undefined,
      load: () => Promise.resolve(s.factory),
    });
    // Stripe's sandbox testing assistant (a floating overlay with autofill) never shows here.
    expect(s.factory).toHaveBeenCalledWith(KEY, {
      locale: "fr-CA",
      developerTools: { assistant: { enabled: false } },
    });
    expect(s.start).toHaveBeenCalledWith({
      clientSecret: SECRET,
      appearance,
      locale: "fr-CA",
    });
    expect(s.elements.create).toHaveBeenCalledWith("payment", PAYMENT_ELEMENT_OPTIONS);
    expect(s.element.mount).toHaveBeenCalledWith(container);
    form.setLocale("en");
    expect(s.elements.update).toHaveBeenCalledWith({ locale: "en" });
  });

  it("confirms in place (3D Secure in Stripe's own frame) and comes back to /l/paid only if a redirect is needed", async () => {
    const s = fakeStripe({ paymentIntent: { status: "requires_capture" } });
    const form = await mountPaymentElement({
      publishableKey: KEY,
      clientSecret: SECRET,
      locale: "en",
      appearance: stripeAppearance(read),
      container: {} as HTMLElement,
      hide: () => undefined,
      load: () => Promise.resolve(s.factory),
    });
    expect(await form.confirm("https://heydovo.com")).toEqual({ kind: "confirming" });
    expect(s.confirmPayment).toHaveBeenCalledWith({
      elements: s.elements,
      redirect: "if_required",
      confirmParams: { return_url: "https://heydovo.com/l/paid" },
    });
  });

  it("takes the link token out of the address before Stripe.js loads (D-152 amendment)", async () => {
    const s = fakeStripe({});
    const order: string[] = [];
    await mountPaymentElement({
      publishableKey: KEY,
      clientSecret: SECRET,
      locale: "en",
      appearance: stripeAppearance(read),
      container: {} as HTMLElement,
      hide: () => order.push("hide"),
      load: () => {
        order.push("load");
        return Promise.resolve(s.factory);
      },
    });
    expect(order).toEqual(["hide", "load"]);
  });

  it("refuses to start without a publishable key", async () => {
    await expect(
      mountPaymentElement({
        publishableKey: "",
        clientSecret: SECRET,
        locale: "en",
        appearance: stripeAppearance(read),
        container: {} as HTMLElement,
        load: () => Promise.reject(new Error("must not load")),
      }),
    ).rejects.toThrow();
  });
});

describe("hideTokenFromAddress", () => {
  it("replaces the address with a token-free path under /l/, without a new history entry", () => {
    const replaceState = vi.fn();
    hideTokenFromAddress({ history: { replaceState } } as unknown as Window);
    expect(replaceState).toHaveBeenCalledWith(null, "", TOKEN_FREE_PATH);
    expect(TOKEN_FREE_PATH).toMatch(/^\/l\/[a-z]+$/);
    // A reload lands on a page of its own at that address (src/app/pay/page.tsx), never the invalid link.
    expect(
      existsSync(
        fileURLToPath(new URL(`../src/app/${TOKEN_FREE_PATH.slice(3)}/page.tsx`, import.meta.url)),
      ),
    ).toBe(true);
    // Never a token (43 base64url characters), so a reload shows the invalid link.
    expect(TOKEN_FREE_PATH.length).toBeLessThan(43);
  });
});

describe("confirmOutcome", () => {
  it("an authorised (or captured, or processing) payment waits for the webhook's confirmation", () => {
    for (const status of ["requires_capture", "succeeded", "processing"]) {
      expect(confirmOutcome({ paymentIntent: { status } })).toEqual({ kind: "confirming" });
    }
  });

  it("a decline carries Stripe's own localised message, and whether the form already shows it", () => {
    // card_declined is one Stripe's form shows under the field itself: the page only announces it.
    expect(
      confirmOutcome({
        error: { type: "card_error", code: "card_declined", message: "Your card was declined." },
      }),
    ).toEqual({ kind: "declined", message: "Your card was declined.", shownInForm: true });
    // A code the form does not show (a failed 3D Secure check): the page shows it.
    expect(
      confirmOutcome({
        error: {
          type: "invalid_request_error",
          code: "payment_intent_authentication_failure",
          message: "We are unable to authenticate your payment method.",
        },
      }),
    ).toEqual({
      kind: "declined",
      message: "We are unable to authenticate your payment method.",
      shownInForm: false,
    });
    expect(
      confirmOutcome({ error: { type: "card_error", message: "Your card was declined." } }),
    ).toEqual({ kind: "declined", message: "Your card was declined.", shownInForm: false });
  });

  it("an error on an intent already authorised (a retry after a lost answer) waits for the confirmation", () => {
    expect(
      confirmOutcome({
        error: {
          type: "invalid_request_error",
          code: "payment_intent_unexpected_state",
          message: "x",
          payment_intent: { status: "requires_capture" },
        },
      }),
    ).toEqual({ kind: "confirming" });
  });

  it("only a plain decline is left to the form's own message (the one seen in Stripe's test mode)", () => {
    for (const code of ["expired_card", "incorrect_cvc", "processing_error", "fraudulent"]) {
      expect(confirmOutcome({ error: { type: "card_error", code, message: "m" } })).toEqual({
        kind: "declined",
        message: "m",
        shownInForm: false,
      });
    }
  });

  it("a field Stripe already marks stays as it is; anything else is a generic failure", () => {
    expect(confirmOutcome({ error: { type: "validation_error", message: "x" } })).toEqual({
      kind: "invalid",
    });
    expect(confirmOutcome({ error: { type: "api_error", message: "x" } })).toEqual({
      kind: "failed",
    });
    expect(confirmOutcome({ paymentIntent: { status: "requires_payment_method" } })).toEqual({
      kind: "failed",
    });
    expect(confirmOutcome({})).toEqual({ kind: "failed" });
  });
});

describe("Stripe.js only on the pay flow (D-152, docs/SECURITY.md)", () => {
  it("is imported by the pay flow only: never the PIN, setup, tracking or other pages", () => {
    const dir = fileURLToPath(new URL("../src/components/", import.meta.url));
    const importers = readdirSync(dir).filter((f) =>
      readFileSync(`${dir}${f}`, "utf8").includes('from "../lib/stripe"'),
    );
    expect(importers).toEqual(["PayForm.tsx"]);
    // The pay form is reached from PayFlow alone.
    const users = readdirSync(dir).filter((f) =>
      readFileSync(`${dir}${f}`, "utf8").includes('from "./PayForm"'),
    );
    expect(users).toEqual(["flows-order.tsx"]);
    const order = readFileSync(`${dir}flows-order.tsx`, "utf8");
    expect(order.match(/<PayForm\b/g)).toHaveLength(1);
  });
});
