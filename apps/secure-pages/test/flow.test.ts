import { LinkPurpose } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  PAGE_FOR_PURPOSE,
  digitsOnly,
  entryState,
  setupPinStep,
  failureState,
  formatCad,
  inlineError,
  approvableAmount,
  isStripeCheckoutUrl,
  otpPurposeFor,
  tokenFromPath,
  transient,
  validOtp,
  validPin,
} from "../src/lib/flow";

/** A made-up link token (43 base64url characters). */
const TOKEN = `Abc_def-${"1234567890".repeat(3)}123ab`;

describe("tokenFromPath", () => {
  it("takes the token only from /l/<43 base64url characters>", () => {
    expect(tokenFromPath(`/l/${TOKEN}`)).toBe(TOKEN);
    expect(tokenFromPath(`/l/${TOKEN}/`)).toBe(TOKEN);
  });
  it.each([
    "/l/",
    "/l/short",
    `/l/${TOKEN}x`,
    `/l/${TOKEN.slice(1)}!`,
    `/x/${TOKEN}`,
    `/l/a/${TOKEN}`,
    "/l/paid", // the Stripe return pages are never a token (43 characters only)
    "/l/pay-cancelled",
    "/l/pay", // the pay page's address once the token is taken out (D-152)
    "/l/vault", // the Vault's, while a card is added (D-156)
  ])("refuses %s (tampered or malformed)", (path) => {
    expect(tokenFromPath(path)).toBeNull();
  });
});

describe("PAGE_FOR_PURPOSE", () => {
  it("has a page for every link purpose in the contracts", () => {
    for (const purpose of LinkPurpose.options) expect(PAGE_FOR_PURPOSE[purpose]).toBeDefined();
  });
  it("never offers a page for a link that is never texted (passkey_register) or retired (topup)", () => {
    expect(PAGE_FOR_PURPOSE.passkey_register).toBe("invalid");
    expect(PAGE_FOR_PURPOSE.topup).toBe("retired");
  });
  it("opens a Vault link on the Vault page (D-156 item 5)", () => {
    expect(PAGE_FOR_PURPOSE.vault).toBe("vault");
  });
});

describe("setupPinStep (D-147)", () => {
  it("asks for a new PIN only when none is set", () => {
    expect(setupPinStep("not_set")).toBe("new");
  });
  it("asks for the existing PIN whenever one exists, whatever its state", () => {
    for (const state of ["ok", "locked", "reset_required"] as const) {
      expect(setupPinStep(state)).toBe("existing");
    }
  });
});

describe("entryState", () => {
  const view = { purpose: "pin_approve", pinState: "ok" } as const;
  it("opens the approve page normally while the PIN is fine", () => {
    expect(entryState(view, true)).toBe("page");
  });
  it("shows the locked state and the reset path instead of the PIN pad", () => {
    expect(entryState({ ...view, pinState: "locked" }, true)).toBe("locked");
    expect(entryState({ ...view, pinState: "reset_required" }, true)).toBe("reset_required");
  });
  it("keeps the Vault closed while the PIN is locked or must be reset (D-156 item 6)", () => {
    expect(entryState({ purpose: "vault", pinState: "ok" }, true)).toBe("page");
    expect(entryState({ purpose: "vault", pinState: "locked" }, true)).toBe("locked");
    expect(entryState({ purpose: "vault", pinState: "reset_required" }, true)).toBe(
      "reset_required",
    );
  });
  it("never blocks a pay link or a track link on the PIN state", () => {
    expect(entryState({ purpose: "pay_link", pinState: "locked" }, true)).toBe("page");
    expect(entryState({ purpose: "track", pinState: "reset_required" }, true)).toBe("page");
  });
  it("with the Vault page off, a Vault link shows the closed state whatever the PIN, so no PIN is asked (D-156 owner amendment 2026-12-07, item 4)", () => {
    for (const pinState of ["ok", "locked", "reset_required", "not_set"] as const) {
      expect(entryState({ purpose: "vault", pinState }, false)).toBe("vault_closed");
    }
  });
  it("the Vault page's flag changes no other link: the approve page keeps its card list and PIN", () => {
    expect(entryState(view, false)).toBe("page");
    expect(entryState({ ...view, pinState: "locked" }, false)).toBe("locked");
    expect(entryState({ purpose: "pay_link", pinState: "ok" }, false)).toBe("page");
    expect(entryState({ purpose: "setup", pinState: "not_set" }, false)).toBe("page");
  });
});

describe("failureState", () => {
  it.each([
    ["LINK_EXPIRED", "expired"],
    ["LINK_USED", "used"],
    ["LINK_INVALID", "invalid"],
    ["ACCOUNT_FROZEN", "frozen"],
    ["PIN_LOCKED", "locked"],
    ["PIN_RESET_REQUIRED", "reset_required"],
    ["PIN_RESET_HOLD", "reset_hold"],
    ["BLOCKED", "blocked"],
    ["RATE_LIMITED", "slow_down"],
    ["OTP_SEND_LIMIT", "slow_down"],
    ["NETWORK", "retry"],
    ["TURNSTILE", "unchecked"],
    ["TURNSTILE_FAILED", "unchecked"],
    ["TURNSTILE_SILENT", "check_silent"],
    ["INTERNAL_ERROR", "retry"],
    ["SOMETHING_NEW", "retry"],
  ])("%s → %s", (code, state) => {
    expect(failureState(code)).toBe(state);
  });
});

