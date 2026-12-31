import type { Locale } from "@heydovo/contracts";
import { isPlainText, normalize, overCapChoice, RpcError } from "@heydovo/sdk";

import { fromTemplate } from "./messages";
import type { Outgoing } from "./messages";
import type { Services } from "./services";
import type { ConversationState } from "./state";

/**
 * "No courier can be had" (D-250; the contract is D-241): order-booking's `delivery.no_courier` is
 * texted once per order, and the customer picks it up or has it cancelled with a full refund. The
 * answer is a button of ours or the customer's own words, read here and never by the model, and
 * goes to order-booking's `chooseOverCapOption`, which alone changes the order and its money.
 *
 * An answer never lands on another order: a button names its order; words are taken only while
 * nothing else was said, by us or by the customer, since the offer's text, or when they name the
 * order. Anything less is asked about, once per offer, and then the conversation goes on normally.
 * The over-cap offer (D-022) has no text here yet (`TEMPLATE_TODO`), so none is ever open.
 */

export type OfferChoice = "pickup" | "cancel";

/** An offer our code texted, in the conversation's state until its `replyBy`. */
export interface OpenOffer {
  refId: string;
  ref: string;
  /** The order's person: only they answer it (D-135 item 3). */
  userId: string;
  vendorName: string;
  pickupRefundCents: number;
  cancelRefundCents: number;
  /** Nothing is asked or answered from here on (ms). */
  replyBy: number;
  /** When it was texted (ms). */
  sentAt: number;
  /** Words sent before this (ms) were typed before the text could be read: no answer to it. */
  readFrom: number;
  /** The conversation's sequence number of its text: the next one is the customer's reply. */
  seq: number;
  /** Its one repeat has been sent. */
  asked?: true;
  /** Something else said since may be what "cancel it" is about: words must name the order. */
  unsure?: true;
  /** What was chosen, and when (ms): the same answer sent twice changes and says nothing. */
  answered?: { choice: OfferChoice; at: number };
}

/** Delivery and a first look at a text take at least this long. */
export const READING_MS = 10_000;
/** The same answer again this soon is a repeat (or its queue message run again), not a new one. */
const REPEAT_MS = 2 * 60_000;

/** The buttons' ids name the order: a late tap can never answer another one. */
export const offerIds = (ref: string): Record<OfferChoice, string> => ({
  pickup: `nocourier:pickup:${ref}`,
  cancel: `nocourier:cancel:${ref}`,
});
const OFFER_BUTTON = /^nocourier:(pickup|cancel):([DP]\d{4,6})$/;

/** `delivery.no_courier`'s variables: the whole hours left, rounded down (0: under an hour). */
export function offerVars(
  offer: Pick<
    OpenOffer,
    "ref" | "vendorName" | "pickupRefundCents" | "cancelRefundCents" | "replyBy"
  >,
  now: number,
) {
  return {
    ref: offer.ref,
    vendorName: offer.vendorName.slice(0, 80),
    pickupRefundCents: offer.pickupRefundCents,
    cancelRefundCents: offer.cancelRefundCents,
    hoursLeft: Math.min(24, Math.max(0, Math.floor((offer.replyBy - now) / 3_600_000))),
  };
}

// --- The customer's words ------------------------------------------------------------------------

/** Said before or after an answer without changing it. */
const BEFORE = [
  // Before their first words alone: "ok pour annuler" agrees, "pour annuler" may ask how.
  ...["ok pour", "d'accord pour", "daccord pour", "oui pour"],
  ...["yes", "yeah", "yep", "ok", "okay", "k", "sure", "alright", "all right", "fine", "good"],
  ...["great", "perfect", "hi", "hey", "hello", "dovo", "oh", "well", "then", "so", "actually"],
  ...["please", "pls", "just", "no problem", "no worries", "thanks", "thank you", "sorry"],
  ...["oui", "ouais", "d'accord", "daccord", "bon", "bien", "tres bien", "parfait", "alors"],
  ...["c'est bon", "ca va", "bonjour", "allo", "merci", "desole", "pas de probleme"],
  ...["svp", "stp", "s'il vous plait", "s'il te plait"],
];
const AFTER = [
  ...["please", "pls", "plz", "thanks", "thank you", "thx", "then", "instead", "myself"],
  ...["now", "right now", "right away", "for me", "in that case", "in person"],
  ...["at the store", "from the store", "in store", "at the shop", "from there"],
  ...["svp", "stp", "s'il vous plait", "s'il te plait", "merci", "alors", "maintenant"],
  ...["tout de suite", "dans ce cas", "moi meme", "au magasin", "au commerce", "en magasin"],
  ...["sur place", "a la place", "plutot"],
];
/** "in 20 minutes", "dans 20 min": well within the store's hold, unlike "tomorrow". */
const SOON = / (?:in|within|dans) (?:about |environ )?\d{1,2} (?:min|mins|minutes)$/;

