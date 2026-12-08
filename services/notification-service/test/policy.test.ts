import { describe, expect, it } from "vitest";

import { decideSend, withMarketingFooter } from "../src/policy";

/**
 * Who may be sent what, and when (CASL, quiet hours; services/notification-service/CLAUDE.md
 * Rules, §17): marketing only with express consent and always with the STOP line; transactional
 * and security messages never carry it and need no marketing consent; quiet hours hold back what
 * can wait, never a security message, nor a new-order alert while the location is open.
 */

// 2026-12-03 03:00 UTC is 22:00 in Toronto (EST, UTC-5): inside 21:00-08:00.
const NIGHT = Date.parse("2026-12-03T03:00:00.000Z");
// 2026-12-03 17:00 UTC is 12:00 in Toronto.
const NOON = Date.parse("2026-12-03T17:00:00.000Z");
const QUIET = { start: "21:00", end: "08:00", timeZone: "America/Toronto" };

describe("decideSend", () => {
  it("marketing needs express consent: none recorded or withdrawn is skipped", () => {
    expect(decideSend({ kind: "marketing", marketingConsent: undefined, now: NOON })).toEqual({
      action: "skip",
      reason: "no_marketing_consent",
    });
    expect(decideSend({ kind: "marketing", marketingConsent: false, now: NOON })).toEqual({
      action: "skip",
      reason: "no_marketing_consent",
    });
    expect(decideSend({ kind: "marketing", marketingConsent: true, now: NOON })).toEqual({
      action: "send",
      footer: true,
    });
  });

  it("transactional and security messages need no marketing consent and carry no STOP line", () => {
    for (const kind of ["transactional", "security"] as const) {
      expect(decideSend({ kind, marketingConsent: false, now: NOON })).toEqual({
        action: "send",
        footer: false,
      });
    }
  });

  it("quiet hours hold marketing and transactional messages until they end, in the recipient's zone", () => {
    const held = decideSend({ kind: "transactional", now: NIGHT, quiet: QUIET });
    expect(held).toEqual({ action: "defer", until: Date.parse("2026-12-03T13:00:00.000Z") });
    expect(
      decideSend({ kind: "marketing", marketingConsent: true, now: NIGHT, quiet: QUIET }),
    ).toMatchObject({ action: "defer" });
    expect(decideSend({ kind: "transactional", now: NOON, quiet: QUIET })).toEqual({
      action: "send",
      footer: false,
    });
  });

  it("security messages and new-order alerts at an open location go at once, even in quiet hours", () => {
    expect(decideSend({ kind: "security", now: NIGHT, quiet: QUIET })).toEqual({
      action: "send",
      footer: false,
    });
    expect(
      decideSend({ kind: "vendor_new_order", locationOpen: true, now: NIGHT, quiet: QUIET }),
    ).toEqual({ action: "send", footer: false });
    expect(
      decideSend({ kind: "vendor_new_order", locationOpen: false, now: NIGHT, quiet: QUIET }),
    ).toMatchObject({ action: "defer" });
  });

  it("a window inside one day (13:00-14:00) works too", () => {
    const lunch = { start: "12:00", end: "13:00", timeZone: "America/Toronto" };
    expect(decideSend({ kind: "transactional", now: NOON, quiet: lunch })).toEqual({
      action: "defer",
      until: Date.parse("2026-12-03T18:00:00.000Z"),
    });
  });
});

describe("withMarketingFooter", () => {
  it("adds marketing.footer_stop, the only keyword line, in the message's language", () => {
    expect(withMarketingFooter("Fresh plantain this week.", "en")).toBe(
      "Fresh plantain this week.\nReply STOP to unsubscribe",
    );
    expect(withMarketingFooter("Plantain frais cette semaine.", "fr")).toContain("ARRÊT");
  });
});
