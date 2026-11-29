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
  "pin.reset_alert",
  "pin.reset_hold",
  "cancel.confirm",
  "secret.exposed_warning",
  "secret.otp_in_chat",
  "secret.reminder",
  "secret.number_hidden",
  "emergency.safety_first",
  "handoff.started",
  "error.generic",
  "account.frozen",
  "account.unfrozen",
  "security.not_me_link",
  "muse.linked",
  "muse.link_sent",
  "delivery.short_delay",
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
  "vendor.step_up",
  "vendor.sms_locked",
  "vendor.wrong_code",
  "vendor.help",
  "vendor.which_do_you_mean",
  "vendor.payout_sent",
  "vendor.document_expiring",
];

const LOCALES = ["en", "fr"] as const;

/** Keys whose security message must offer "This wasn't me" (docs/ALGORITHMS.md §18). */
const NOT_ME_KEYS = [
  "pin.reset_alert",
  "muse.linked",
  "account.frozen",
  "account.unfrozen",
  "security.not_me_link",
  "vendor.paused",
  "vendor.resumed",
  "vendor.step_up",
  "vendor.sms_locked",
];

/** Command words that take a reply code, in both languages. */
const CODED_REPLY = /\b(?:YES|NO|READY|PAUSE|RESUME|OUI|NON|PRÊT|REPRENDRE)\s+[A-Z2-9]{3}\b/u;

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

