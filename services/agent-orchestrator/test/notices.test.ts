import { render, SETTINGS_DEFAULTS, TEMPLATES } from "@heydovo/contracts";
import { describe, expect, it } from "vitest";

import {
  capOnly,
  expiresMinutes,
  isStale,
  linkKeyBase,
  linkUsable,
  parseNotice,
  RESET_CAP_CENTS,
  resetHoldVars,
  resetLinkRefusal,
  untilLabel,
} from "../src/notices";
import { parseUpdate, updateFor, waitsForOrderBooking } from "../src/updates";
import type { UpdateEvent } from "../src/updates";

/** Monday 7 Dec 2026, 10:00 in Toronto, 09:00 in Winnipeg. */
const NOW = Date.parse("2026-12-07T15:00:00Z");
const TORONTO = "America/Toronto";
const USER = "0193a4b2-0000-7000-8000-0000000000a1";
const ORDER = "0193a4b2-0000-7000-8000-0000000000d1";

const text = (
  key: "pin.reset_hold" | "pin.locked" | "payment.failed",
  locale: "en" | "fr",
  vars: unknown,
) => render(TEMPLATES[key] as Parameters<typeof render>[0], locale, vars as never).text;

describe("pin.reset_hold: the cap and its end in the customer's own time (D-158 item 3)", () => {
  it("names today, tomorrow or the day, in English and French", () => {
    expect(untilLabel("2026-12-07T22:00:00Z", TORONTO, "en", NOW)).toBe("5:00 p.m. today");
    expect(untilLabel("2026-12-08T20:42:00Z", TORONTO, "en", NOW)).toBe("3:42 p.m. tomorrow");
    expect(untilLabel("2026-12-10T20:42:00Z", TORONTO, "en", NOW)).toBe("Thu, Dec 10, 3:42 p.m.");
    expect(untilLabel("2026-12-07T22:00:00Z", TORONTO, "fr", NOW)).toBe("aujourd'hui à 17 h 00");
    expect(untilLabel("2026-12-08T20:42:00Z", TORONTO, "fr", NOW)).toBe("demain à 15 h 42");
    expect(untilLabel("2026-12-10T20:42:00Z", TORONTO, "fr", NOW)).toBe("jeu. 10 déc. à 15 h 42");
  });

  it("today and tomorrow are the customer's own days, not UTC's", () => {
    // 04:30 UTC on the 8th is still the 7th, 23:30, in Toronto.
    expect(untilLabel("2026-12-08T04:30:00Z", TORONTO, "en", NOW)).toBe("11:30 p.m. today");
    // And in Regina (UTC-6 all year, no daylight time) an hour later in UTC.
    expect(untilLabel("2026-12-08T05:30:00Z", "America/Regina", "en", NOW)).toBe(
      "11:30 p.m. today",
    );
  });

  it("the cap is auth-security's own setting, and the text says it in full", () => {
    expect(RESET_CAP_CENTS).toBe(SETTINGS_DEFAULTS.pinResetCooldownCents);
    const vars = resetHoldVars("2026-12-08T20:42:00Z", TORONTO, "en", NOW, 5_000);
    expect(vars).toEqual({ capCents: 5_000, until: "3:42 p.m. tomorrow" });
    expect(text("pin.reset_hold", "en", vars)).toBe(
      "Because your PIN was changed recently, card payments approved with your PIN are limited to $50.00 in total until 3:42 p.m. tomorrow. An order that would go over that is paid in full with a secure payment link.",
    );
    const fr = resetHoldVars("2026-12-08T20:42:00Z", TORONTO, "fr", NOW, 5_000);
    expect(text("pin.reset_hold", "fr", fr)).toContain("jusqu'à demain à 15 h 42.");
  });

  it("told only when the hold is the reset cap alone: a SIM change's longer hold is never called a $50 limit", () => {
    const at = "2026-12-07T15:00:00.000Z";
    const hours = (h: number) => new Date(Date.parse(at) + h * 3_600_000).toISOString();
    expect(SETTINGS_DEFAULTS.pinResetCooldownHours).toBe(24);
    expect(capOnly(at, hours(24))).toBe(true);
    expect(capOnly(at, hours(24 + 9 / 60))).toBe(true);
    // A SIM change (auth-security, pins.ts): PIN payments blocked 72 hours, then the cap for 24.
    expect(capOnly(at, hours(96))).toBe(false);
    expect(capOnly(at, hours(24 + 11 / 60))).toBe(false);
    expect(capOnly(at, "not a time")).toBe(false);
    expect(capOnly(at, undefined)).toBe(false);
  });

  it("nothing to say without an end in the future, a zone or a cap above zero", () => {
    expect(resetHoldVars(undefined, TORONTO, "en", NOW, 5_000)).toBeUndefined();
    expect(resetHoldVars("2026-12-07T14:59:00Z", TORONTO, "en", NOW, 5_000)).toBeUndefined();
    expect(resetHoldVars("2026-12-08T20:42:00Z", undefined, "en", NOW, 5_000)).toBeUndefined();
    expect(resetHoldVars("2026-12-08T20:42:00Z", TORONTO, "en", NOW, 0)).toBeUndefined();
  });
});

