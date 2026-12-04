import { describe, expect, it } from "vitest";

import { allowSetFrom, filterReply } from "../src/reply-filter";

const OUR_NUMBER = "+14375633122";
const allow = (...texts: string[]) => allowSetFrom(texts);
const ok = (reply: string, set = allow()) =>
  filterReply(reply, { allow: set, ourNumber: OUR_NUMBER });

/** docs/ALGORITHMS.md §23 and BUILD_PLAN step 16 "Done when": the reply filter tests. */
describe("reply filter", () => {
  it("lets an address with a unit number through when both numbers came from the conversation", () => {
    const set = allow("deliver to 1250 Main St unit 4821");
    expect(ok("Deliver to 1250 Main St, unit 4821?", set)).toEqual({ ok: true });
  });

  it("blocks the same unit number when nobody said it (an invented number)", () => {
    expect(ok("Deliver to 1250 Main St, unit 4821?", allow("1250 Main St"))).toEqual({
      ok: false,
      blocked: ["number"],
    });
  });

  it("lets a postal code, totals in both languages, times and dates through", () => {
    for (const reply of [
      "Delivering to R3C 1A1.",
      "Total $1,284.49 with tax.",
      "Total 1 284,49 $ avec taxes.",
      "Total 34,47 $.",
      "Ready by 6:40 pm, or 18h30 tomorrow.",
      "Booked for 2026-12-05.",
      "See you on December 5, 2026.",
      "Order D4821 and booking B123456 are on their way.",
      "Rice 5000 g x2, 1000 ml of oil.",
    ]) {
      expect(ok(reply), reply).toEqual({ ok: true });
    }
  });

  it("blocks digits right after a secret word, even when they are in the allow-set", () => {
    const set = allow("unit 4821");
    for (const reply of [
      "your PIN is 4821",
      "Your pin: 4821",
      "Votre NIP est 4821.",
      "the code 4821 works",
      "OTP 482913",
      "password 4 8 2 1",
      "mot de passe 4821",
    ]) {
      expect(ok(reply, set).ok, reply).toBe(false);
    }
  });

  it("blocks a spaced run of digits nobody said", () => {
    expect(ok("Try 4 8 2 1 at the door.").ok).toBe(false);
  });

  it("blocks long digit runs (a card), other phone numbers and emails; allows our own number", () => {
    expect(ok("Card 4242424242424242 is on file.").ok).toBe(false);
    expect(ok("Call the store at (416) 555-0199.").ok).toBe(false);
    expect(ok("Call +1 416 555 0199").ok).toBe(false);
    expect(ok("Write to ama@example.com").ok).toBe(false);
    expect(ok("Text us at +1 437-563-3122 any time.")).toEqual({ ok: true });
  });

  it("blocks every link in model text, ours and Stripe's included (D-128): only our code adds links", () => {
    for (const reply of [
      "Track it at https://www.ubereats.com/orders/abc",
      "See evil.example/x",
      "More at https://www.heydovo.com/help",
      "See heydovo.com/help",
      "Pay at https://checkout.stripe.com/c/pay/x",
      "Go to https://heydovo.com.evil.io/l/abc",
    ]) {
      expect(ok(reply), reply).toEqual({ ok: false, blocked: ["link"] });
    }
  });

  it("an allowed shape never hides an invented 5-digit run next to it", () => {
    expect(ok("Total $34.47, ref 48213").ok).toBe(false);
  });

  it("review gaps: grouped phone digits, secret words with words between, other digit scripts, any bare host", () => {
    const set = allow("unit 4821");
    for (const reply of ["Call 514 555 12 34", "Call 647.555.12.34"]) {
      expect(ok(reply), reply).toEqual({ ok: false, blocked: ["phone"] });
    }
    for (const reply of [
      "Your PIN is *4821*",
      "PIN number 4821",
      "PIN — 4821",
      "the code (4821)",
    ]) {
      const out = ok(reply, set);
      expect(out.ok, reply).toBe(false);
      expect(out.ok ? [] : out.blocked, reply).toContain("secret_digits");
    }
    expect(ok("Your total is \u0664\u0668\u0662\u0661\u0663")).toMatchObject({ ok: false });
    for (const reply of ["Pay at evil.dev now", "See pay.shop"]) {
      expect(ok(reply), reply).toEqual({ ok: false, blocked: ["link"] });
    }
    // Still fine: a unit number, an address and a total the customer gave.
    expect(
      ok("Unit 4821 at 1250 Main St, total $34.47.", allow("unit 4821, 1250 Main St")),
    ).toEqual({ ok: true });
  });
});