describe("template registry", () => {
  it("has exactly the 50 documented keys", () => {
    expect(Object.keys(TEMPLATES).sort()).toEqual([...CUSTOMER_KEYS, ...VENDOR_KEYS].sort());
    expect(ALL_TEMPLATES).toHaveLength(50);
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
      "booking.completed",
      "order.substitution_offer",
      "order.declined",
    ]) {
      expect(todoKeys).toContain(required);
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
      wordsToConfirm: ["RAMASSAGE", "PLUS", "REPRENDRE", "PRÊT", "REMIS", "AIDE"],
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
    for (const vars of validOf(key)) {
      for (const locale of LOCALES) {
        const out = renderAny(def, locale, vars);
        for (const t of [out.text, out.rich?.text ?? ""]) {
          expect(t).not.toMatch(
            /\b(?:send|text|reply with|type|give)\s+(?:me\s+|us\s+)?your\s+(?:pin|otp|code|card)/i,
          );
          expect(t).not.toMatch(
            /\b(?:envoyez|écrivez|tapez|donnez)(?:-moi|-nous)?\s+votre\s+(?:nip|code|carte)/i,
          );
        }
      }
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

  if (NOT_ME_KEYS.includes(key)) {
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
});

describe("vendor templates", () => {
  const vendorDefs = ALL_TEMPLATES.filter((def) => def.audience === "vendor");

  it.each(vendorDefs.map((def) => [def.key, def] as const))(
    "%s has a plain form and a rich form with buttons",
    (_key, def) => {
      expect(def.rich).toBeDefined();
      expect(def.rich?.buttons.length).toBeGreaterThanOrEqual(1);
      for (const button of def.rich?.buttons ?? []) {
        expect(button.label.en.length).toBeGreaterThan(0);
        expect(button.label.fr.length).toBeGreaterThan(0);
        expect(button.label.en.length).toBeLessThanOrEqual(20);
        expect(button.label.fr.length).toBeLessThanOrEqual(20);
      }
      expect(typeof def.text.en).toBe("function");
      expect(typeof def.text.fr).toBe("function");
    },
  );

  const codedDefs = [...vendorDefs, TEMPLATES["cancel.confirm"]].filter(
    (def) => "code" in shapeOf(def),
  );

  it("covers the steps that can need a code", () => {
    expect(codedDefs.map((def) => def.key).sort()).toEqual(
      [
        "cancel.confirm",
        "vendor.accepted_ready_prompt",
        "vendor.code_reprompt",
        "vendor.new_booking",
        "vendor.new_order",
        "vendor.order_reminder",
        "vendor.pause_confirm",
        "vendor.paused",
        "vendor.wrong_code",
      ].sort(),
    );
  });

  it.each(codedDefs.map((def) => [def.key, def] as const))(
    "%s writes the code in the plain form only",
    (key, def) => {
      const withCode = validOf(key).filter((vars) => typeof vars["code"] === "string");
      expect(withCode.length, "needs a fixture with a code").toBeGreaterThanOrEqual(1);
      for (const vars of withCode) {
        const code = String(vars["code"]);
        for (const locale of LOCALES) {
          const out = renderAny(def, locale, vars);
          expect(out.text).toContain(code);
          expect(out.text).toMatch(locale === "en" ? /\b(?:reply|Reply)\b/ : /\b[Rr]épondez\b/);
          expect(out.text).toMatch(CODED_REPLY);
          expect(out.rich?.text ?? "").not.toContain(code);
        }
        const { code: _dropped, ...withoutCode } = vars;
        if (def.vars.safeParse(withoutCode).success) {
          for (const locale of LOCALES) {
            const out = renderAny(def, locale, withoutCode);
            expect(out.text).not.toContain(code);
            expect(out.text).not.toMatch(CODED_REPLY);
          }
        }
      }
    },
  );

  it("new order asks for a plain YES or NO", () => {
    const def = TEMPLATES["vendor.new_order"];
    const vars = {
      ref: "D4821",
      items: "Garri 2 kg x2, Palm Oil 1 L",
      subtotalCents: 2547,
      fulfilment: "delivery",
      acceptMinutes: 10,
    } as const;
    const en = render(def, "en", vars).text;
    const fr = render(def, "fr", vars).text;
    expect(en).toContain("YES");
    expect(en).toContain("NO");
    expect(en).toContain("Reply YES or NO.");
    expect(fr).toContain("OUI");
    expect(fr).toContain("NON");
    expect(fr).toContain("Répondez OUI ou NON.");
  });

  it("matches the documented wording of the vendor sample", () => {
    const def = TEMPLATES["vendor.accepted_ready_prompt"];
    expect(render(def, "en", { ref: "D4821", code: "4F9" }).text).toBe(
      "D4821 accepted. When it is ready, reply READY 4F9.",
    );
    expect(
      render(TEMPLATES["vendor.code_reprompt"], "en", {
        action: "ready",
        ref: "D4821",
        code: "7KQ",
      }).text,
    ).toBe("To mark D4821 ready, reply READY 7KQ.");
  });
});

describe("customer templates", () => {
  it("order.ready_pickup marks its pickup code sensitive", () => {
    expect(TEMPLATES["order.ready_pickup"].sensitiveVars).toEqual(["pickupCode"]);
    for (const def of ALL_TEMPLATES) {
      if (def.key !== "order.ready_pickup") {
        expect(Object.keys(shapeOf(def)), def.key).not.toContain("pickupCode");
      }
    }
  });

  it("every summary states fees, tax, total and the reply words", () => {
    for (const key of ["summary.product", "summary.booking"] as const) {
      for (const vars of validOf(key)) {
        const en = renderAny(TEMPLATES[key], "en", vars).text;
        const fr = renderAny(TEMPLATES[key], "fr", vars).text;
        for (const word of [
          "Service fee $2.50",
          "Tax ",
          "Total ",
          "Reply YES",
          "CHANGE",
          "CANCEL",
        ]) {
          expect(en).toContain(word);
        }
        expect(en).toMatch(/Delivery \$|No delivery fee/);
        expect(en).toMatch(/wallet|card/);
        for (const word of [
          "Frais de service 2,50 $",
          "Taxes ",
          "Total ",
          "Répondez OUI",
          "MODIFIER",
          "ANNULER",
        ]) {
          expect(fr).toContain(word);
        }
      }
    }
  });

  it("summary.product follows the documented sample", () => {
    const vars = validOf("summary.product")[0];
    expect(renderAny(TEMPLATES["summary.product"], "en", vars).text).toBe(
      "Mama's Market: Garri 2 kg x2 at $8.99 each, Palm Oil 1 L at $7.49. Delivery $6.50, about 45 min. Service fee $2.50. Tax $1.17. Total $35.64. Pay from wallet (balance $60.00). Reply YES to order, CHANGE to edit, PICKUP to collect it yourself, or CANCEL.",
    );
  });

  it("cancel.confirm asks for YES with the code only when given", () => {
    const def = TEMPLATES["cancel.confirm"];
    expect(
      render(def, "en", {
        ref: "D4821",
        refundCents: 3014,
        paidCents: 3564,
        refundTo: "card",
        code: "4F9",
      }).text,
    ).toContain("Reply YES 4F9 to cancel");
    expect(
      render(def, "en", { ref: "D4821", refundCents: 3564, paidCents: 3564, refundTo: "wallet" })
        .text,
    ).toContain("Reply YES to cancel");
  });
});

describe("money()", () => {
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