describe("pin.locked: the reset link's minutes", () => {
  it("whole minutes left, at least 1 and at most the template's 120", () => {
    expect(expiresMinutes(new Date(NOW + 15 * 60_000).toISOString(), NOW)).toBe(15);
    expect(expiresMinutes(new Date(NOW + 14.6 * 60_000).toISOString(), NOW)).toBe(14);
    expect(expiresMinutes(new Date(NOW + 10_000).toISOString(), NOW)).toBe(1);
    expect(expiresMinutes(new Date(NOW + 600 * 60_000).toISOString(), NOW)).toBe(120);
    expect(
      text("pin.locked", "en", {
        resetUrl: "https://heydovo.com/l/tok",
        expiresMinutes: expiresMinutes(new Date(NOW + 15 * 60_000).toISOString(), NOW),
      }),
    ).toContain("(expires in 15 min)");
  });

  it("the text's key names the link's token: a retry's fresh token is never dropped by the gateway as a repeat", async () => {
    const event = "0193a4b2-0000-7000-8000-0000000000e1";
    const a = await linkKeyBase(event, "https://heydovo.com/l/aaa");
    expect(a).toMatch(/^ao-ev-0193a4b2-0000-7000-8000-0000000000e1:[0-9a-f]{16}$/);
    expect(await linkKeyBase(event, "https://heydovo.com/l/aaa")).toBe(a);
    expect(await linkKeyBase(event, "https://heydovo.com/l/bbb")).not.toBe(a);
    // Within the contract's IdempotencyKey once the send adds ":out0".
    expect(`${a}:out0`).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it("a link with under a minute left is never texted (a dead link helps no one)", () => {
    expect(linkUsable(new Date(NOW + 60_000).toISOString(), NOW)).toBe(true);
    expect(linkUsable(new Date(NOW + 59_000).toISOString(), NOW)).toBe(false);
    expect(linkUsable(new Date(NOW - 1).toISOString(), NOW)).toBe(false);
    expect(linkUsable("not a time", NOW)).toBe(false);
  });

  it("auth-security's refusals: expected ones are a warning, a broken binding or person an error, anything else is retried", () => {
    // IDEMPOTENCY_KEY_REUSED: a retry's same-key call found the link used or expired.
    for (const code of [
      "CONFLICT",
      "ACCOUNT_FROZEN",
      "RATE_LIMITED",
      "BLOCKED",
      "PIN_RESET_HOLD",
      "IDEMPOTENCY_KEY_REUSED",
    ]) {
      expect(resetLinkRefusal(code), code).toBe("warn");
    }
    expect(resetLinkRefusal("FORBIDDEN")).toBe("error");
    expect(resetLinkRefusal("NOT_FOUND")).toBe("error");
    expect(resetLinkRefusal("UNAVAILABLE")).toBeUndefined();
    expect(resetLinkRefusal("unknown")).toBeUndefined();
  });
});

describe("D-158 item 4: stale PIN and payment events", () => {
  it("over 30 minutes old is stale; an unreadable time counts as stale (nothing fails open)", () => {
    expect(isStale(new Date(NOW - 30 * 60_000).toISOString(), NOW)).toBe(false);
    expect(isStale(new Date(NOW - 30 * 60_000 - 1).toISOString(), NOW)).toBe(true);
    expect(isStale("not a time", NOW)).toBe(true);
  });

  it("a time more than 5 minutes ahead is stale too: our services share one clock, so it is wrong", () => {
    expect(isStale(new Date(NOW + 5 * 60_000).toISOString(), NOW)).toBe(false);
    expect(isStale(new Date(NOW + 5 * 60_000 + 1).toISOString(), NOW)).toBe(true);
  });

  it("parseNotice checks the event against its contract and keeps its time", () => {
    const body = {
      id: "0193a4b2-0000-7000-8000-0000000000e1",
      type: "pin.locked",
      version: 1,
      occurredAt: "2026-12-07T14:50:00.000Z",
      correlationId: "0193a4b2-0000-7000-8000-0000000000c1",
      idempotencyKey: "test-pin-locked-1",
      actor: { kind: "system" },
      data: { userId: USER, attemptsLeft: 0 },
    };
    expect(parseNotice(body)).toMatchObject({
      type: "pin.locked",
      userId: USER,
      occurredAt: "2026-12-07T14:50:00.000Z",
    });
    expect(parseNotice({ ...body, data: { userId: USER, attemptsLeft: 1 } })).toEqual({
      invalid: ["data.attemptsLeft"],
    });
    expect(parseNotice({ ...body, type: "pin.verified" })).toBeUndefined();
  });
});

describe("payment.failed: told only for an order order-booking failed (D-158 item 3)", () => {
  const failed = (data: Record<string, unknown> = {}): UpdateEvent => ({
    id: "0193a4b2-0000-7000-8000-0000000000e2",
    type: "payment.failed",
    correlationId: "0193a4b2-0000-7000-8000-0000000000c2",
    occurredAt: new Date(NOW).toISOString(),
    refId: ORDER,
    data: {
      userId: USER,
      refType: "order",
      refId: ORDER,
      amountCents: 3447,
      method: "link",
      reasonCode: "too_many_declines",
      ...data,
    },
  });
  const facts = (status: string) => ({ vendorName: "Real Store", status });

  it("FAILED: the template with the order's ref, nothing else", () => {
    const update = updateFor(failed(), facts("FAILED"), "D4821", NOW, "en");
    expect(update).toEqual({ key: "payment.failed", vars: { ref: "D4821" } });
    expect(text("payment.failed", "en", update?.vars)).toBe(
      "The payment for order D4821 didn't go through, so nothing was charged and the order won't go ahead. If you still want it, just tell me and I'll set it up again.",
    );
  });

  it("any other status, a booking's ref, a booking or a wallet payment: nothing (an over-cap extra's link fails no order)", () => {
    for (const status of ["AWAITING_PAYMENT", "CONFIRMED", "READY", "CANCELLED", "EXPIRED"]) {
      expect(updateFor(failed(), facts(status), "D4821", NOW, "en")).toBeUndefined();
    }
    expect(updateFor(failed(), undefined, "D4821", NOW, "en")).toBeUndefined();
    expect(updateFor(failed(), facts("FAILED"), "B4823", NOW, "en")).toBeUndefined();
    expect(
      updateFor(failed({ refType: "booking" }), facts("FAILED"), "D4821", NOW, "en"),
    ).toBeUndefined();
    expect(
      updateFor(failed({ method: "wallet" }), facts("FAILED"), "D4821", NOW, "en"),
    ).toBeUndefined();
  });

  it("still AWAITING_PAYMENT means order-booking has not acted on the same event yet: wait for it", () => {
    expect(waitsForOrderBooking(failed(), "AWAITING_PAYMENT")).toBe(true);
    expect(waitsForOrderBooking(failed(), "FAILED")).toBe(false);
    expect(waitsForOrderBooking(failed(), "CONFIRMED")).toBe(false);
    expect(waitsForOrderBooking(failed({ method: "wallet" }), "AWAITING_PAYMENT")).toBe(false);
  });

  it("parseUpdate reads payment.failed's refId and time", () => {
    const parsed = parseUpdate({
      id: "0193a4b2-0000-7000-8000-0000000000e3",
      type: "payment.failed",
      version: 1,
      occurredAt: "2026-12-07T14:59:00.000Z",
      correlationId: "0193a4b2-0000-7000-8000-0000000000c3",
      idempotencyKey: "test-payment-failed-1",
      actor: { kind: "system" },
      data: failed().data,
    });
    expect(parsed).toMatchObject({ refId: ORDER, occurredAt: "2026-12-07T14:59:00.000Z" });
  });
});
