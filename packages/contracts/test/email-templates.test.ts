import { describe, expect, it } from "vitest";

import { EMAIL_SENDERS, EMAIL_TEMPLATES, renderEmail, TEMPLATES } from "../src/templates";

/**
 * Emails sent by notification-service through Cloudflare Email Service (D-076, D-079, D-096 item 1),
 * a registry of their own beside the chat templates: a subject and a plain-text body in English and
 * French, the sender, and the variables masked wherever a copy is kept.
 */

const URL = "https://staging.heydovo.com/l/abc123";

describe("email templates", () => {
  it("are their own registry, never a chat template (they may carry the emailed code)", () => {
    expect(Object.keys(EMAIL_TEMPLATES).sort()).toEqual([
      "email.email_confirm",
      "email.pin_reset",
      "email.security_changed",
      "email.security_code",
    ]);
    for (const key of Object.keys(EMAIL_TEMPLATES)) expect(TEMPLATES).not.toHaveProperty(key);
  });

  it("send from heydovo.com's own addresses only", () => {
    expect(EMAIL_SENDERS).toEqual({
      security: "security@heydovo.com",
      receipts: "receipts@heydovo.com",
      vendors: "vendors@heydovo.com",
      no_reply: "no-reply@heydovo.com",
    });
    for (const def of Object.values(EMAIL_TEMPLATES)) expect(def.from).toBe("security");
  });

  it("the security code: the code and its minutes in both languages, the purpose in words, marked sensitive", () => {
    const def = EMAIL_TEMPLATES["email.security_code"];
    expect(def.sensitiveVars).toEqual(["code"]);
    const en = renderEmail(def, "en", { purpose: "pin_reset", code: "482913", minutes: 10 });
    expect(en.subject).toBe("Your Hey Dovo security code");
    expect(en.text).toContain("482913");
    expect(en.text).toContain("reset your PIN");
    expect(en.text).toContain("10 minutes");
    const fr = renderEmail(def, "fr", { purpose: "unfreeze", code: "482913", minutes: 10 });
    expect(fr.text).toContain("482913");
    expect(fr.text).toContain("débloquer votre compte");
    expect(fr.text).toContain("10 minutes");
    expect(
      renderEmail(def, "en", { purpose: "factor", code: "000001", minutes: 10 }).text,
    ).toContain("change your security settings");
  });

  it("the confirm link: in the body, opened to a page with a button, marked sensitive", () => {
    const def = EMAIL_TEMPLATES["email.email_confirm"];
    expect(def.sensitiveVars).toEqual(["confirmUrl"]);
    for (const locale of ["en", "fr"] as const) {
      const out = renderEmail(def, locale, { confirmUrl: URL, hours: 24 });
      expect(out.text).toContain(URL);
      expect(out.text).toContain("24");
    }
  });

  it("the security change: what changed in plain words and the undo link, marked sensitive", () => {
    const def = EMAIL_TEMPLATES["email.security_changed"];
    expect(def.sensitiveVars).toEqual(["undoUrl"]);
    const en = renderEmail(def, "en", { factor: "passkey", change: "added", undoUrl: URL });
    expect(en.subject).toBe("Your Hey Dovo security settings changed");
    expect(en.text).toContain("A passkey was added");
    expect(en.text).toContain("Not you?");
    expect(en.text).toContain(URL);
    const fr = renderEmail(def, "fr", { factor: "email", change: "removed", undoUrl: URL });
    expect(fr.text).toContain("Une adresse courriel a été retirée");
    expect(fr.text).toContain(URL);
  });

  it("missing or wrong variables fail, and links must be https", () => {
    expect(() =>
      renderEmail(EMAIL_TEMPLATES["email.security_code"], "en", { purpose: "pin_reset" } as never),
    ).toThrow();
    expect(() =>
      renderEmail(EMAIL_TEMPLATES["email.security_code"], "en", {
        purpose: "pin_reset",
        code: "12345",
        minutes: 10,
      }),
    ).toThrow();
    expect(() =>
      renderEmail(EMAIL_TEMPLATES["email.email_confirm"], "en", {
        confirmUrl: "http://staging.heydovo.com/l/x",
        hours: 24,
      }),
    ).toThrow();
  });

  it("subjects are one line, and no email asks for a PIN or shows a keyword", () => {
    const samples = [
      renderEmail(EMAIL_TEMPLATES["email.security_code"], "en", {
        purpose: "pin_reset",
        code: "482913",
        minutes: 10,
      }),
      renderEmail(EMAIL_TEMPLATES["email.email_confirm"], "fr", { confirmUrl: URL, hours: 24 }),
      renderEmail(EMAIL_TEMPLATES["email.security_changed"], "en", {
        factor: "email",
        change: "added",
        undoUrl: URL,
      }),
    ];
    for (const out of samples) {
      expect(out.subject).not.toMatch(/[\r\n]/);
      expect(out.text).not.toMatch(/\b(STOP|ARRÊT|YES|OUI)\b/);
      expect(out.text).not.toMatch(/(enter|type|reply with) your PIN/i);
    }
  });
});