const IT =
  "(?:it|that|this|them|(?:(?:the|my|this|that) )?(?:(?:whole|entire) )?(?:order|food|groceries))";
const I_WILL =
  "(?:i'll|ill|i will|i want to|i'd like to|id like to|i would like to|i'd rather|id rather|i would rather|i prefer to|i'd prefer to|i would prefer to|i'm going to|im going to|i am going to|i'm gonna|im gonna|let me|we'll|we will|we want to|we'd like to|i think i'll|i guess i'll)";
const I_CAN = `(?:${I_WILL}|i can|we can|i'm able to|i'm happy to)`;
const GOING = "(?:just )?(?:go|come|(?:go|come|come by|stop by|swing by) and) ";
const GO = `(?:${GOING})?(?:just )?`;
const PICKUP_EN = "pick ?up";
const FINE = "(?:fine|good|ok|okay|great|perfect|best|better|easier|alright)";
const WANT = "(?:(?:i|we)(?:'d| would)?|id) (?:like|choose|prefer|want|take)";
const CHOOSE = "(?:(?:i|we)(?:'d| would)?|id) (?:choose|prefer|take)";
const TAKE =
  "(?:do|take|go with|go for|choose|make it|switch to|change to|(?:switch|change) it to)";
const REFUND =
  "(?: and (?:refund(?: me| it)?|(?:get|give me) (?:a|my|the) (?:full )?refund|get my money back))?(?: in full| (?:with|for) (?:a|the) full refund)?";

const PASSER =
  "(?:(?:(?:je vais|je peux|je veux|je voudrais|j'aimerais|jaimerais|je prefere|je prefererais|on va|on peut|nous allons) )?(?:passer|aller|venir)|j'irai|jirai|je passe|je passerai|je viens|je viendrai|on passe|on passera|nous passerons)";
const JE = `(?:${PASSER}|je vais|je peux|je veux|je voudrais|j'aimerais|jaimerais|je prefere|je prefererais|on va|on peut|nous allons)`;
const LA_COMMANDE = "(?:la commande|ma commande|cette commande|commande|l'epicerie|mon epicerie)";
const RAMASSAGE = "(?:ramassage|cueillette|pick ?up)";
const JE_VEUX =
  "(?:je veux|je voudrais|j'aimerais|jaimerais|je prefere|je prefererais|je choisis|je prends|je souhaite)";

// The whole message is one of these. Fixed text only: nothing from a message goes into a pattern.
const PICKUP_WORDS = [
  `(?:${I_CAN} ${GO})?(?:pick ${IT} up|${PICKUP_EN}(?: ${IT})?)`,
  `${I_CAN} (?:${GO}(?:collect|fetch)|${GOING}(?:just )?(?:get|grab)) ${IT}`,
  `(?:i'm|im|i am|we're|we are) (?:picking ${IT} up|picking up(?: ${IT})?|(?:coming|on my way|on our way) to (?:pick ${IT} up|${PICKUP_EN}(?: ${IT})?|get ${IT}))`,
  `(?:the )?${PICKUP_EN}(?: option)?(?: (?:is|would be|will be|sounds|seems) ${FINE}(?: (?:with|by|for) (?:me|us))?| ${FINE}| works| will work| will do| it is)?(?: (?:for|with) (?:me|us))?`,
  `(?:(?:${I_CAN}|let's|lets|you can|can you please|could you please) )?${TAKE} (?:the |a )?${PICKUP_EN}(?: option)?`,
  `${WANT} (?:the |a )?${PICKUP_EN}(?: option)?`,
  // French
  `(?:${JE} )?(?:la|le|les) (?:chercher|recuperer|ramasser)`,
  `${PASSER} (?:la|le|les) prendre`,
  `(?:${JE} )?(?:chercher|recuperer|ramasser) ${LA_COMMANDE}`,
  `je (?:la|le) (?:ramasse|recupere|ramasserai|recupererai)`,
  `(?:le |la )?${RAMASSAGE}(?: (?:me va|ca me va|c'est bon|c'est ok|c'est parfait|c'est correct|est parfaite?|est correcte?|me convient|ca marche|fonctionne))?`,
  `(?:${JE_VEUX}|va pour|allons y pour|changez pour|passez a) (?:le |la |un |une )?${RAMASSAGE}`,
];
const PICKUP = new RegExp(`^(?:${PICKUP_WORDS.join("|")})$`);

