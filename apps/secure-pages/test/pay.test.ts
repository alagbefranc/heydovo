import { BookingStatus, OrderStatus, WEB_API } from "@heydovo/contracts";
import { describe, expect, it, vi } from "vitest";

import { createApi } from "../src/lib/api";
import {
  PAID_RETURN_PATH,
  UNCHECKED_LOOKS,
  pollStep,
  startPayment,
  uncheckedLooks,
} from "../src/lib/pay";
import { must } from "./helpers";

/**
 * The pay page's rules (D-152): getPaymentSession first; Stripe Checkout (getCheckoutUrl) only when
 * the wallet has no embedded-mode link for this ref (NOT_FOUND), never on any other refusal; each
 * call solves its own Turnstile token (single use); the browser goes only to Stripe's checkout.
 */

const IDEMPOTENCY = "0f8fad5b-d9cb-469f-a165-70867728950e";
const TOKEN = `Abc_def-${"1234567890".repeat(3)}123ab`;
// A made-up client secret of the contract's shape (never a real one).
const SECRET = "pi_3Example000_secret_Example000";

const refusal = (code: string, status = 400) =>
  Response.json({ error: { code, message: "x", requestId: "r" } }, { status });

/** Answers by `service/method`; records every call's path, body and Turnstile token. */
function gateway(answers: Record<string, Response>) {
  const calls: { path: string; body: unknown; turnstile: string | null }[] = [];
  let n = 0;
  const turnstile = vi.fn(() => Promise.resolve(`ts-${String(++n)}`));
  const fetchImpl = vi.fn((url: string, init: RequestInit) => {
    const path = url.replace(/^\/l\/api\//, "");
    calls.push({
      path,
      body: JSON.parse(init.body as string) as unknown,
      turnstile: new Headers(init.headers).get(WEB_API.headers.turnstile),
    });
    return Promise.resolve((answers[path] ?? refusal("NOT_FOUND", 404)).clone());
  });
  const api = createApi({ token: TOKEN, turnstile, fetch: fetchImpl as unknown as typeof fetch });
  return { api, calls, turnstile };
}

const SESSION = "wallet-payments-service/getPaymentSession";
const CHECKOUT = "wallet-payments-service/getCheckoutUrl";

describe("startPayment", () => {
  it("embeds Stripe's form with the session's client secret and amount, and never asks for Checkout", async () => {
    const g = gateway({
      [SESSION]: Response.json({
        clientSecret: SECRET,
        amountCents: 4069,
        expiresAt: "2026-12-05T20:00:00Z",
      }),
    });
    expect(await startPayment(g.api, IDEMPOTENCY)).toEqual({
      ok: true,
      data: { mode: "embedded", clientSecret: SECRET, amountCents: 4069 },
    });
    expect(g.calls.map((c) => c.path)).toEqual([SESSION]);
    // The browser sends nothing the gateway supplies (userId, refType, refId).
    expect(must(g.calls[0]).body).toEqual({});
  });

  it("falls back to Stripe Checkout on NOT_FOUND only, with the action's key and a fresh Turnstile token", async () => {
    const g = gateway({
      [SESSION]: refusal("NOT_FOUND", 404),
      [CHECKOUT]: Response.json({
        url: "https://checkout.stripe.com/c/pay/cs_test_a1",
        expiresAt: "2026-12-05T20:00:00Z",
      }),
    });
    expect(await startPayment(g.api, IDEMPOTENCY)).toEqual({
      ok: true,
      data: { mode: "checkout", url: "https://checkout.stripe.com/c/pay/cs_test_a1" },
    });
    expect(g.calls.map((c) => c.path)).toEqual([SESSION, CHECKOUT]);
    expect(must(g.calls[1]).body).toEqual({ idempotencyKey: IDEMPOTENCY });
    const [first, second] = g.calls.map((c) => c.turnstile);
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(g.turnstile).toHaveBeenCalledTimes(2);
  });

  it.each([
    "LINK_INVALID",
    "LINK_EXPIRED",
    "LINK_USED",
    "CONFLICT",
    "FORBIDDEN",
    "OTP_REQUIRED",
    "RATE_LIMITED",
    "UNAVAILABLE",
    "TURNSTILE_FAILED",
  ])("never falls back to Checkout on %s: the refusal is the page's", async (code) => {
    const g = gateway({ [SESSION]: refusal(code), [CHECKOUT]: Response.json({}) });
    expect(await startPayment(g.api, IDEMPOTENCY)).toEqual({ ok: false, code });
    expect(g.calls.map((c) => c.path)).toEqual([SESSION]);
  });

  it("a network drop on the session call is not a fallback either", async () => {
    const turnstile = vi.fn(() => Promise.resolve("ts"));
    const fetchImpl = vi.fn(() => Promise.reject(new TypeError("offline")));
    const api = createApi({ token: TOKEN, turnstile, fetch: fetchImpl });
    expect(await startPayment(api, IDEMPOTENCY)).toEqual({ ok: false, code: "NETWORK" });
    expect(fetchImpl).toHaveBeenCalledOnce();
  });

  it("passes on the fallback's own refusal, and refuses a checkout URL that is not Stripe's", async () => {
    const conflict = gateway({
      [SESSION]: refusal("NOT_FOUND", 404),
      [CHECKOUT]: refusal("CONFLICT", 409),
    });
    expect(await startPayment(conflict.api, IDEMPOTENCY)).toEqual({ ok: false, code: "CONFLICT" });
    const evil = gateway({
      [SESSION]: refusal("NOT_FOUND", 404),
      [CHECKOUT]: Response.json({ url: "https://evil.example/pay", expiresAt: "x" }),
    });
    expect(await startPayment(evil.api, IDEMPOTENCY)).toEqual({
      ok: false,
      code: "CHECKOUT_URL_REFUSED",
    });
  });

  it("run again (after the texted code, or Try again), each call solves a new Turnstile token", async () => {
    const g = gateway({ [SESSION]: refusal("OTP_REQUIRED", 401) });
    await startPayment(g.api, IDEMPOTENCY);
    await startPayment(g.api, IDEMPOTENCY);
    const tokens = g.calls.map((c) => c.turnstile);
    expect(tokens).toHaveLength(2);
    expect(new Set(tokens).size).toBe(2);
  });
});

describe("pollStep", () => {
  it("waits while the order or booking awaits payment, and on a status this build does not know", () => {
    expect(pollStep("AWAITING_PAYMENT")).toBe("wait");
    expect(pollStep("SOMETHING_NEW")).toBe("wait");
  });

  it("is done only once the webhook confirmed the order or the booking, or it went on from there", () => {
    const done = [
      ...["CONFIRMED", "ACCEPTED", "PREPARING", "READY", "COURIER_ASSIGNED", "PICKED_UP"],
      ...["DELIVERED", "READY_FOR_PICKUP", "COLLECTED", "COMPLETED"],
      ...["BOOKED", "ON_THE_WAY", "STARTED", "FINAL_QUOTE_PENDING", "FINAL_APPROVED", "DONE"],
    ];
    for (const s of done) expect(pollStep(s)).toBe("done");
  });

  it("says it ended when it closed, or went back to a summary (the wallet voids a late hold)", () => {
    const ended = [
      ...["DRAFT", "SUMMARY_SHOWN", "EXPIRED", "FAILED", "DECLINED", "AUTO_CANCELLED"],
      ...["CANCELLED", "DELIVERY_FAILED", "UNCLAIMED", "CANCELLED_LATE", "VENDOR_CANCELLED"],
      "NO_SHOW",
    ];
    for (const s of ended) expect(pollStep(s)).toBe("ended");
  });

  it("covers every order and booking status in the contracts", () => {
    for (const s of [...OrderStatus.options, ...BookingStatus.options]) {
      expect(["wait", "done", "ended"]).toContain(pollStep(s));
      if (s !== "AWAITING_PAYMENT") expect(pollStep(s)).not.toBe("wait");
    }
  });
});

describe('looks at the order that end in "are you a person?" (D-262)', () => {
  /** The count after each of these looks; undefined is one that was answered. */
  const counts = (...looks: (string | undefined)[]) => {
    let count = 0;
    return looks.map((code) => (count = uncheckedLooks(count, code)));
  };

  it("are counted in a row, whether the box was not ticked or nothing answered", () => {
    expect(UNCHECKED_LOOKS).toBe(2);
    expect(counts("TURNSTILE", "TURNSTILE_SILENT")).toEqual([1, 2]);
    expect(counts("TURNSTILE_SILENT", "TURNSTILE")).toEqual([1, 2]);
  });

  it("start again after one that went through, answered or not", () => {
    expect(counts("TURNSTILE", undefined, "TURNSTILE", "TURNSTILE")).toEqual([1, 0, 1, 2]);
    // The person was let through here, and only the answer was lost: asked again, as before.
    for (const code of ["NETWORK", "UNAVAILABLE", "RATE_LIMITED", "TURNSTILE_FAILED"])
      expect(counts("TURNSTILE", code, "TURNSTILE")).toEqual([1, 0, 1]);
  });
});

describe("the return URL", () => {
  it("is the static paid page on this origin, under /l", () => {
    expect(PAID_RETURN_PATH).toBe("/l/paid");
  });
});
