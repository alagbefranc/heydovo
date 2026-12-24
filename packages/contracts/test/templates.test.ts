import { describe, expect, it } from "vitest";
import { z } from "zod";

import {
  ALL_TEMPLATES,
  FRENCH_COPY,
  money,
  render,
  TEMPLATE_TODO,
  TEMPLATES,
  type TemplateDef,
} from "../src/templates";
import { TEMPLATE_FIXTURES } from "./fixtures/templates";

const CUSTOMER_KEYS = [
  "summary.product",
  "summary.booking",
  "confirm.pin_link",
  "confirm.pay_link",
  "order.confirmed",
  "order.accepted",
  "order.ready_pickup",
  "delivery.picked_up",
  "delivery.arriving",
  "order.delivered",
  "booking.confirmed",
  "booking.on_the_way",
  "booking.started",
  "booking.final_quote",
  "booking.done",
  "order.cancelled",
  "refund.issued",
  "payment.failed",
  "wallet.low_balance",
  "pin.locked",
  "pin.reset_hold",
  "cancel.confirm",
  "secret.exposed_warning",
  "secret.otp_in_chat",
  "secret.reminder",
  "secret.number_hidden",
  "emergency.safety_first",
  "handoff.started",
  "handoff.ended",
  "error.generic",
  "security.was_this_you",
  "security.frozen",
  "security.unfrozen",
  "security.not_me_link",
  "muse.linked",
  "muse.unlinked",
  "muse.link_sent",
  "delivery.short_delay",
  "delivery.no_courier",
  "marketing.footer_stop",
  "messaging.start_confirmed",
  "messaging.help",
  "onboarding.welcome",
  "onboarding.ask_name",
  "onboarding.not_served",
  "onboarding.setup_link",
  "onboarding.vault_offer",
  "vault.link",
];

const VENDOR_KEYS = [
  "vendor.new_order",
  "vendor.new_booking",
  "vendor.order_reminder",
  "vendor.accepted_ready_prompt",
  "vendor.already_done",
  "vendor.late_reply",
  "vendor.order_cancelled",
  "vendor.pause_confirm",
  "vendor.paused",
  "vendor.resumed",
  "vendor.stepup_code_required",
  "vendor.help",
  "vendor.which_do_you_mean",
  "vendor.payout_sent",
  "vendor.document_expiring",
];

const LOCALES = ["en", "fr"] as const;

/** "This wasn't me" as a secure link in the plain form: the email copy and the vendor alerts. */
const NOT_ME_LINK_KEYS = [
  "security.not_me_link",
  "vendor.paused",
  "vendor.resumed",
  "vendor.stepup_code_required",
];

/** Customer "Was this you?" alerts (docs/CONVERSATION.md §6): buttons when rich, a coded reply when plain. */
const WAS_THIS_YOU_KEYS = ["security.was_this_you", "security.unfrozen", "muse.linked"];

/** The only templates that may show a keyword: the marketing opt-out line and the opt-in reply (D-113). */
const STOP_FOOTER = "marketing.footer_stop";
const START_CONFIRMED = "messaging.start_confirmed";
const KEYWORD_ALLOWED = [STOP_FOOTER, START_CONFIRMED];

/**
 * Words no template may ask anyone to type (docs/CONVERSATION.md §1.1, §5). Typed, they still work
 * silently. STOP / ARRÊT appear only in the marketing footer.
 */
const KEYWORDS = [
  "YES",
  "NO",
  "CHANGE",
  "CANCEL",
  "PICKUP",
  "MORE",
  "HELP",
  "AGENT",
  "BALANCE",
  "START",
  "STOP",
  "OUI",
  "NON",
  "MODIFIER",
  "ANNULER",
  "RAMASSAGE",
  "PLUS",
  "AIDE",
  "SOLDE",
  "REPRENDRE",
  "ARRÊT",
  "READY",
  "PICKED",
  "PAUSE",
  "RESUME",
  "PRÊT",
  "REMIS",
];
const keywordPattern = (words: readonly string[]) =>
  new RegExp(`(?<![\\p{L}\\p{N}])(?:${words.join("|")})(?![\\p{L}\\p{N}])`, "u");
const KEYWORD = keywordPattern(KEYWORDS);
/** The opt-in reply may show STOP / ARRÊT (its opt-out line), and no other keyword. */
const KEYWORD_BUT_STOP = keywordPattern(KEYWORDS.filter((w) => w !== "STOP" && w !== "ARRÊT"));
const STOP_INSTRUCTION = /^(?:Reply STOP|Répondez ARRÊT)$/u;

/** "Reply X" / "Répondez X" where X starts with a capital or a digit: allowed only for a reply code. */
const REPLY_INSTRUCTION =
  /(?<!\p{L})(?:[Rr]eply|[Rr]épondez)\s+(?:with\s+|avec\s+)?[«"“']?\s*[\p{Lu}\p{N}][^\s.?!,»"”]*/gu;
const CODE_REPLY = /^(?:[Rr]eply with|[Rr]épondez avec) [ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}$/u;

