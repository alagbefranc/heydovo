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
  "booking.on_the_way",
  "booking.final_quote",
  "order.cancelled",
  "refund.issued",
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
  "error.generic",
  "security.was_this_you",
  "security.frozen",
  "security.unfrozen",
  "security.not_me_link",
  "muse.linked",
  "muse.link_sent",
  "delivery.short_delay",
  "marketing.footer_stop",
];

const VENDOR_KEYS = [
  "vendor.new_order",
  "vendor.new_booking",
  "vendor.order_reminder",
  "vendor.accepted_ready_prompt",
  "vendor.code_reprompt",
  "vendor.already_done",
  "vendor.late_reply",
  "vendor.order_cancelled",
  "vendor.pause_confirm",
  "vendor.paused",
  "vendor.resumed",
  "vendor.stepup_code_required",
  "vendor.sms_locked",
  "vendor.wrong_code",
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
  "vendor.sms_locked",
];

/** Customer "Was this you?" alerts (docs/CONVERSATION.md §6): buttons when rich, a coded reply when plain. */
const WAS_THIS_YOU_KEYS = ["security.was_this_you", "security.unfrozen", "muse.linked"];

/** The only template that may show a keyword: the marketing opt-out line. */
const STOP_FOOTER = "marketing.footer_stop";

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
const KEYWORD = new RegExp(`(?<![\\p{L}\\p{N}])(?:${KEYWORDS.join("|")})(?![\\p{L}\\p{N}])`, "u");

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
  it("has exactly the 51 documented keys", () => {
    expect(Object.keys(TEMPLATES).sort()).toEqual([...CUSTOMER_KEYS, ...VENDOR_KEYS].sort());
    expect(ALL_TEMPLATES).toHaveLength(51);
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
      "booking.started",
      "booking.done",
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

  if (key !== STOP_FOOTER) {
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
    it("asks 'Was this you?': two buttons when rich, the coded 'not me' reply when plain", () => {
      const shape = Object.keys(shapeOf(def));
      expect(shape).toContain("code");
      // The SMS form also carries the `not_me` link, a fallback when typed tries are used up (D-047).
      expect(shape).toContain("notMeUrl");
      expect(def.sensitiveVars).toContain("code");
      expect(def.rich?.buttons.map((b) => b.kind)).toEqual(["was_me", "not_me"]);
      expect(def.rich?.buttons.map((b) => b.label.en)).toEqual([
        "Yes, it was me",
        "That wasn't me",
      ]);
      for (const vars of validOf(key)) {
        const code = String(vars["code"]);
        const en = renderAny(def, "en", vars);
        const fr = renderAny(def, "fr", vars);
        expect(en.text).toContain("Was this you?");
        expect(en.rich?.text).toContain("Was this you?");
        expect(fr.text).toContain("Était-ce vous?");
        expect(fr.rich?.text).toContain("Était-ce vous?");
        const url = String(vars["notMeUrl"]);
        expect(en.text).toContain(
          `If it wasn't you, reply "not me ${code}" or tap this secure link: ${url}`,
        );
        expect(fr.text).toContain(
          `Si ce n'était pas vous, répondez « pas moi ${code} » ou touchez ce lien sécurisé : ${url}`,
        );
        for (const out of [en, fr]) {
          expect(out.rich?.text).not.toContain(code);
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

  it("only the alerts and a paid cancellation by SMS take a code", () => {
    expect(
      customerDefs
        .filter((def) => "code" in shapeOf(def))
        .map((def) => def.key)
        .sort(),
    ).toEqual(["cancel.confirm", ...WAS_THIS_YOU_KEYS].sort());
  });

  it("only security.not_me_link and the 'Was this you?' alerts take a 'not me' link", () => {
    expect(
      customerDefs
        .filter((def) => "notMeUrl" in shapeOf(def))
        .map((def) => def.key)
        .sort(),
    ).toEqual(["security.not_me_link", ...WAS_THIS_YOU_KEYS].sort());
  });

  it("marketing.footer_stop is the STOP / ARRÊT line, and the only keyword anywhere", () => {
    const def = TEMPLATES[STOP_FOOTER];
    expect(render(def, "en", {}).text).toBe("Reply STOP to unsubscribe");
    expect(render(def, "fr", {}).text).toBe("Répondez ARRÊT pour vous désabonner");
    for (const other of ALL_TEMPLATES.filter((d) => d.key !== STOP_FOOTER)) {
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
          expect(t).toMatch(locale === "en" ? /wallet|card/ : /portefeuille|carte/);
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
      "Mama's Market: Garri 2 kg x2 at $8.99 each, Palm Oil 1 L at $7.49. Delivery $6.50, about 45 min. Service fee $2.50. Tax $1.17. Total $35.64. Pay from wallet (balance $60.00). If you'd rather pick it up yourself, change something or not go ahead, just say so. Want me to place the order?",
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
          expect(t).toMatch(locale === "en" ? /wallet|card/ : /portefeuille|carte/);
          expect(t.trimEnd()).toMatch(/\?$/);
        }
        expect(out.text).toMatch(locale === "en" ? /change something/ : /changer quelque chose/);
      }
    }
  });

  it("booking.final_quote asks for an OK, not a YES, and offers a person", () => {
    for (const vars of validOf("booking.final_quote")) {
      const en = renderAny(TEMPLATES["booking.final_quote"], "en", vars);
      const fr = renderAny(TEMPLATES["booking.final_quote"], "fr", vars);
      expect(en.text).toContain("Nothing more is charged without your OK.");
      expect(fr.text).toContain("Rien de plus n'est facturé sans votre accord.");
      expect(en.text).toContain("person");
      expect(fr.text).toContain("personne");
      for (const t of [en.text, en.rich?.text ?? "", fr.text, fr.rich?.text ?? ""]) {
        expect(t.trimEnd()).toMatch(/\?$/);
      }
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

  describe("cancel.confirm", () => {
    const def = TEMPLATES["cancel.confirm"];
    const paid = { ref: "D4821", refundCents: 3014, paidCents: 3564, refundTo: "card" } as const;

    it("asks naturally and, with a code, asks to include it in the reply (plain form only)", () => {
      const en = render(def, "en", { ...paid, code: "4F9" });
      const fr = render(def, "fr", { ...paid, code: "4F9" });
      expect(en.text).toBe(
        "Want me to cancel order D4821? You'd get $30.14 back on your card within 5 to 10 business days (you paid $35.64). To confirm by text, include the code 4F9 in your reply.",
      );
      expect(fr.text).toContain("Voulez-vous que j'annule la commande D4821?");
      expect(fr.text).toContain("Pour confirmer par texto, ajoutez le code 4F9 à votre réponse.");
      expect(en.rich?.text).not.toContain("4F9");
      expect(fr.rich?.text).not.toContain("4F9");
    });

    it("without a code, has no code sentence", () => {
      for (const vars of [paid, { ...paid, refundCents: 3564, refundTo: "wallet" } as const]) {
        for (const locale of LOCALES) {
          const out = render(def, locale, vars);
          expect(out.text).not.toMatch(/code/);
          expect(out.text).toMatch(locale === "en" ? /^Want me to cancel/ : /^Voulez-vous/);
        }
      }
      expect(render(def, "en", { ...paid, refundCents: 3564, refundTo: "wallet" }).text).toContain(
        "You'd get the full $35.64 back in your wallet right away.",
      );
    });

    it("never says YES or OUI", () => {
      for (const t of allTexts(def)) expect(t).not.toMatch(/\b(?:YES|OUI)\b/);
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
          code: "4F9",
          notMeUrl: "https://heydovo.com/l/abc",
        }).text,
      ).toBe(
        `Your Hey Dovo PIN was reset a minute ago. Was this you? If it wasn't you, reply "not me 4F9" or tap this secure link: https://heydovo.com/l/abc`,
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

  const codedDefs = vendorDefs.filter((def) => "code" in shapeOf(def));

  it("only the steps whose code we text take one (READY on a delivery, pausing)", () => {
    expect(codedDefs.map((def) => def.key).sort()).toEqual(
      [
        "vendor.accepted_ready_prompt",
        "vendor.code_reprompt",
        "vendor.pause_confirm",
        "vendor.wrong_code",
      ].sort(),
    );
  });

  it.each(codedDefs.map((def) => [def.key, def] as const))(
    "%s writes the code in plain words, in the plain form only",
    (key, def) => {
      const withCode = validOf(key).filter((vars) => typeof vars["code"] === "string");
      expect(withCode.length, "needs a fixture with a code").toBeGreaterThanOrEqual(1);
      for (const vars of withCode) {
        const code = String(vars["code"]);
        for (const locale of LOCALES) {
          const out = renderAny(def, locale, vars);
          expect(out.text).toContain(code);
          expect(out.text).toMatch(
            locale === "en"
              ? new RegExp(`(?:add|reply with) ${code}\\.`)
              : new RegExp(`(?:ajoutant|répondez avec) ${code}\\.`),
          );
          expect(out.rich?.text ?? "").not.toContain(code);
        }
        const { code: _dropped, ...withoutCode } = vars;
        if (def.vars.safeParse(withoutCode).success) {
          for (const locale of LOCALES) {
            expect(renderAny(def, locale, withoutCode).text).not.toContain(code);
          }
        }
      }
    },
  );

  it("never takes a step-up code: it is only in the dashboard and the owner's push or email", () => {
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

  it("vendor.stepup_code_required says where the code is and never contains one", () => {
    const def = TEMPLATES["vendor.stepup_code_required"];
    expect(Object.keys(shapeOf(def))).not.toContain("code");
    for (const vars of validOf(def.key)) {
      const url = String(vars["notMeUrl"]);
      const en = renderAny(def, "en", vars);
      const fr = renderAny(def, "fr", vars);
      for (const out of [en, fr]) {
        for (const t of [out.text, out.rich?.text ?? ""]) {
          expect(t.replace(url, "")).not.toMatch(CODE_SHAPED);
        }
      }
      for (const t of [en.text, en.rich?.text ?? ""]) {
        expect(t).toContain(String(vars["until"]));
        expect(t).toContain("never text that code");
        expect(t).toMatch(/dashboard when you're signed in/);
        expect(t).toMatch(/owner gets it by push or email/);
      }
      for (const t of [fr.text, fr.rich?.text ?? ""]) {
        expect(t).toContain("tableau de bord");
        expect(t).toMatch(/notification ou par courriel/);
      }
    }
  });

  it("vendor.sms_locked: after wrong step-up codes, blocks text and points to the dashboard or WhatsApp (D-047)", () => {
    const def = TEMPLATES["vendor.sms_locked"];
    const base = { until: "4:15 pm", notMeUrl: "https://heydovo.com/l/abc" } as const;
    for (const locale of LOCALES) {
      const replyCodes = render(def, locale, { ...base, lock: "reply_codes" });
      const stepUp = render(def, locale, { ...base, lock: "step_up" });
      for (const t of [replyCodes.text, replyCodes.rich?.text ?? ""]) {
        expect(t).toContain("4:15 pm");
        expect(t).toContain("WhatsApp");
      }
      for (const t of [stepUp.text, stepUp.rich?.text ?? ""]) {
        expect(t).toContain("4:15 pm");
        expect(t).toContain("WhatsApp");
        expect(t).toMatch(locale === "en" ? /vendor dashboard/ : /tableau de bord du commerce/);
        expect(t).toMatch(locale === "en" ? /owner has been told/ : /propriétaire a été averti/);
      }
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
    expect(render(accepted, "en", { ref: "D4821", readyBy: "6:40 pm", code: "4F9" }).text).toBe(
      "D4821 accepted, ready by 6:40 pm. When it's ready, just tell me and add 4F9.",
    );
    expect(render(accepted, "fr", { ref: "D4821", readyBy: "18 h 40", code: "4F9" }).text).toBe(
      "D4821 acceptée, prête vers 18 h 40. Quand c'est prêt, dites-le-moi en ajoutant 4F9.",
    );
    expect(
      render(TEMPLATES["vendor.code_reprompt"], "en", {
        action: "ready",
        ref: "D4821",
        code: "7K3",
      }).text,
    ).toBe("To mark D4821 ready, just tell me again and add 7K3.");
    expect(
      render(TEMPLATES["vendor.pause_confirm"], "en", { storeName: "Mama's Market", code: "9C4" })
        .text,
    ).toContain("If yes, reply with 9C4.");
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
