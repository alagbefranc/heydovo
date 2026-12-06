import { describe, expect, it } from "vitest";

import { MESSAGES, fill } from "../src/lib/i18n";

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

describe("MESSAGES", () => {
  const en = MESSAGES.en as Record<string, string>;
  const fr = MESSAGES.fr as Record<string, string>;

  it("has the same keys in English and French", () => {
    expect(Object.keys(fr).sort()).toEqual(Object.keys(en).sort());
  });

  it.each(Object.keys(MESSAGES.en))("%s: not blank, same placeholders in both", (key) => {
    expect(en[key]?.trim()).not.toBe("");
    expect(fr[key]?.trim()).not.toBe("");
    expect(placeholders(fr[key] ?? "")).toEqual(placeholders(en[key] ?? ""));
  });

  it("French puts a no-break space (U+00A0) before ? ! : ; and never a plain one", () => {
    for (const [key, value] of Object.entries(fr)) {
      expect(value, key).not.toMatch(/ [?!:;»]/);
      expect(value, key).not.toMatch(/« /);
    }
  });

  it("no copy asks anyone to type a command word, and none carries an emoji", () => {
    for (const value of [...Object.values(en), ...Object.values(fr)]) {
      expect(value).not.toMatch(/\b(reply|type|répondez|tapez)\s+[A-Z]{2,}\b/);
      expect(value).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });

  it("the PIN reset notice names the 24-hour limit and that pay links still work (D-076, D-089)", () => {
    expect(en["resetDoneBody"]).toMatch(/24 hours/);
    expect(en["resetDoneBody"]).toMatch(/payment link/i);
    expect(fr["resetDoneBody"]).toMatch(/24\u00a0heures/);
  });

  it("the Vault's 'not ready yet' page says nothing changed and pay links still work (D-156 item 5)", () => {
    expect(en["notReadyTitle"]).toMatch(/not ready/i);
    expect(en["notReadyBody"]).toMatch(/nothing on your account has changed/i);
    expect(en["notReadyBody"]).toMatch(/secure link/i);
    expect(fr["notReadyBody"]).toMatch(/lien sécurisé/);
  });
});

describe("Stripe return pages (/l/paid, /l/pay-cancelled)", () => {
  it.each([
    "paidTitle",
    "paidBody",
    "payCancelledTitle",
    "payCancelledBody",
    "payReloadTitle",
    "payReloadBody",
  ])("%s exists in English and French", (key) => {
    expect((MESSAGES.en as Record<string, string>)[key]?.trim()).toBeTruthy();
    expect((MESSAGES.fr as Record<string, string>)[key]?.trim()).toBeTruthy();
  });
});

describe("/l/pay after a reload (D-152 owner amendment, 2026-12-05)", () => {
  it("says a payment may already be done, never the invalid link's wording", () => {
    const { en, fr } = MESSAGES;
    expect(en.payReloadTitle).toBe("Check with Dovo");
    expect(en.payReloadBody).toBe(
      "If you already paid, Dovo will text you to confirm. If not, ask Dovo for a new link.",
    );
    expect(fr.payReloadTitle).toBe("Vérifiez auprès de Dovo");
    expect(fr.payReloadBody).toBe(
      "Si vous avez déjà payé, Dovo vous écrira pour confirmer. Sinon, demandez un nouveau lien à Dovo.",
    );
    expect(en.payReloadBody).not.toBe(en.invalidBody);
  });
});

describe("fill", () => {
  it("puts values into their placeholders and leaves text otherwise alone", () => {
    expect(fill("Approve {amount}", { amount: "$4.00" })).toBe("Approve $4.00");
    expect(fill("No {x}", {})).toBe("No {x}");
  });
});