const CANCEL_WORDS = [
  `(?:(?:${I_WILL}|let's|lets|you can|you may|go ahead and|can you please|could you please|i need to|(?:i want|i'd like|i would like) you to) )?(?:just )?cancel(?: ${IT})?${REFUND}`,
  `(?:i want|i'd like|i would like) ${IT} cancell?ed`,
  `(?:the )?cancel(?:lation|ling|ing)?(?: option)? (?:is|would be|sounds) ${FINE}(?: (?:with|by|for) (?:me|us))?`,
  `(?:(?:${I_WILL}|let's|lets|you can) (?:do|take|go with|go for|choose)|${WANT}) (?:the |a )?(?:cancellation|cancel option)`,
  `(?:${I_WILL} (?:take|have|choose|go (?:with|for))|${CHOOSE}) (?:the |a |my )?full refund`,
  // French
  `(?:(?:${JE_VEUX}|je vais|vous pouvez|tu peux|on peut) )?(?:l'annuler|annuler(?: ${LA_COMMANDE}| ca)?)`,
  `annulez?(?: la| le| ca| ${LA_COMMANDE})?(?: et rembourse[zr]? moi(?: au complet)?)?`,
  `(?:j'annule|jannule|on annule)(?: ${LA_COMMANDE}| ca)?`,
  `(?:${JE_VEUX} )?(?:l'|une )annulation`,
  "je (?:choisis|prends|prefere|prefererais) (?:le |un )?remboursement (?:complet|au complet|total)",
];
const CANCEL = new RegExp(`^(?:${CANCEL_WORDS.join("|")})$`);

/** Perhaps an answer, perhaps "I'll take it" or the door: asked about. */
const PERHAPS_WORDS = [`${I_CAN} (?:just )?(?:get|grab) ${IT}`, `(?:${JE} )?(?:la|le|les) prendre`];
const PERHAPS = new RegExp(`^(?:${PERHAPS_WORDS.join("|")})$`);

/** An order a message names: "D4821", "#D4821", "order 4821", "la commande D4821". */
const NAMED =
  /(?:\b(?:for|on|pour) )?(?:\b(?:the|my|la|ma) )?(?:\b(?:order|commande) )?(?:\b(?:number|numero) )?\b([dpb]?\d{4,6})\b/g;

const trimmed = (text: string): string => {
  let rest = text.replace(SOON, "");
  for (;;) {
    // From the top of the list each time: "oui, ok pour" is "oui" and then "ok pour".
    const before = BEFORE.find((word) => rest.startsWith(`${word} `));
    const after = AFTER.find((word) => rest.endsWith(` ${word}`));
    if (before !== undefined) rest = rest.slice(before.length + 1);
    else if (after !== undefined) rest = rest.slice(0, -after.length - 1);
    else return rest;
  }
};

/**
 * What a message says to the offer. Only the whole message counts, so "don't cancel", "cancel if no
 * one is found by 6" and "I'll pick it up tomorrow" are no answer, nor is a question or any symbol
 * but plain punctuation (the sdk's `isPlainText`). The sdk's over-cap words count, "pay" does not.
 */