describe("inlineError", () => {
  it("keeps the person on the step for a wrong PIN or code", () => {
    for (const code of [
      "PIN_INCORRECT",
      "OTP_INCORRECT",
      "OTP_EXPIRED",
      "PIN_WEAK",
      "PIN_MISMATCH",
      "PIN_REUSED",
    ])
      expect(inlineError(code)).toBe(true);
    expect(inlineError("LINK_USED")).toBe(false);
  });
});

describe("input rules", () => {
  it("accepts a 4 to 6 digit PIN and a 6 digit code", () => {
    expect(validPin("4821")).toBe(true);
    expect(validPin("482119")).toBe(true);
    expect(validPin("482")).toBe(false);
    expect(validPin("4821190")).toBe(false);
    expect(validOtp("123456")).toBe(true);
    expect(validOtp("12345")).toBe(false);
  });
  it("keeps only digits, up to the limit (paste included)", () => {
    expect(digitsOnly(" 12-34 56 78", 6)).toBe("123456");
    expect(digitsOnly("١٢٣٤", 6)).toBe("");
  });
});

describe("formatCad", () => {
  it("formats integer cents in English and French", () => {
    expect(formatCad(1499, "en")).toBe("$14.99");
    expect(formatCad(1499, "fr")).toBe("14,99 $");
    expect(formatCad(1, "en")).toBe("$0.01");
    expect(formatCad(99_999_999, "en")).toBe("$999,999.99");
  });
  it("refuses anything that is not integer cents", () => {
    expect(() => formatCad(14.99, "en")).toThrow();
  });
});

describe("isStripeCheckoutUrl", () => {
  it("sends the browser only to Stripe's hosted checkout over https", () => {
    expect(isStripeCheckoutUrl("https://checkout.stripe.com/c/pay/cs_test_a1")).toBe(true);
    expect(isStripeCheckoutUrl("http://checkout.stripe.com/c/pay/x")).toBe(false);
    expect(isStripeCheckoutUrl("https://checkout.stripe.com.evil.ca/x")).toBe(false);
    expect(isStripeCheckoutUrl("https://evil.ca/?checkout.stripe.com")).toBe(false);
    expect(isStripeCheckoutUrl("javascript:alert(1)")).toBe(false);
  });
  it("refuses a user name, a password or a port other than the default, as the courier check does", () => {
    expect(isStripeCheckoutUrl("https://checkout.stripe.com:443/c/pay/x")).toBe(true);
    expect(isStripeCheckoutUrl("https://checkout.stripe.com:8443/c/pay/x")).toBe(false);
    expect(isStripeCheckoutUrl("https://user@checkout.stripe.com/c/pay/x")).toBe(false);
    expect(isStripeCheckoutUrl("https://user:pw@checkout.stripe.com/c/pay/x")).toBe(false);
    expect(isStripeCheckoutUrl("https://:pw@checkout.stripe.com/c/pay/x")).toBe(false);
  });
});

describe("otpPurposeFor (the code a link's page asks for, as auth-security's LINK_OTP_PURPOSE)", () => {
  it.each([
    ["setup", "setup"],
    ["pin_reset", "pin_reset"],
    ["muse_link", "muse_link"],
    ["privacy", "privacy"],
    ["unfreeze", "unfreeze"],
    // The first-spend re-check and the factor page's code are `reverify` codes (D-097 item 1).
    ["pin_approve", "reverify"],
    ["factor", "reverify"],
  ] as const)("%s → %s", (purpose, otp) => {
    expect(otpPurposeFor(purpose)).toBe(otp);
  });
  it("gives no code for a link that cannot take one (never a guessed purpose)", () => {
    for (const purpose of ["track", "pay_link", "clients", "not_me", "topup", "vault"] as const)
      expect(otpPurposeFor(purpose)).toBeUndefined();
  });
});

describe("approvableAmount (the amount the PIN approves is the one shown, golden rule 8)", () => {
  const order = { status: "AWAITING_PAYMENT", totals: { totalCents: 4069 } } as const;
  it("is the total when the link and the order agree and the order awaits payment", () => {
    expect(approvableAmount(order, 4069)).toBe(4069);
  });
  it("refuses a total that differs from the link's amount", () => {
    expect(approvableAmount(order, 4070)).toBeNull();
  });
  it("refuses with no amount on the link or no totals on the order", () => {
    expect(approvableAmount(order, undefined)).toBeNull();
    expect(approvableAmount({ status: "AWAITING_PAYMENT" }, 4069)).toBeNull();
  });
  it("refuses an order that no longer awaits payment", () => {
    for (const status of ["CONFIRMED", "EXPIRED", "CANCELLED", "SUMMARY_SHOWN"] as const)
      expect(approvableAmount({ ...order, status }, 4069)).toBeNull();
  });
});

describe("transient (kept on the step, same idempotency key, to try again)", () => {
  it.each([
    "NETWORK",
    "TURNSTILE",
    "TURNSTILE_SILENT",
    "TURNSTILE_FAILED",
    "UNAVAILABLE",
    "INTERNAL_ERROR",
    "RATE_LIMITED",
  ])("%s is transient", (code) => {
    expect(transient(code)).toBe(true);
  });
  it.each(["LINK_USED", "LINK_EXPIRED", "ACCOUNT_FROZEN", "PIN_LOCKED", "OTP_SEND_LIMIT"])(
    "%s is final",
    (code) => {
      expect(transient(code)).toBe(false);
    },
  );
});
