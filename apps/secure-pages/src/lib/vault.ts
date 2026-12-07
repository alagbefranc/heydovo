import type { Locale } from "@heydovo/contracts";

import type { Api, ApiResult, Output } from "./api";
import { type Messages, fill } from "./i18n";

/**
 * The Vault page's rules that are not React (D-089, D-156; docs/design/vault-and-points.md), kept
 * pure so they are unit-tested (test/vault.test.ts). Cards are shown as their brand's name in text
 * and the last 4 digits: never a drawn logo, never a card number.
 */

/** The most cards the Vault keeps (D-156 item 7); the wallet refuses an 11th (LIMIT_EXCEEDED). */
export const VAULT_MAX_CARDS = 10;

const BRANDS: Readonly<Record<string, string>> = {
  visa: "Visa",
  mastercard: "Mastercard",
  amex: "American Express",
  discover: "Discover",
  diners: "Diners Club",
  jcb: "JCB",
  unionpay: "UnionPay",
  interac: "Interac",
};

/**
 * Stripe's brand value as people say it; anything else is the plain word ("Card", "Carte"). Only
 * the table's own names count, never the object's machinery ("constructor", "toString").
 */
export function brandName(brand: string, fallback: string): string {
  return knownBrand(brand) ?? fallback;
}

/** The brand's name, only for a brand this page knows (never an object's own property). */
function knownBrand(brand: string): string | undefined {
  return Object.hasOwn(BRANDS, brand) ? BRANDS[brand] : undefined;
}

/** What the page writes for a card: "Visa •••• 4242" (the brand in text, the last 4). */
export function cardLabel(card: { brand: string; last4: string }, t: Messages): string {
  return fill(t.vaultCard, { brand: brandName(card.brand, t.vaultCardGeneric), last4: card.last4 });
}

/**
 * What a screen reader says for it, and what sentences name: "Visa ending in 4242" (dots are not
 * read well); in French « la carte Visa se terminant par 4242 », which reads inside a sentence. An
 * unknown brand: "Card ending in 0005", « la carte se terminant par 0005 ».
 */
export function cardSpoken(card: { brand: string; last4: string }, t: Messages): string {
  const brand = knownBrand(card.brand);
  return brand === undefined
    ? fill(t.vaultCardSpokenGeneric, { last4: card.last4 })
    : fill(t.vaultCardSpoken, { brand, last4: card.last4 });
}

/** The day points arrive ("Dec 9", « 9 déc. »), in the browser's time zone as every time shown. */
export function arrivalDay(iso: string, locale: Locale): string {
  return new Intl.DateTimeFormat(locale === "fr" ? "fr-CA" : "en-CA", {
    month: "short",
    day: "numeric",
  }).format(new Date(iso));
}

/** A points balance with the page's digits; below zero after a clawback (D-089). */
export function formatPoints(points: number, locale: Locale): string {
  return new Intl.NumberFormat(locale === "fr" ? "fr-CA" : "en-CA").format(points);
}

/** MM/YY, as printed on the card. */
export function expiry(expMonth: number, expYear: number): string {
  return `${String(expMonth).padStart(2, "0")}/${String(expYear % 100).padStart(2, "0")}`;
}

/**
 * A card works through the last day of its expiry month, in the customer's own time zone (the
 * browser's, as every time the pages show), so a card is never "expired" on its month's last evening.
 */
export function isExpired(expMonth: number, expYear: number, now: Date): boolean {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  return expYear < year || (expYear === year && expMonth < month);
}

/** Adding is offered under the cap only; a Vault over it still opens, so a card can be removed. */
export function canAddCard(count: number): boolean {
  return count < VAULT_MAX_CARDS;
}

interface Choice {
  cardId: string;
  isDefault: boolean;
}

/** The list once setDefaultCard answered: only that card is the default. */
export function withDefault<T extends Choice>(cards: readonly T[], cardId: string): T[] {
  return cards.map((c) => ({ ...c, isDefault: c.cardId === cardId }));
}

/**
 * The list once removeCard answered. Removing the default makes another card the default at the
 * wallet, which the page does not guess: no card is marked, and `defaultMoved` says to tell the
 * person another card is now the default.
 */
export function withoutCard<T extends Choice>(
  cards: readonly T[],
  cardId: string,
): { cards: T[]; defaultMoved: boolean } {
  const removed = cards.find((c) => c.cardId === cardId);
  const rest = cards.filter((c) => c.cardId !== cardId);
  const defaultMoved = removed?.isDefault === true && rest.length > 0;
  return {
    cards: defaultMoved ? rest.map((c) => ({ ...c, isDefault: false })) : rest,
    defaultMoved,
  };
}

/**
 * The saved cards the approve page may offer with the PIN, or null when it must ask for none
 * (golden rule 8: a PIN approves a saved card): no card saved (without one, an order goes by
 * payment link, docs/design/vault-and-points.md), or a card without its id (the approval could not
 * name the card shown).
 */
export function approvalCards<T extends { cardId: unknown }>(cards: readonly T[]): T[] | null {
  if (cards.length === 0) return null;
  return cards.every((c) => typeof c.cardId === "string" && c.cardId.length > 0)
    ? [...cards]
    : null;
}

/** What the approve page's PIN sends: always with the card it showed (D-156 item 8). */
export function approvalInput(
  pin: string,
  card: { cardId: string },
): { pin: string; savedCardId: string } {
  return { pin, savedCardId: card.cardId };
}

/**
 * The card the approve page shows under "Paying with" (D-156 item 8): the one chosen for this
 * order, else the default, else the first (the oldest), as the wallet picks one. The page sends
 * its id with the PIN, so the approval is for the card shown.
 */
export function shownCard<T extends Choice>(
  cards: readonly T[],
  chosen: string | null,
): T | undefined {
  return cards.find((c) => c.cardId === chosen) ?? cards.find((c) => c.isDefault) ?? cards[0];
}

/**
 * The approve page's two reads (D-156 item 8): the order (order-booking) and then the saved cards
 * (the wallet's `listCards`: brand, last 4, the default, never the expiry). One after the other, so
 * each solves its own Turnstile token; either refusal comes back with its code, and a "try again"
 * reads both again (reads change nothing).
 */
export async function loadForApproval(
  api: Api,
): Promise<ApiResult<{ order: Output<"getStatus">; cards: Output<"listCards">["cards"] }>> {
  const order = await api.call("getStatus", {});
  if (!order.ok) return order;
  const cards = await api.call("listCards", {});
  if (!cards.ok) return cards;
  return { ok: true, data: { order: order.data, cards: cards.data.cards } };
}
