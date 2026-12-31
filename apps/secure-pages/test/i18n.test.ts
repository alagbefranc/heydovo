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

  it("no 'not ready yet' Vault page is left (the Vault page is built, D-156 item 5)", () => {
    expect(en["notReadyTitle"]).toBeUndefined();
    expect(en["notReadyBody"]).toBeUndefined();
  });
});

describe('"Are you a person?" (D-262)', () => {
  it("names a blocker or a weak connection only when nothing answered", () => {
    for (const { silent, others } of [
      {
        silent: [MESSAGES.en.checkSilentBody, MESSAGES.en.pinCheckSilent],
        others: [MESSAGES.en.uncheckedBody, MESSAGES.en.pinUnchecked, MESSAGES.en.checkAsk],
      },
      {
        silent: [MESSAGES.fr.checkSilentBody, MESSAGES.fr.pinCheckSilent],
        others: [MESSAGES.fr.uncheckedBody, MESSAGES.fr.pinUnchecked, MESSAGES.fr.checkAsk],
      },
    ]) {
      for (const words of silent) {
        expect(words).toMatch(/blocker|bloqueur/);
        expect(words).toMatch(/weak connection|connexion faible/);
      }
      for (const words of others) {
        expect(words).not.toMatch(/block|bloqu/i);
        expect(words).not.toMatch(/weak|faible|cause/i);
      }
    }
  });

  it("tells someone who may be offline to check, without calling it the cause", () => {
    expect(MESSAGES.en.uncheckedBody).toMatch(/Check your connection/);
    expect(MESSAGES.fr.uncheckedBody).toMatch(/Vérifiez votre connexion/);
    // Still the words of a box that was not ticked.
    expect(MESSAGES.en.uncheckedBody).toMatch(/[Tt]ick the box/);
    expect(MESSAGES.fr.uncheckedBody).toMatch(/[Cc]ochez la case/);
  });

  it("asks for the tick in one plain line", () => {
    expect(MESSAGES.en.checkAsk).toMatch(/tick the box to go on/);
    expect(MESSAGES.fr.checkAsk).toMatch(/cochez la case pour continuer/);
  });
});

describe("the tracking page's title", () => {
  it("calls a booking a booking, in both languages (an order stays an order)", () => {
    expect(fill(MESSAGES.en.trackTitleBooking, { ref: "B2210" })).toBe("Booking B2210");
    expect(fill(MESSAGES.fr.trackTitleBooking, { ref: "B2210" })).toBe("Réservation B2210");
    expect(fill(MESSAGES.en.trackTitle, { ref: "D4821" })).toBe("Order D4821");
    expect(fill(MESSAGES.fr.trackTitle, { ref: "D4821" })).toBe("Commande D4821");
  });
});

describe("the Vault page (D-089, D-156)", () => {
  const { en, fr } = MESSAGES;

  it("shows a card as its brand in text and the last 4, spoken as 'ending in' (never a logo or a number)", () => {
    expect(fill(en.vaultCard, { brand: "Visa", last4: "4242" })).toBe("Visa •••• 4242");
    expect(fill(fr.vaultCard, { brand: "Visa", last4: "4242" })).toBe("Visa •••• 4242");
    expect(fill(en.vaultCardSpoken, { brand: "Visa", last4: "4242" })).toBe("Visa ending in 4242");
    expect(fill(fr.vaultCardSpoken, { brand: "Visa", last4: "4242" })).toBe(
      "la carte Visa se terminant par 4242",
    );
    expect(fill(en.vaultCardSpokenGeneric, { last4: "0005" })).toBe("Card ending in 0005");
    expect(fill(fr.vaultCardSpokenGeneric, { last4: "0005" })).toBe(
      "la carte se terminant par 0005",
    );
    expect(en.vaultCardGeneric).toBe("Card");
    expect(fr.vaultCardGeneric).toBe("Carte");
  });

  it("asks for the PIN to open and for each change (D-156 item 3)", () => {
    expect(en.vaultOpenBody).toMatch(/PIN/);
    expect(fill(en.vaultDefaultBody, { card: "Visa •••• 4242" })).toMatch(/PIN.*Visa •••• 4242/);
    expect(fill(en.vaultRemoveBody, { card: "Visa •••• 4242" })).toMatch(/PIN.*Visa •••• 4242/);
    expect(en.vaultAddBody).toMatch(/PIN/);
    expect(fr.vaultOpenBody).toMatch(/NIP/);
  });

  it("says the card details go to Stripe, never to Hey Dovo", () => {
    expect(en.vaultCardNote).toMatch(/Stripe/);
    expect(en.vaultCardNote).toMatch(/never sees them/);
    expect(fr.vaultCardNote).toMatch(/Stripe/);
  });

  it("names the 10-card cap (D-156 item 7)", () => {
    expect(en.vaultFull).toMatch(/10/);
    expect(fr.vaultFull).toMatch(/10/);
  });

  it("removing the default does not guess the next one: open the Vault again to see it", () => {
    expect(en.vaultRemovedDefault).toMatch(/another card is now your default/i);
    expect(en.vaultRemovedDefault).toMatch(/open your Vault again/i);
  });

  it("read-only: frozen and the 24 hours after a reset (D-089 readings)", () => {
    expect(en.vaultReadOnlyFrozen).toMatch(/frozen/);
    expect(en.vaultReadOnlyHold).toMatch(/24 hours/);
    expect(fr.vaultReadOnlyHold).toMatch(/24\u00a0heures/);
  });

  it("locked or needing a reset: ask Dovo in chat (this link cannot text a reset link)", () => {
    expect(en.vaultLockedBody).toMatch(/ask Dovo/i);
    expect(en.vaultResetRequiredBody).toMatch(/ask Dovo/i);
    expect(en.vaultLockedBody).not.toMatch(/payment link/i);
  });

  it("after Stripe's form the card is being added, never 'added': only the wallet's webhook saves it", () => {
    expect(en.vaultAddingTitle).toBe("Adding your card");
    expect(fr.vaultAddingTitle).toBe("Ajout de votre carte");
    expect(en.vaultAddingBody).toMatch(/minute/);
    expect(en.vaultAddingBody).toMatch(/Dovo/);
    expect(`${en.vaultAddingTitle} ${en.vaultAddingBody}`).not.toMatch(/\badded\b/i);
    expect(`${fr.vaultAddingTitle} ${fr.vaultAddingBody}`).not.toMatch(/ajoutée/i);
  });

  it("the reload page at /l/vault points back to the texted link, never the invalid link's wording", () => {
    expect(en.vaultReloadBody).toMatch(/link Dovo texted/);
    expect(en.vaultReloadBody).not.toBe(en.invalidBody);
    expect(fr.vaultReloadBody).toMatch(/lien/);
  });
});

