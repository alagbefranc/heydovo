import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import type { Api } from "../src/lib/api";

import { MESSAGES } from "../src/lib/i18n";
import {
  VAULT_MAX_CARDS,
  arrivalDay,
  brandName,
  canAddCard,
  cardLabel,
  cardSpoken,
  expiry,
  formatPoints,
  isExpired,
  approvalCards,
  approvalInput,
  loadForApproval,
  shownCard,
  withDefault,
  withoutCard,
} from "../src/lib/vault";

const card = (cardId: string, isDefault = false) => ({
  cardId,
  brand: "visa",
  last4: "4242",
  isDefault,
});

describe("brandName", () => {
  it.each([
    ["visa", "Visa"],
    ["mastercard", "Mastercard"],
    ["amex", "American Express"],
    ["discover", "Discover"],
    ["diners", "Diners Club"],
    ["jcb", "JCB"],
    ["unionpay", "UnionPay"],
    ["interac", "Interac"],
  ])("names Stripe's %s as %s (text only, never a drawn logo)", (brand, name) => {
    expect(brandName(brand, "Card")).toBe(name);
  });

  it("falls back to the plain word for a brand it does not know, never Stripe's raw value", () => {
    expect(brandName("unknown", "Card")).toBe("Card");
    expect(brandName("cartes_bancaires_future", "Carte")).toBe("Carte");
    expect(brandName("", "Card")).toBe("Card");
  });

  it("never reads a name off the object's own machinery (constructor, toString, __proto__…)", () => {
    for (const brand of ["constructor", "toString", "__proto__", "hasOwnProperty", "valueOf"]) {
      expect(brandName(brand, "Card")).toBe("Card");
    }
  });
});

describe("expiry", () => {
  it("is MM/YY with two digits each", () => {
    expect(expiry(8, 2028)).toBe("08/28");
    expect(expiry(12, 2031)).toBe("12/31");
    expect(expiry(1, 2100)).toBe("01/00");
  });
});

describe("isExpired", () => {
  const now = new Date("2026-12-07T15:00:00Z");
  it("a card works through the end of its expiry month", () => {
    expect(isExpired(12, 2026, now)).toBe(false);
    expect(isExpired(1, 2027, now)).toBe(false);
  });
  it("a month or a year before this one has expired", () => {
    expect(isExpired(11, 2026, now)).toBe(true);
    expect(isExpired(12, 2025, now)).toBe(true);
  });

  describe("in the customer's own time zone (Toronto here), not UTC", () => {
    const before = process.env["TZ"];
    beforeAll(() => {
      process.env["TZ"] = "America/Toronto";
    });
    afterAll(() => {
      if (before === undefined) delete process.env["TZ"];
      else process.env["TZ"] = before;
    });
    it("the evening of a month's last day is still that month (already the 1st in UTC)", () => {
      const lastEvening = new Date(2026, 10, 30, 23, 30); // Nov 30, 11:30 PM in Toronto
      expect(lastEvening.toISOString()).toBe("2026-12-01T04:30:00.000Z");
      expect(isExpired(11, 2026, lastEvening)).toBe(false);
      expect(isExpired(11, 2026, new Date(2026, 11, 1, 0, 30))).toBe(true);
    });
  });
});

describe("canAddCard (D-156 item 7)", () => {
  it("allows adding while fewer than 10 cards are saved", () => {
    expect(VAULT_MAX_CARDS).toBe(10);
    expect(canAddCard(0)).toBe(true);
    expect(canAddCard(9)).toBe(true);
  });
  it("hides adding at 10 or more (a Vault over the cap still opens, so a card can be removed)", () => {
    expect(canAddCard(10)).toBe(false);
    expect(canAddCard(11)).toBe(false);
  });
});

describe("withDefault (after setDefaultCard answered)", () => {
  it("marks only the chosen card as the default", () => {
    const cards = [card("a", true), card("b"), card("c")];
    expect(withDefault(cards, "b").map((c) => [c.cardId, c.isDefault])).toEqual([
      ["a", false],
      ["b", true],
      ["c", false],
    ]);
  });
  it("leaves the input as it was", () => {
    const cards = [card("a", true), card("b")];
    withDefault(cards, "b");
    expect(cards[0]?.isDefault).toBe(true);
  });
});

describe("withoutCard (after removeCard answered)", () => {
  it("drops a card that was not the default and keeps the default as it was", () => {
    const result = withoutCard([card("a", true), card("b")], "b");
    expect(result.cards.map((c) => [c.cardId, c.isDefault])).toEqual([["a", true]]);
    expect(result.defaultMoved).toBe(false);
  });

  it("removing the default marks no card: the wallet chose the next one, which the page does not guess", () => {
    const result = withoutCard([card("a", true), card("b"), card("c")], "a");
    expect(result.cards.map((c) => c.cardId)).toEqual(["b", "c"]);
    expect(result.cards.some((c) => c.isDefault)).toBe(false);
    expect(result.defaultMoved).toBe(true);
  });

  it("removing the last card leaves an empty Vault, with no default to move", () => {
    const result = withoutCard([card("a", true)], "a");
    expect(result.cards).toEqual([]);
    expect(result.defaultMoved).toBe(false);
  });
});