/** A string shaped like a 3-character reply code. */
const CODE_SHAPED = /(?<![\p{L}\p{N}])[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{3}(?![\p{L}\p{N}])/u;

const fixtures = TEMPLATE_FIXTURES as Record<
  string,
  { valid: readonly unknown[]; invalid: readonly unknown[] }
>;

function shapeOf(def: TemplateDef): Record<string, z.ZodType> {
  if (!(def.vars instanceof z.ZodObject)) throw new Error(`${def.key}: vars must be an object`);
  return def.vars.shape;
}

function renderAny(def: TemplateDef, locale: "en" | "fr", vars: unknown) {
  return render(def, locale, vars);
}

function validOf(key: string): Record<string, unknown>[] {
  const entry = fixtures[key];
  if (entry === undefined) throw new Error(`no fixtures for ${key}`);
  return entry.valid as Record<string, unknown>[];
}

/** Every rendered text (plain and rich) of every valid fixture, in both languages. */
function allTexts(def: TemplateDef): string[] {
  return validOf(def.key).flatMap((vars) =>
    LOCALES.flatMap((locale) => {
      const out = renderAny(def, locale, vars);
      return [out.text, ...(out.rich ? [out.rich.text] : [])];
    }),
  );
}

describe("template registry", () => {
  it("summary payment line (D-134): the saved card by brand and last four, a link, and points on their own", () => {
    const base = {
      vendorName: "Mama's Market",
      items: [{ name: "Garri", qty: 1, unitPriceCents: 899 }],
      fulfilment: { kind: "pickup" as const, address: "1 Main St", ready: "in about 20 min" },
      serviceFeeCents: 250,
      taxCents: 0,
      totalCents: 1149,
    };
    const t = TEMPLATES["summary.product"];
    expect(
      render(t, "en", { ...base, payment: { kind: "card", brand: "Visa", last4: "4242" } }).text,
    ).toContain("Pay with Visa •••• 4242, approved with your PIN.");
    expect(render(t, "fr", { ...base, payment: { kind: "link" }, pointsCents: 300 }).text).toMatch(
      /Points utilisés : 3,00\s\$\. Paiement par lien sécurisé\./u,
    );
    expect(
      t.vars.safeParse({ ...base, payment: { kind: "card", brand: "Visa", last4: "42" } }).success,
    ).toBe(false);
    expect(
      t.vars.safeParse({ ...base, payment: { kind: "wallet", balanceCents: 6000 } }).success,
    ).toBe(false);
  });

  it("has exactly the 63 documented keys", () => {
    expect(Object.keys(TEMPLATES).sort()).toEqual([...CUSTOMER_KEYS, ...VENDOR_KEYS].sort());
    expect(ALL_TEMPLATES).toHaveLength(63);
  });

  it("puts each key in the right audience", () => {
    for (const def of ALL_TEMPLATES) {
      expect(def.audience, def.key).toBe(def.key.startsWith("vendor.") ? "vendor" : "customer");
    }
  });

  it("has no TODO key that is also a real key, and no duplicate TODO", () => {
    const todoKeys = TEMPLATE_TODO.map((todo) => todo.key);
    expect(new Set(todoKeys).size).toBe(todoKeys.length);
    for (const key of todoKeys) expect(Object.keys(TEMPLATES), key).not.toContain(key);
    for (const required of [
      "otp.code",
      "order.substitution_offer",
      "order.vendor_declined",
      "task.working_on_it",
    ]) {
      expect(todoKeys).toContain(required);
    }
    for (const renamed of ["booking.completed", "order.declined"]) {
      expect(todoKeys).not.toContain(renamed);
    }
    for (const todo of TEMPLATE_TODO) {
      expect(todo.step, todo.key).toBeGreaterThanOrEqual(1);
      expect(todo.step, todo.key).toBeLessThanOrEqual(23);
      expect(todo.why.length, todo.key).toBeGreaterThan(10);
    }
  });

  it("has a fixture entry with 1 valid and 2 invalid examples for every key", () => {
    expect(Object.keys(fixtures).sort()).toEqual(Object.keys(TEMPLATES).sort());
    for (const [key, entry] of Object.entries(fixtures)) {
      expect(entry.valid.length, key).toBeGreaterThanOrEqual(1);
      expect(entry.invalid.length, key).toBeGreaterThanOrEqual(2);
    }
  });

  it("marks French as not yet reviewed", () => {
    expect(FRENCH_COPY).toEqual({
      reviewedByNativeSpeaker: false,
      wordsToConfirm: ["RAMASSAGE", "PLUS", "REPRENDRE", "PRÊT", "REMIS", "AIDE", "PAS MOI"],
    });
  });
});

describe.each(ALL_TEMPLATES.map((def) => [def.key, def] as const))("%s", (key, def) => {
  it("renders every valid fixture in English and French", () => {
    for (const vars of validOf(key)) {
      const en = renderAny(def, "en", vars);
      const fr = renderAny(def, "fr", vars);
      expect(en.text).not.toBe(fr.text);
      for (const out of [en, fr]) {
        const texts = [out.text, ...(out.rich ? [out.rich.text] : [])];
        for (const t of texts) {
          expect(t.trim().length).toBeGreaterThan(0);
          expect(t).not.toMatch(/undefined|null|NaN|\[object/);
        }
        expect(out.text.length, out.text).toBeLessThanOrEqual(640);
        if (out.rich) expect(out.rich.text.length).toBeLessThanOrEqual(1024);
      }
      if (en.rich && fr.rich) expect(en.rich.text).not.toBe(fr.rich.text);
    }
  });

  it("rejects every invalid fixture", () => {
    const entry = fixtures[key];
    for (const vars of entry?.invalid ?? []) {
      expect(() => renderAny(def, "en", vars), JSON.stringify(vars)).toThrow();
    }
  });

  it("takes no PIN, OTP or card, and never asks for one", () => {
    for (const name of Object.keys(shapeOf(def))) {
      expect(name.toLowerCase()).not.toMatch(/pin$|^pin|otp|card/);
    }
    for (const t of allTexts(def)) {
      expect(t).not.toMatch(
        /\b(?:send|text|reply with|type|give)\s+(?:me\s+|us\s+)?your\s+(?:pin|otp|code|card)/i,
      );
      expect(t).not.toMatch(
        /\b(?:envoyez|écrivez|tapez|donnez)(?:-moi|-nous)?\s+votre\s+(?:nip|code|carte)/i,
      );
    }
  });

  it("lists only real variables as sensitive", () => {
    const names = Object.keys(shapeOf(def));
    for (const name of def.sensitiveVars) expect(names).toContain(name);
  });

  it("accepts only https links", () => {
    const shape = shapeOf(def);
    const linkVars = Object.keys(shape).filter((name) => /url$/i.test(name));
    for (const name of linkVars) {
      const base = validOf(key)[0] ?? {};
      for (const bad of [
        "http://heydovo.com/l/abc",
        "javascript:alert(1)",
        "ftp://heydovo.com/x",
        "heydovo.com/l/abc",
      ]) {
        expect(() => renderAny(def, "en", { ...base, [name]: bad }), `${name}=${bad}`).toThrow();
      }
      expect(() =>
        renderAny(def, "en", { ...base, [name]: "https://heydovo.com/l/abc" }),
      ).not.toThrow();
    }
  });

  it("keeps button labels short in both languages", () => {
    for (const button of def.rich?.buttons ?? []) {
      for (const label of [button.label.en, button.label.fr]) {
        expect(label.length, label).toBeGreaterThan(0);
        expect(label.length, label).toBeLessThanOrEqual(20);
      }
    }
  });

  if (key === START_CONFIRMED) {
    it("asks for no keyword but STOP / ARRÊT (its opt-out line)", () => {
      for (const t of allTexts(def)) {
        expect(t).not.toMatch(KEYWORD_BUT_STOP);
        for (const instruction of t.match(REPLY_INSTRUCTION) ?? []) {
          expect(instruction, t).toMatch(STOP_INSTRUCTION);
        }
      }
    });
  }

  if (!KEYWORD_ALLOWED.includes(key)) {
    it("never asks anyone to type a keyword", () => {
      for (const t of allTexts(def)) {
        expect(t).not.toMatch(KEYWORD);
        for (const instruction of t.match(REPLY_INSTRUCTION) ?? []) {
          expect(instruction, t).toMatch(CODE_REPLY);
        }
      }
    });
  }

  if (NOT_ME_LINK_KEYS.includes(key)) {
    it("offers 'This wasn't me': a button when rich, a link when plain", () => {
      expect(Object.keys(shapeOf(def))).toContain("notMeUrl");
      expect(def.rich?.buttons.map((b) => b.kind)).toContain("not_me");
      for (const vars of validOf(key)) {
        for (const locale of LOCALES) {
          const out = renderAny(def, locale, vars);
          expect(out.text).toContain(String(vars["notMeUrl"]));
          expect(out.rich?.text).not.toContain(String(vars["notMeUrl"]));
        }
      }
    });
  }

  if (WAS_THIS_YOU_KEYS.includes(key)) {
    it("asks 'Was this you?': two buttons when rich, the `not_me` link when plain, no code (D-074)", () => {
      const shape = Object.keys(shapeOf(def));
      expect(shape).not.toContain("code");
      expect(shape).toContain("notMeUrl");
      expect(def.sensitiveVars).not.toContain("code");
      expect(def.rich?.buttons.map((b) => b.kind)).toEqual(["was_me", "not_me"]);
      expect(def.rich?.buttons.map((b) => b.label.en)).toEqual([
        "Yes, it was me",
        "That wasn't me",
      ]);
      expect(def.vars.safeParse({ ...validOf(key)[0], code: "4F9" }).success).toBe(false);
      for (const vars of validOf(key)) {
        const en = renderAny(def, "en", vars);
        const fr = renderAny(def, "fr", vars);
        expect(en.text).toContain("Was this you?");
        expect(en.rich?.text).toContain("Was this you?");
        expect(fr.text).toContain("Était-ce vous?");
        expect(fr.rich?.text).toContain("Était-ce vous?");
        const url = String(vars["notMeUrl"]);
        expect(en.text).toContain(`If it wasn't you, tap this secure link: ${url}`);
        expect(fr.text).toContain(`Si ce n'était pas vous, touchez ce lien sécurisé : ${url}`);
        for (const out of [en, fr]) {
          expect(out.text).not.toMatch(/not me|pas moi|reply|répondez/i);
          expect(out.rich?.text).not.toContain(url);
          expect(out.text).not.toMatch(/unlock|débloqu/i);
        }
      }
    });
  }
});

describe("customer templates", () => {
  const customerDefs = ALL_TEMPLATES.filter((def) => def.audience === "customer");

  it("order.ready_pickup marks its pickup code sensitive", () => {
    expect(TEMPLATES["order.ready_pickup"].sensitiveVars).toEqual(["pickupCode"]);
    for (const def of ALL_TEMPLATES) {
      if (def.key !== "order.ready_pickup") {
        expect(Object.keys(shapeOf(def)), def.key).not.toContain("pickupCode");
      }
    }
  });

  it("no customer template takes a typed code any more (D-074, D-081 A2)", () => {
    expect(customerDefs.filter((def) => "code" in shapeOf(def)).map((def) => def.key)).toEqual([]);
  });

  it("only security.not_me_link and the 'Was this you?' alerts take a 'not me' link", () => {
    expect(
      customerDefs
        .filter((def) => "notMeUrl" in shapeOf(def))
        .map((def) => def.key)
        .sort(),
    ).toEqual(["security.not_me_link", ...WAS_THIS_YOU_KEYS].sort());
  });

  it("STOP / ARRÊT appear only in the marketing footer and the opt-in reply", () => {
    const def = TEMPLATES[STOP_FOOTER];
    expect(render(def, "en", {}).text).toBe("Reply STOP to unsubscribe");
    expect(render(def, "fr", {}).text).toBe("Répondez ARRÊT pour vous désabonner");
    const optIn = TEMPLATES["messaging.start_confirmed"];
    expect(render(optIn, "en", {}).text).toContain("Reply STOP to unsubscribe");
    expect(render(optIn, "fr", {}).text).toContain("Répondez ARRÊT pour vous désabonner");
    for (const other of ALL_TEMPLATES.filter((d) => !KEYWORD_ALLOWED.includes(d.key))) {
      for (const t of allTexts(other)) expect(t, other.key).not.toMatch(/STOP|ARRÊT/);
    }
  });

  it("summary.product keeps every required detail and ends with a natural question", () => {
    for (const vars of validOf("summary.product")) {
      const v = TEMPLATES["summary.product"].vars.parse(vars);
      for (const locale of LOCALES) {
        const out = render(TEMPLATES["summary.product"], locale, v);
        for (const t of [out.text, out.rich?.text ?? ""]) {
          expect(t).toContain(v.vendorName);
          for (const item of v.items) {
            expect(t).toContain(item.name);
            expect(t).toContain(money(item.unitPriceCents, locale));
          }
          expect(t).toContain(money(v.serviceFeeCents, locale));
          expect(t).toContain(money(v.taxCents, locale));
          expect(t).toContain(money(v.totalCents, locale));
          if (v.fulfilment.kind === "delivery") {
            expect(t).toContain(money(v.fulfilment.feeCents, locale));
            expect(t).toContain(v.fulfilment.eta);
          } else {
            expect(t).toContain(v.fulfilment.address);
            expect(t).toContain(v.fulfilment.ready);
            expect(t).toMatch(locale === "en" ? /No delivery fee/ : /Pas de frais de livraison/);
          }
          expect(t).toMatch(locale === "en" ? /PIN|secure link/ : /NIP|lien sécurisé/);
          expect(t.trimEnd()).toMatch(/\?$/);
          expect(t).not.toMatch(KEYWORD);
        }
        expect(out.text).toMatch(locale === "en" ? /Service fee \$2\.50/ : /Frais de service 2,50/);
        expect(out.text).toMatch(locale === "en" ? /change something/ : /changer quelque chose/);
        expect(out.text).toMatch(locale === "en" ? /not go ahead/ : /ne pas commander/);
        if (v.fulfilment.kind === "delivery") {
          for (const t of [out.text, out.rich?.text ?? ""]) {
            expect(t).toMatch(locale === "en" ? /pick it up yourself/ : /récupérer vous-même/);
          }
        }
      }
    }
  });

  it("summary.product renders the documented delivery sample naturally", () => {
    expect(renderAny(TEMPLATES["summary.product"], "en", validOf("summary.product")[0]).text).toBe(
      "Mama's Market: Garri 2 kg x2 at $8.99 each, Palm Oil 1 L at $7.49. Delivery $6.50, about 45 min. Service fee $2.50. Tax $1.17. Total $35.64. Pay with Visa •••• 4242, approved with your PIN. If you'd rather pick it up yourself, change something or not go ahead, just say so. Want me to place the order?",
    );
  });

  it("summary.booking keeps every required detail and ends with a natural question", () => {
    for (const vars of validOf("summary.booking")) {
      const v = TEMPLATES["summary.booking"].vars.parse(vars);
      for (const locale of LOCALES) {
        const out = render(TEMPLATES["summary.booking"], locale, v);
        for (const t of [out.text, out.rich?.text ?? ""]) {
          for (const part of [v.vendorName, v.service, v.slot]) expect(t).toContain(part);
          for (const cents of [v.calloutFeeCents, v.serviceFeeCents, v.taxCents, v.totalCents]) {
            expect(t).toContain(money(cents, locale));
          }
          expect(t).toMatch(locale === "en" ? /No delivery fee/ : /Pas de frais de livraison/);
          expect(t).toMatch(locale === "en" ? /needs your OK/ : /demande votre accord/);
          expect(t).toMatch(locale === "en" ? /PIN|secure link/ : /NIP|lien sécurisé/);
          expect(t.trimEnd()).toMatch(/\?$/);
        }
        expect(out.text).toMatch(locale === "en" ? /change something/ : /changer quelque chose/);
      }
    }
  });

  it("booking.final_quote points to the page for the OK, offers a person, and asks nothing in chat (D-166 item 18)", () => {
    for (const vars of validOf("booking.final_quote")) {
      const en = renderAny(TEMPLATES["booking.final_quote"], "en", vars);
      const fr = renderAny(TEMPLATES["booking.final_quote"], "fr", vars);
      expect(en.text).toContain("Nothing more is charged without your OK.");
      expect(fr.text).toContain("Rien de plus n'est facturé sans votre accord.");
      expect(en.text).toContain("person");
      expect(fr.text).toContain("personne");
      const url = (vars as { url: string }).url;
      expect(en.text.trimEnd().endsWith(url)).toBe(true);
      expect(fr.text.trimEnd().endsWith(url)).toBe(true);
      for (const t of [en.text, en.rich?.text ?? "", fr.text, fr.rich?.text ?? ""]) {
        expect(t).not.toMatch(/\?/);
      }
      expect(en.rich?.buttons.map((b) => b.kind)).toEqual(["open_link"]);
    }
  });

  it("error.generic and muse.link_sent say a person can help", () => {
    for (const key of ["error.generic", "muse.link_sent"] as const) {
      for (const vars of validOf(key)) {
        expect(renderAny(TEMPLATES[key], "en", vars).text).toContain("a person");
        expect(renderAny(TEMPLATES[key], "fr", vars).text).toContain("une personne");
      }
    }
  });

  describe("card payments approved with the PIN, never a wallet (D-089, D-158 item 3)", () => {
    const textsOf = (key: "pin.locked" | "pin.reset_hold", locale: "en" | "fr") =>
      validOf(key).flatMap((vars) => {
        const out = renderAny(TEMPLATES[key], locale, vars);
        return [out.text, ...(out.rich ? [out.rich.text] : [])];
      });

    it.each(["pin.locked", "pin.reset_hold"] as const)("%s says what the PIN pays for", (key) => {
      for (const text of textsOf(key, "en")) {
        expect(text).toContain("card payments approved with your PIN");
        expect(text).not.toMatch(/wallet/i);
      }
      for (const text of textsOf(key, "fr")) {
        expect(text).toContain("paiements par carte approuvés avec votre NIP");
        expect(text).not.toMatch(/portefeuille/i);
      }
    });

    it("pin.locked says a one-time payment link still works, plain and rich", () => {
      const def = TEMPLATES["pin.locked"];
      const vars = { resetUrl: "https://heydovo.com/l/reset-token", expiresMinutes: 15 };
      const en = renderAny(def, "en", vars);
      const fr = renderAny(def, "fr", vars);
      expect(en.text).toBe(
        "Your PIN is locked after too many wrong tries, so card payments approved with your PIN are paused. One-time payment links still work. To unlock, set a new PIN on this secure page: https://heydovo.com/l/reset-token (expires in 15 min).",
      );
      expect(en.rich?.text).toBe(
        "Your PIN is locked after too many wrong tries, so card payments approved with your PIN are paused. One-time payment links still work. Set a new PIN on our secure page. The link expires in 15 min.",
      );
      expect(fr.text).toBe(
        "Votre NIP est bloqué après trop d'essais incorrects, donc les paiements par carte approuvés avec votre NIP sont suspendus. Les liens de paiement à usage unique fonctionnent toujours. Pour le débloquer, choisissez un nouveau NIP sur cette page sécurisée : https://heydovo.com/l/reset-token (expire dans 15 min).",
      );
      expect(fr.rich?.text).toBe(
        "Votre NIP est bloqué après trop d'essais incorrects, donc les paiements par carte approuvés avec votre NIP sont suspendus. Les liens de paiement à usage unique fonctionnent toujours. Choisissez un nouveau NIP sur notre page sécurisée. Le lien expire dans 15 min.",
      );
    });

    it("pin.reset_hold sends a whole order that would go over the cap to a payment link, never a split (D-089 item 4)", () => {
      expect(
        renderAny(TEMPLATES["pin.reset_hold"], "en", { capCents: 5000, until: "3:42 pm tomorrow" })
          .text,
      ).toBe(
        "Because your PIN was changed recently, card payments approved with your PIN are limited to $50.00 in total until 3:42 pm tomorrow. An order that would go over that is paid in full with a secure payment link.",
      );
      expect(
        renderAny(TEMPLATES["pin.reset_hold"], "fr", { capCents: 5000, until: "demain à 15 h 42" })
          .text,
      ).toBe(
        "Comme votre NIP a été changé récemment, les paiements par carte approuvés avec votre NIP sont limités à 50,00\u00a0$ au total jusqu'à demain à 15 h 42. Une commande qui ferait dépasser ce montant se paie au complet avec un lien de paiement sécurisé.",
      );
    });
  });

  describe("payment.failed (D-158 item 3)", () => {
    it("names the order, says nothing was charged, and asks no yes-or-no question", () => {
      const def = TEMPLATES["payment.failed"];
      const en = renderAny(def, "en", { ref: "D4821" }).text;
      const fr = renderAny(def, "fr", { ref: "D4821" }).text;
      expect(en).toBe(
        "The payment for order D4821 didn't go through, so nothing was charged and the order won't go ahead. If you still want it, just tell me and I'll set it up again.",
      );
      expect(fr).toBe(
        "Le paiement de la commande D4821 n'a pas abouti, donc rien n'a été débité et la commande ne sera pas traitée. Si vous la voulez toujours, dites-le-moi et je la préparerai de nouveau.",
      );
      // It asks no question, so it never invites a bare "yes" (a summary waiting for its yes
      // may be open, D-158).
      expect(en).not.toContain("?");
      expect(fr).not.toContain("?");
    });

    it("takes only the ref, carries no link and can go out after the 24-hour window", () => {
      const def = TEMPLATES["payment.failed"];
      expect(Object.keys(shapeOf(def))).toEqual(["ref"]);
      expect(def.rich).toBeUndefined();
      expect(def.whatsappUtility).toBe(true);
      expect(def.sensitiveVars).toEqual([]);
    });
  });

  describe("order.cancelled", () => {
    const def = TEMPLATES["order.cancelled"];

    it("an order the store accepted but never got ready (D-165's hold deadline): says why, that the money goes back to the card, and sorry", () => {
      const vars = {
        ref: "D4821",
        reason: "not_ready",
        refundCents: 3447,
        refundTo: "card",
      } as const;
      expect(render(def, "en", vars).text).toBe(
        "Order D4821 is cancelled because the store could not get it ready in time. $34.47 goes back to your card within 5 to 10 business days. Sorry about that.",
      );
      expect(render(def, "fr", vars).text).toBe(
        "La commande D4821 est annulée parce que le commerce n'a pas pu la préparer à temps. 34,47 $ sera remboursé sur votre carte d'ici 5 à 10 jours ouvrables. Toutes nos excuses.",
      );
    });
  });

  describe("cancel.confirm", () => {
    const def = TEMPLATES["cancel.confirm"];
    const paid = { ref: "D4821", refundCents: 3014, paidCents: 3564, refundTo: "card" } as const;

    const url = "https://heydovo.com/l/cancel-token";

    it("a refund less than what was paid carries the paid-cancellation link, plain and rich (D-074, D-079)", () => {
      const en = render(def, "en", { ...paid, cancelUrl: url });
      const fr = render(def, "fr", { ...paid, cancelUrl: url });
      expect(en.text).toBe(
        `Want me to cancel order D4821? You'd get $30.14 back on your card within 5 to 10 business days (you paid $35.64). To cancel, confirm on this secure page with your PIN: ${url}`,
      );
      expect(en.rich?.text).toContain(`confirm on this secure page with your PIN: ${url}`);
      expect(fr.text).toContain("Voulez-vous que j'annule la commande D4821?");
      expect(fr.text).toContain(
        `Pour annuler, confirmez sur cette page sécurisée avec votre NIP : ${url}`,
      );
      expect(fr.rich?.text).toContain(url);
      expect(def.vars.safeParse(paid).success).toBe(false);
      expect(def.vars.safeParse({ ...paid, code: "4F9", cancelUrl: url }).success).toBe(false);
    });

    it("a full refund needs no page: no link, no code (D-075)", () => {
      const full = { ...paid, refundCents: 3564, refundTo: "wallet" } as const;
      expect(def.vars.safeParse({ ...full, cancelUrl: url }).success).toBe(false);
      for (const locale of LOCALES) {
        const out = render(def, locale, full);
        expect(out.text).not.toMatch(/code|https:/);
        expect(out.text).toMatch(locale === "en" ? /^Want me to cancel/ : /^Voulez-vous/);
      }
      expect(render(def, "en", full).text).toContain(
        "You'd get the full $35.64 back in your wallet right away.",
      );
    });

    it("a booking's late cancel says booking, not order (D-185, D-188)", () => {
      const late = {
        ref: "B4821",
        refundCents: 0,
        paidCents: 10150,
        refundTo: "card",
        cancelUrl: url,
        booking: true,
      } as const;
      expect(render(def, "en", late).text).toBe(
        `Want me to cancel booking B4821? You wouldn't get any of the $101.50 you paid back. To cancel, confirm on this secure page with your PIN: ${url}`,
      );
      const fr = render(def, "fr", late).text;
      expect(fr).toMatch(
        /^Voulez-vous que j'annule la réservation B4821\? Vous ne récupéreriez rien/,
      );
      expect(fr).toContain(`avec votre NIP : ${url}`);
    });

    it("never says YES or OUI", () => {
      for (const t of allTexts(def)) expect(t).not.toMatch(/\b(?:YES|OUI)\b/);
    });
  });

  describe("booking.on_the_way", () => {
    const def = TEMPLATES["booking.on_the_way"];
    const vars = { ref: "B4821", vendorName: "Fix-It", eta: "in about 25 min" } as const;

    it("carries our track link when there is one (D-188), and reads as before without it", () => {
      const url = "https://heydovo.com/l/track-token";
      expect(render(def, "en", { ...vars, trackUrl: url }).text).toBe(
        `Fix-It is on the way for booking B4821 and should arrive in about 25 min. Follow along here: ${url}`,
      );
      expect(render(def, "fr", { ...vars, eta: "dans environ 25 min", trackUrl: url }).text).toBe(
        `Fix-It est en route pour la réservation B4821 et devrait arriver dans environ 25 min. Suivez la visite ici : ${url}`,
      );
      expect(render(def, "en", vars).text).toBe(
        "Fix-It is on the way for booking B4821 and should arrive in about 25 min.",
      );
      expect(def.vars.safeParse({ ...vars, trackUrl: "http://heydovo.com/l/x" }).success).toBe(
        false,
      );
    });
  });

  describe("security alerts", () => {
    it("security.was_this_you names each event in plain words", () => {
      const def = TEMPLATES["security.was_this_you"];
      const texts = validOf(def.key).map((vars) => renderAny(def, "en", vars).text);
      expect(new Set(texts).size).toBe(texts.length);
      expect(
        render(def, "en", {
          event: "pin_reset",
          at: "a minute ago",
          notMeUrl: "https://heydovo.com/l/abc",
        }).text,
      ).toBe(
        `Your Hey Dovo PIN was reset a minute ago. Was this you? If it wasn't you, tap this secure link: https://heydovo.com/l/abc`,
      );
    });

    it("security.frozen links to the unfreeze page in the plain form only, with no 'Was this you?'", () => {
      const def = TEMPLATES["security.frozen"];
      expect(Object.keys(shapeOf(def))).toEqual(["unfreezeUrl"]);
      expect(def.rich?.buttons.map((b) => b.kind)).toEqual(["open_link"]);
      for (const vars of validOf(def.key)) {
        for (const locale of LOCALES) {
          const out = renderAny(def, locale, vars);
          expect(out.text).toContain(String(vars["unfreezeUrl"]));
          expect(out.rich?.text).not.toContain(String(vars["unfreezeUrl"]));
          for (const t of [out.text, out.rich?.text ?? ""]) {
            expect(t).not.toMatch(/Was this you|Était-ce vous/);
            expect(t).toMatch(locale === "en" ? /wallet spending/ : /paiements par portefeuille/);
            expect(t).toMatch(
              locale === "en" ? /PIN or payment links/ : /liens de NIP ou de paiement/,
            );
            expect(t).toMatch(locale === "en" ? /a code, then .*PIN/ : /un code .*NIP/);
          }
        }
      }
    });
  });
});

describe("vendor templates", () => {
  const vendorDefs = ALL_TEMPLATES.filter((def) => def.audience === "vendor");

  it.each(vendorDefs.map((def) => [def.key, def] as const))(
    "%s has a plain form and a rich form with buttons",
    (_key, def) => {
      expect(def.rich).toBeDefined();
      expect(def.rich?.buttons.length).toBeGreaterThanOrEqual(1);
      expect(typeof def.text.en).toBe("function");
      expect(typeof def.text.fr).toBe("function");
    },
  );

  it.each(vendorDefs.map((def) => [def.key, def] as const))(
    "%s names the order in the plain form",
    (key, def) => {
      for (const vars of validOf(key)) {
        const ref = vars["ref"] ?? vars["vendorRef"];
        if (typeof ref !== "string") continue;
        for (const locale of LOCALES) expect(renderAny(def, locale, vars).text).toContain(ref);
      }
    },
  );

  it("no vendor template takes a typed code any more (D-074, D-081 A2)", () => {
    expect(vendorDefs.filter((def) => "code" in shapeOf(def)).map((def) => def.key)).toEqual([]);
  });

  it("ready on a delivery order and pausing carry the one-tap link in the plain form only, masked when stored (§14)", () => {
    const readyUrl = "https://heydovo.com/l/ready-token";
    const pauseUrl = "https://heydovo.com/l/pause-token";
    const accepted = TEMPLATES["vendor.accepted_ready_prompt"];
    const pause = TEMPLATES["vendor.pause_confirm"];
    expect(accepted.sensitiveVars).toEqual(["readyUrl"]);
    expect(pause.sensitiveVars).toEqual(["pauseUrl"]);
    const en = render(accepted, "en", { ref: "D4821", readyBy: "6:40 pm", readyUrl });
    expect(en.text).toBe(
      `D4821 accepted, ready by 6:40 pm. When it's ready, tap here: ${readyUrl}`,
    );
    expect(en.rich?.text).not.toContain(readyUrl);
    expect(render(accepted, "fr", { ref: "D4821", readyBy: "18 h 40", readyUrl }).text).toBe(
      `D4821 acceptée, prête vers 18 h 40. Quand c'est prêt, touchez ici : ${readyUrl}`,
    );
    // A pickup order has no link: ready is a plain message.
    expect(render(accepted, "en", { ref: "D4821" }).text).toBe(
      "D4821 accepted. When it's ready, just tell me.",
    );
    const p = render(pause, "en", { storeName: "Mama's Market", pauseUrl });
    expect(p.text).toBe(
      `Pause new orders at Mama's Market? They stay stopped until you tell me to reopen. To pause, tap here: ${pauseUrl}`,
    );
    expect(p.rich?.text).not.toContain(pauseUrl);
    expect(render(pause, "fr", { storeName: "Mama's Market", pauseUrl }).text).toContain(
      `Pour mettre en pause, touchez ici : ${pauseUrl}`,
    );
    // The plain form always carries the pause link (an RCS message can fall back to SMS).
    expect(pause.vars.safeParse({ storeName: "Mama's Market" }).success).toBe(false);
  });

  it("new orders, bookings, reminders and pause notices never take a code", () => {
    for (const key of [
      "vendor.new_order",
      "vendor.new_booking",
      "vendor.order_reminder",
      "vendor.paused",
    ] as const) {
      const def = TEMPLATES[key];
      expect(Object.keys(shapeOf(def)), key).not.toContain("code");
      const base = validOf(key)[0] ?? {};
      expect(def.vars.safeParse({ ...base, code: "4F9" }).success, key).toBe(false);
    }
  });

  it("vendor.stepup_code_required says store actions work only in the vendor dashboard until the hour ends, with no code (D-074 item 4)", () => {
    const def = TEMPLATES["vendor.stepup_code_required"];
    expect(Object.keys(shapeOf(def))).not.toContain("code");
    for (const vars of validOf(def.key)) {
      const url = String(vars["notMeUrl"]);
      const en = renderAny(def, "en", vars);
      const fr = renderAny(def, "fr", vars);
      for (const out of [en, fr]) {
        for (const t of [out.text, out.rich?.text ?? ""]) {
          expect(t.replace(url, "")).not.toMatch(CODE_SHAPED);
          expect(t).not.toMatch(/\bcode\b/i);
          expect(t).toContain(String(vars["until"]));
        }
      }
      for (const t of [en.text, en.rich?.text ?? ""]) {
        expect(t).toMatch(/only in the vendor dashboard/);
        expect(t).toMatch(/2-step verification/);
      }
      for (const t of [fr.text, fr.rich?.text ?? ""]) {
        expect(t).toMatch(/seulement dans le tableau de bord du commerce/);
        expect(t).toMatch(/vérification en deux étapes/);
      }
    }
  });

  it("the typed-code templates are gone (D-081 C7); the wrong pickup code keeps its own key", () => {
    const keys: readonly string[] = Object.keys(TEMPLATES);
    for (const key of ["vendor.sms_locked", "vendor.code_reprompt", "vendor.wrong_code"]) {
      expect(keys).not.toContain(key);
    }
  });

  it("a new order asks naturally and names the ref", () => {
    const vars = {
      ref: "D4821",
      items: "Garri 2 kg x2, Palm Oil 1 L",
      subtotalCents: 2547,
      fulfilment: "delivery",
      acceptMinutes: 10,
    } as const;
    expect(render(TEMPLATES["vendor.new_order"], "en", vars).text).toBe(
      "New order D4821: Garri 2 kg x2, Palm Oil 1 L. $25.47, delivery. Can you take it, and when will it be ready? Please answer within 10 min.",
    );
    expect(render(TEMPLATES["vendor.new_order"], "fr", vars).text).toContain(
      "Pouvez-vous la prendre, et quand sera-t-elle prête?",
    );
  });

  it("matches the documented wording of the vendor samples", () => {
    const accepted = TEMPLATES["vendor.accepted_ready_prompt"];
    expect(render(accepted, "en", { ref: "D4821", readyBy: "6:40 pm" }).text).toBe(
      "D4821 accepted, ready by 6:40 pm. When it's ready, just tell me.",
    );
    expect(render(accepted, "fr", { ref: "D4821", readyBy: "18 h 40" }).text).toBe(
      "D4821 acceptée, prête vers 18 h 40. Quand c'est prêt, dites-le-moi.",
    );
    expect(
      render(TEMPLATES["vendor.which_do_you_mean"], "en", { word: "yes", vendorRef: "D4821" }).text,
    ).toBe("Is that for store order D4821?");
  });
});

describe("money()", () => {
  /** French: a narrow no-break space between thousands, a no-break space before the dollar sign. */
  it.each([
    [0, "$0.00", "0,00 $"],
    [250, "$2.50", "2,50 $"],
    [2547, "$25.47", "25,47 $"],
    [128449, "$1,284.49", "1 284,49 $"],
    [100000000, "$1,000,000.00", "1 000 000,00 $"],
    [-505, "-$5.05", "-5,05 $"],
  ])("formats %i cents", (cents, en, fr) => {
    expect(money(cents, "en")).toBe(en);
    expect(money(cents, "fr")).toBe(fr);
  });
});