export function readAnswer(text: string): { choice?: OfferChoice; refs: string[] } {
  if (text.length > 160) return { refs: [] };
  const plain = text.replace(/#(?=\s?[dpb]?\d)/gi, "");
  const normal = normalize(plain);
  const refs = Array.from(normal.matchAll(NAMED), (match) => match[1] ?? "");
  if (!isPlainText(plain)) return { refs };
  const core = trimmed(normal.replace(NAMED, " ").replace(/\s+/g, " ").trim());
  const word = overCapChoice({ text: core });
  if (word === "pickup" || PICKUP.test(core)) return { choice: "pickup", refs };
  if (word === "cancel" || CANCEL.test(core)) return { choice: "cancel", refs };
  return { refs };
}

/** Words that are about picking up, a refund or cancelling, whoever says them. */
const CHOOSING =
  /\b(?:pick(?:ing|ed)? ?up|pick(?:ing|ed)? (?:it|them|that|(?:the|your|my) order) up|collect\w*|cancel\w*|refund\w*|annul\w*|ramass\w*|cueillette|chercher|recuper\w*|rembours\w*)\b/;
/** With them, what a question of ours about how an order gets there says. */
const GETTING =
  /\b(?:deliver\w*|driver|courier|livr\w*|coursier|store|magasin|commerce|get it|come by)\b/;
/** A customer who would rather we went on looking, or asks about the driver. */
const WAITING =
  /\b(?:deliver\w*|driver|courier|livr\w*|coursier|wait\w*|attend\w*|keep (?:looking|trying)|continue\w*)\b/;
/** A reply that means something only to the text just before it. */
const BARE =
  /^(?:yes|yeah|yep|y|ok|okay|sure|fine|no|nope|oui|ouais|non|d'accord|daccord|either|either one|whichever|whatever|both|the first(?: one| option)?|first(?: one)?|the second(?: one| option)?|second(?: one)?|1|2|le premier|la premiere|le deuxieme|la deuxieme|comme vous voulez|n'importe)$/;

/** A home visit has no courier: "cancel my booking" is never about an offer. */
const BOOKING = /\b(?:bookings?|appointments?|rendez vous|rdv|reservations?)\b/;

const short = (text: string) => text.length <= 160;
const aboutChoosing = (text: string) => {
  if (!short(text)) return false;
  const normal = normalize(text);
  return (CHOOSING.test(normal) || PERHAPS.test(trimmed(normal))) && !BOOKING.test(normal);
};
const repliesToIt = (text: string) => {
  const normal = normalize(text);
  return short(text) && (BARE.test(trimmed(normal)) || BARE.test(normal) || WAITING.test(normal));
};

// --- Which offer a message answers ---------------------------------------------------------------

/** What a customer's message is to the open offers. */
export type OfferReply =
  | { kind: "answer"; offer: OpenOffer; choice: OfferChoice }
  /** Not clear, or not clearly for this order: the offer is texted once more. */
  | { kind: "ask"; offer: OpenOffer }
  /** What was already chosen, said again: nothing to do. */
  | { kind: "repeated" }
  /** A button of an offer that is over. */
  | { kind: "closed"; choice: OfferChoice; ref: string }
  | { kind: "none" };

export interface OfferMessage {
  text: string;
  buttonId?: string;
  /** When it came in (ms). */
  at: number;
  seq: number;
  now: number;
}

/** Keeps only the offers `still` open; the others are over. */
export function keepOffers(state: ConversationState, still: (offer: OpenOffer) => boolean): void {
  const left = (state.offers ?? []).filter(still);
  if (left.length === 0) delete state.offers;
  else state.offers = left;
}

const names = (refs: readonly string[], offer: OpenOffer) => {
  const ref = offer.ref.toLowerCase();
  return refs.includes(ref) || refs.includes(ref.slice(1));
};

/**
 * What a message is to the open offers. While a person on our team has the conversation (or had it
 * until this message), what they asked is not seen here, and "yes cancel it" may answer them: then
 * only a button, or words that name the order, are an answer.
 */
export function readReply(state: ConversationState, message: OfferMessage): OfferReply {
  const offers = state.offers ?? [];
  const isSure = (o: OpenOffer) => o.unsure === undefined && !state.handoff;
  const isRepeat = (o: OpenOffer, choice: OfferChoice | undefined) =>
    o.answered?.choice === choice && message.now - (o.answered?.at ?? 0) < REPEAT_MS;
  const button = OFFER_BUTTON.exec(message.buttonId ?? "");
  if (button?.[1] !== undefined && button[2] !== undefined) {
    const [choice, ref] = [button[1] as OfferChoice, button[2]];
    const offer = offers.find((o) => o.ref === ref);
    if (offer !== undefined && isRepeat(offer, choice)) return { kind: "repeated" };
    if (offer === undefined || offer.answered !== undefined) return { kind: "closed", choice, ref };
    return { kind: "answer", offer, choice };
  }
  if (message.buttonId !== undefined || offers.length === 0) return { kind: "none" };

  const { choice, refs } = readAnswer(message.text);
  const readable = offers.filter((o) => message.at >= o.readFrom);
  const open = readable.filter((o) => o.answered === undefined);
  // Asked again only while it has not been, the latest first, and never over a summary's own yes.
  const ask = (among: readonly OpenOffer[]): OfferReply => {
    const offer = among.filter((o) => o.asked === undefined).at(-1);
    return offer === undefined || state.pending !== undefined
      ? { kind: "none" }
      : { kind: "ask", offer };
  };

  if (refs.length > 0) {
    // Another order, or several: not an answer to an offer.
    if (new Set(refs).size > 1) return { kind: "none" };
    const named = readable.find((o) => names(refs, o));
    if (named === undefined) return { kind: "none" };
    if (named.answered !== undefined) {
      return isRepeat(named, choice) ? { kind: "repeated" } : { kind: "none" };
    }
    return choice === undefined ? ask([named]) : { kind: "answer", offer: named, choice };
  }
  if (choice !== undefined) {
    const sure = open.filter(isSure);
    const only = sure[0];
    if (sure.length === 1 && only !== undefined) return { kind: "answer", offer: only, choice };
    if (open.length > 0) return ask(open);
    // Nothing is open: the same answer sent twice, with nothing said since that it could be about.
    const again = readable.some((o) => isRepeat(o, choice) && isSure(o));
    return again ? { kind: "repeated" } : { kind: "none" };
  }
  if (aboutChoosing(message.text)) return ask(open);
  // Any other reply counts only straight after the offer's own text.
  const last = open.filter((o) => message.seq === o.seq + 1);
  return repliesToIt(message.text) ? ask(last) : { kind: "none" };
}

/** A question of Dovo's whose answer could be a bare "pickup" or "cancel it". */
export const asksAboutGetting = (text: string) => {
  const normal = normalize(text);
  return text.includes("?") && (CHOOSING.test(normal) || GETTING.test(normal));
};

/**
 * Something else was said, by the customer or by us (`except`: about that offer's own order): a bare
 * "cancel it" may now be about that, so it is asked about, or must name the order.
 */
export function makeUnsure(state: ConversationState, except?: string): void {
  for (const offer of state.offers ?? []) if (offer.refId !== except) offer.unsure = true;
}

/**
 * Asked before the offer is repeated, whose text says no driver can be found. "over": the order moved
 * on, has a courier (READY, with the courier's page: only that it is there is read), or is not this
 * person's. "unknown": order-booking did not say, so nothing that may be untrue is texted. A courier
 * booked without a page is not seen here until its driver is named (COURIER_ASSIGNED); an answer
 * given meanwhile is refused by order-booking (`choose`).
 */
export async function stillOffered(
  orders: Services["orders"],
  offer: OpenOffer,
  correlationId: string,
): Promise<"open" | "over" | "unknown"> {
  if (orders === undefined) return "unknown";
  try {
    const { status, courierTrackingUrl } = await orders.getStatus(
      { refId: offer.refId, userId: offer.userId },
      { correlationId },
    );
    return status === "READY" && courierTrackingUrl === undefined ? "open" : "over";
  } catch (error) {
    return error instanceof RpcError && error.code === "NOT_FOUND" ? "over" : "unknown";
  }
}

/** The offer texted again, naming its order: words that follow are about it once more. */
export function askAgain(offer: OpenOffer, locale: Locale, seq: number, now: number): Outgoing {
  offer.asked = true;
  // Words typed before this text may be about whatever made it unsure.
  if (offer.unsure !== undefined) offer.readFrom = now + READING_MS;
  delete offer.unsure;
  offer.seq = seq + 1;
  return fromTemplate("delivery.no_courier", locale, offerVars(offer, now), offerIds(offer.ref));
}

/**
 * The order moved on: its offer is over. `as`: its own event says it was cancelled or is ready to be
 * picked up, so the answer that may have caused it, run again, is a repeat (nothing is told twice).
 */
export function closeOffer(
  state: ConversationState,
  refId: string,
  as?: { choice: OfferChoice; at: number },
): boolean {
  const offer = state.offers?.find((o) => o.refId === refId);
  if (offer === undefined || state.offers === undefined) return false;
  if (as === undefined) keepOffers(state, (o) => o !== offer);
  else offer.answered ??= as;
  return true;
}

/**
 * The answer, to order-booking. "over": the offer is no longer open there (a courier was booked, it
 * was answered, it lapsed), and closes here too. Anything else that fails throws, and it stays open.
 * A cancellation is told by the caller, so `order.cancelled` is marked as told; a pickup is told by
 * its own events (`order.ready` with the code, `refund.issued`).
 */
export async function choose(
  orders: NonNullable<Services["orders"]>,
  state: ConversationState,
  offer: OpenOffer,
  choice: OfferChoice,
  /** One per customer message, and per order: a repeat changes nothing more. */
  keyBase: string,
  correlationId: string,
  now: number,
): Promise<{ refundCents: number } | "over"> {
  try {
    const out = await orders.chooseOverCapOption(
      {
        orderId: offer.refId,
        userId: offer.userId,
        choice,
        idempotencyKey: `${keyBase}:offer:${offer.ref}`,
      },
      { correlationId },
    );
    offer.answered = { choice, at: now };
    if (choice === "cancel") {
      state.recent = [...state.recent, `cancelled:${offer.refId}`].slice(-50);
    }
    return { refundCents: out.refundCents };
  } catch (error) {
    const code = error instanceof RpcError ? error.code : undefined;
    if (code !== "INVALID_TRANSITION" && code !== "NOT_FOUND") throw error;
    closeOffer(state, offer.refId);
    return "over";
  }
}