describe("the closed Vault (its page off, D-156 owner amendment 2026-12-07, item 4)", () => {
  const { en, fr } = MESSAGES;
  it("titles the Vault as not available right now (true before launch and when switched off later), and the body says a payment link still works, asking for nothing", () => {
    expect(en.vaultClosedTitle).toBe("Your Vault isn't available right now");
    expect(en.vaultClosedBody).not.toMatch(/yet/);
    // The title says it is closed; the body goes straight to what still works.
    expect(en.vaultClosedBody).toMatch(/^You can still pay /);
    expect(fr.vaultClosedBody).toMatch(/^Vous pouvez quand même payer /);
    expect(en.vaultClosedBody).toMatch(/payment link/);
    expect(en.vaultClosedBody).toMatch(/Dovo/);
    expect(en.vaultClosedBody).not.toMatch(/PIN/);
    expect(fr.vaultClosedTitle).toBe("Votre coffre n’est pas disponible pour le moment");
    expect(fr.vaultClosedBody).not.toMatch(/encore/);
    expect(fr.vaultClosedBody).toMatch(/lien de paiement/);
    expect(fr.vaultClosedBody).not.toMatch(/NIP/);
  });
});

describe("the approve page's card (D-156 item 8)", () => {
  const { en, fr } = MESSAGES;
  it("a card chosen here is for this order only; the default stays", () => {
    expect(en.approveChooseBody).toMatch(/this order only/);
    expect(en.approveChooseBody).toMatch(/default/);
    expect(fr.approveChooseBody).toMatch(/cette commande seulement/);
  });
  it("names the card as a label in French too (« Paiement avec », not an order to pay)", () => {
    expect(en.approvePayingWith).toBe("Paying with");
    expect(fr.approvePayingWith).toBe("Paiement avec");
  });
  it("the PIN step names the amount and the card", () => {
    expect(fill(en.approvePinBodyCard, { amount: "$4.00", card: "Visa ending in 4242" })).toBe(
      "Your PIN approves $4.00 on Visa ending in 4242 for this order.",
    );
    expect(
      fill(fr.approvePinBodyCard, {
        amount: "4,00\u00a0$",
        card: "la carte Visa se terminant par 4242",
      }),
    ).toBe(
      "Votre NIP approuve 4,00\u00a0$ sur la carte Visa se terminant par 4242 pour cette commande.",
    );
  });
});

describe("the Vault's sentences with a card in them", () => {
  const { en, fr } = MESSAGES;
  const cardKeys = (Object.keys(en) as (keyof typeof en)[]).filter((k) => en[k].includes("{card}"));

  it("no French sentence starts with the card ('la carte…' reads inside a sentence)", () => {
    expect(cardKeys.length).toBeGreaterThan(5);
    for (const key of cardKeys) expect(fr[key], key).not.toMatch(/^\{card\}/);
  });

  it("reads in full in French", () => {
    const card = "la carte Visa se terminant par 4242";
    expect(fill(fr.vaultDefaultDone, { card })).toBe(
      "Votre carte par défaut est maintenant la carte Visa se terminant par 4242.",
    );
    expect(fill(fr.vaultRemoved, { card })).toBe(
      "Nous avons retiré la carte Visa se terminant par 4242.",
    );
    expect(fill(fr.vaultRemovedDefault, { card })).toMatch(
      /^Nous avons retiré la carte Visa se terminant par 4242\. Une autre carte/,
    );
    expect(fill(fr.vaultRemoveLabel, { card })).toBe("Retirer la carte Visa se terminant par 4242");
  });

  it("reads in full in English", () => {
    const card = "Visa ending in 4242";
    expect(fill(en.vaultDefaultDone, { card })).toBe(
      "Visa ending in 4242 is now your default card.",
    );
    expect(fill(en.vaultRemoved, { card })).toBe("Visa ending in 4242 was removed.");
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