describe("approvalCards (when the approve page may ask for the PIN; golden rule 8)", () => {
  it("offers the saved cards", () => {
    expect(approvalCards([card("a", true), card("b")])?.map((c) => c.cardId)).toEqual(["a", "b"]);
  });
  it("asks for no PIN with no saved card: without one the order goes by payment link", () => {
    expect(approvalCards([])).toBeNull();
  });
  it("asks for no PIN when a card has no id (the approval could not name the card shown)", () => {
    expect(approvalCards([card("a"), { ...card("b"), cardId: undefined }])).toBeNull();
    expect(approvalCards([card("")])).toBeNull();
    expect(approvalCards([{ ...card("a"), cardId: 7 }])).toBeNull();
  });
});

describe("approvalInput (what the approve page's PIN sends, D-156 item 8)", () => {
  it("is the PIN with the card shown, always", () => {
    expect(approvalInput("4826", card("b"))).toEqual({ pin: "4826", savedCardId: "b" });
  });
});

describe("shownCard (the approve page's 'Paying with', D-156 item 8)", () => {
  it("is the card the customer chose for this order", () => {
    expect(shownCard([card("a", true), card("b")], "b")?.cardId).toBe("b");
  });
  it("otherwise the default", () => {
    expect(shownCard([card("a"), card("b", true)], null)?.cardId).toBe("b");
  });
  it("otherwise the first (the oldest), and nothing when no card is saved", () => {
    expect(shownCard([card("a"), card("b")], null)?.cardId).toBe("a");
    expect(shownCard<ReturnType<typeof card>>([], null)).toBeUndefined();
  });
  it("a choice no longer in the list falls back to the default", () => {
    expect(shownCard([card("a", true)], "gone")?.cardId).toBe("a");
  });
});

describe("cardLabel and cardSpoken (what the page writes and what a screen reader says)", () => {
  it("is the brand's name and the last 4, never Stripe's raw brand value", () => {
    expect(cardLabel({ brand: "visa", last4: "4242" }, MESSAGES.en)).toBe("Visa •••• 4242");
    expect(cardLabel({ brand: "mystery", last4: "0005" }, MESSAGES.fr)).toBe("Carte •••• 0005");
    expect(cardSpoken({ brand: "amex", last4: "8431" }, MESSAGES.en)).toBe(
      "American Express ending in 8431",
    );
    expect(cardSpoken({ brand: "mystery", last4: "0005" }, MESSAGES.en)).toBe(
      "Card ending in 0005",
    );
  });

  it("in French, reads inside a sentence: 'la carte Visa…', and never 'la carte Carte'", () => {
    expect(cardSpoken({ brand: "visa", last4: "4242" }, MESSAGES.fr)).toBe(
      "la carte Visa se terminant par 4242",
    );
    expect(cardSpoken({ brand: "mystery", last4: "0005" }, MESSAGES.fr)).toBe(
      "la carte se terminant par 0005",
    );
  });
});

describe("arrivalDay (points still arriving)", () => {
  it("is a short month and day in the page's language", () => {
    const iso = "2026-12-09T17:00:00Z";
    expect(arrivalDay(iso, "en")).toMatch(/Dec\.? 9/);
    expect(arrivalDay(iso, "fr")).toMatch(/9 déc/);
  });
});

describe("formatPoints", () => {
  it("writes the balance with the page's digits, below zero included (a clawback, D-089)", () => {
    expect(formatPoints(7, "en")).toBe("7");
    expect(formatPoints(10000, "en")).toBe("10,000");
    expect(formatPoints(-2, "en")).toMatch(/^[-\u2212]2$/);
    expect(formatPoints(10000, "fr")).toMatch(/^10[\u00a0\u202f ]000$/);
  });
});

describe("loadForApproval (the approve page's order, then its saved cards)", () => {
  const ORDER = { ref: "D4821", status: "AWAITING_PAYMENT" };
  const CARD_LIST = [card("a", true), card("b")];
  function fakeApi(answers: Record<string, unknown>) {
    const call = vi.fn((method: string, _input: unknown) => Promise.resolve(answers[method]));
    return { api: { call } as unknown as Api, call };
  }

  it("reads the order first, then the cards (one call at a time, each with its own Turnstile token)", async () => {
    const { api, call } = fakeApi({
      getStatus: { ok: true, data: ORDER },
      listCards: { ok: true, data: { cards: CARD_LIST } },
    });
    expect(await loadForApproval(api)).toEqual({
      ok: true,
      data: { order: ORDER, cards: CARD_LIST },
    });
    expect(call.mock.calls.map((c) => c[0])).toEqual(["getStatus", "listCards"]);
    expect(call.mock.calls.map((c) => c[1])).toEqual([{}, {}]);
  });

  it("a refused order stops there, with its code", async () => {
    const { api, call } = fakeApi({ getStatus: { ok: false, code: "LINK_EXPIRED" } });
    expect(await loadForApproval(api)).toEqual({ ok: false, code: "LINK_EXPIRED" });
    expect(call).toHaveBeenCalledTimes(1);
  });

  it("refused cards come back with their code (the page offers to try again)", async () => {
    const { api } = fakeApi({
      getStatus: { ok: true, data: ORDER },
      listCards: { ok: false, code: "UNAVAILABLE" },
    });
    expect(await loadForApproval(api)).toEqual({ ok: false, code: "UNAVAILABLE" });
  });
});
