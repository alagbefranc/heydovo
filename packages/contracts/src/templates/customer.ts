import { z } from "zod";

import {
  Cents,
  HttpsUrl,
  OrderRef,
  PickupCode,
  PositiveCents,
  ProductOrderRef,
  text,
} from "../common/primitives";
import { ClientName } from "../rpc/auth-security-service";
import { defineTemplates, money, template } from "./define";

/**
 * Customer messages (docs/CONVERSATION.md). `text` is the complete SMS form; `rich` adds buttons
 * for WhatsApp and RCS. Times and dates arrive already formatted for the reader, as a short phrase
 * in the reader's language ("about 45 min", "by 6:30 pm", "environ 45 min").
 *
 * No command words (docs/CONVERSATION.md §1.1): a template never says "Reply YES", CHANGE, CANCEL,
 * AGENT and the like. It asks naturally ("Want me to place the order?") and the consent check reads
 * whatever the person replies; typed YES / NO still work without being advertised. The only keyword
 * shown is STOP / ARRÊT, in `marketing.footer_stop` and the opt-in reply `messaging.start_confirmed`
 * (D-113), where law and carriers require it. No template
 * asks for a typed code (D-074, D-081 A2): "That wasn't me" is the alert's one-use `not_me` link
 * (or a button whose tap reaches our code), and a paid cancellation is confirmed on our page.
 */

// --- Shared variable shapes ----------------------------------------------------------------------

/** A short phrase giving a time, already in the reader's language and time zone. */
const When = text(40);

/** Minutes a link stays valid; the sender passes the configured TTL. */
const Minutes = z.int().min(1).max(120);

const RefundTo = z.enum(["wallet", "card"]);

/**
 * How the total is paid (D-134; a saved card or a link, never both, D-089 item 4): the saved card
 * by brand and last four digits, approved with the PIN, or a secure payment link.
 */
const Payment = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("card"),
    brand: text(20),
    last4: z.string().regex(/^\d{4}$/),
  }),
  z.strictObject({ kind: z.literal("link") }),
]);
type Payment = z.output<typeof Payment>;

const LineItem = z.strictObject({
  name: text(60),
  qty: z.int().min(1).max(99),
  unitPriceCents: Cents,
});
type LineItem = z.output<typeof LineItem>;

const ProductFulfilment = z.discriminatedUnion("kind", [
  /** `eta`: "about 45 min". */
  z.strictObject({ kind: z.literal("delivery"), feeCents: Cents, eta: When }),
  /** `ready`: "in about 20 min", "by 6:30 pm". */
  z.strictObject({ kind: z.literal("pickup"), address: text(160), ready: When }),
]);

// --- Shared wording ------------------------------------------------------------------------------

function paymentEn(payment: Payment, pointsCents?: number): string {
  const how =
    payment.kind === "card"
      ? `Pay with ${payment.brand} •••• ${payment.last4}, approved with your PIN.`
      : "Pay by secure link.";
  return pointsCents === undefined ? how : `Points used: ${money(pointsCents, "en")}. ${how}`;
}

function paymentFr(payment: Payment, pointsCents?: number): string {
  const how =
    payment.kind === "card"
      ? `Paiement avec ${payment.brand} •••• ${payment.last4}, approuvé avec votre NIP.`
      : "Paiement par lien sécurisé.";
  return pointsCents === undefined ? how : `Points utilisés : ${money(pointsCents, "fr")}. ${how}`;
}

function itemsEn(items: readonly LineItem[]): string {
  return items
    .map((item) =>
      item.qty > 1
        ? `${item.name} x${item.qty} at ${money(item.unitPriceCents, "en")} each`
        : `${item.name} at ${money(item.unitPriceCents, "en")}`,
    )
    .join(", ");
}

function itemsFr(items: readonly LineItem[]): string {
  return items
    .map((item) =>
      item.qty > 1
        ? `${item.name} x${item.qty} à ${money(item.unitPriceCents, "fr")} chacun`
        : `${item.name} à ${money(item.unitPriceCents, "fr")}`,
    )
    .join(", ");
}

const refundToEn = {
  wallet: "in your wallet right away",
  card: "on your card within 5 to 10 business days",
};
const refundToFr = {
  wallet: "dans votre portefeuille tout de suite",
  card: "sur votre carte d'ici 5 à 10 jours ouvrables",
};

/**
 * The "change my PIN" offer after an exposure check that could not run (D-051): a one-tap link, or,
 * when the link could not be made (auth-security is down), an offer to send one.
 */
const changePinEn = (url: string | undefined, later: boolean | undefined): string =>
  url !== undefined
    ? ` If you'd like to change your PIN now, just tap: ${url}`
    : later === true
      ? " If you'd like to change your PIN, just ask me for a link."
      : "";
const changePinFr = (url: string | undefined, later: boolean | undefined): string =>
  url !== undefined
    ? ` Si vous voulez changer votre NIP maintenant, touchez ici : ${url}`
    : later === true
      ? " Si vous voulez changer votre NIP, demandez-moi simplement un lien."
      : "";

// --- "Was this you?" (docs/CONVERSATION.md §6) ------------------------------------------------

const NOT_ME_BUTTON = {
  kind: "not_me",
  label: { en: "That wasn't me", fr: "Ce n'était pas moi" },
} as const;

/**
 * The two answers to a "Was this you?" alert. The sender ties each button id to the alert. "Yes, it
 * was me" unlocks nothing on its own; "That wasn't me" freezes at once.
 */
const WAS_THIS_YOU_BUTTONS = [
  { kind: "was_me", label: { en: "Yes, it was me", fr: "Oui, c'était moi" } },
  NOT_ME_BUTTON,
] as const;

const WAS_THIS_YOU_EN = "Was this you?";
const WAS_THIS_YOU_FR = "Était-ce vous?";

/**
 * The plain (SMS) answer to "Was this you?": the secure one-use `not_me` link, no typed code
 * (D-074, D-081 A2). The link can only freeze, never unlock (D-047). The rich form has the buttons.
 */
const notMeReplyEn = (url: string) => `If it wasn't you, tap this secure link: ${url}`;
const notMeReplyFr = (url: string) => `Si ce n'était pas vous, touchez ce lien sécurisé : ${url}`;

// --- Summaries -----------------------------------------------------------------------------------

const SummaryProductVars = z.strictObject({
  vendorName: text(80),
  items: z.array(LineItem).min(1).max(10),
  fulfilment: ProductFulfilment,
  serviceFeeCents: Cents,
  taxCents: Cents,
  totalCents: PositiveCents,
  payment: Payment,
  /** Dovo Points used toward the total (D-089), on their own line (D-134). */
  pointsCents: PositiveCents.optional(),
});
type SummaryProductVars = z.output<typeof SummaryProductVars>;

function summaryProductEn(v: SummaryProductVars): string {
  const f = v.fulfilment;
  const how =
    f.kind === "delivery"
      ? `Delivery ${money(f.feeCents, "en")}, ${f.eta}.`
      : `Pickup at ${f.address}, ready ${f.ready}. No delivery fee.`;
  return `${v.vendorName}: ${itemsEn(v.items)}. ${how} Service fee ${money(v.serviceFeeCents, "en")}. Tax ${money(v.taxCents, "en")}. Total ${money(v.totalCents, "en")}. ${paymentEn(v.payment, v.pointsCents)}`;
}

function summaryProductFr(v: SummaryProductVars): string {
  const f = v.fulfilment;
  const how =
    f.kind === "delivery"
      ? `Livraison ${money(f.feeCents, "fr")}, ${f.eta}.`
      : `Ramassage au ${f.address}, prête ${f.ready}. Pas de frais de livraison.`;
  return `${v.vendorName} : ${itemsFr(v.items)}. ${how} Frais de service ${money(v.serviceFeeCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Total ${money(v.totalCents, "fr")}. ${paymentFr(v.payment, v.pointsCents)}`;
}

const PLACE_ORDER_EN = "Want me to place the order?";
const PLACE_ORDER_FR = "Voulez-vous que je passe la commande?";

/** The other choices, in plain words; a delivery can become a pickup. */
function productOptionsEn(v: SummaryProductVars): string {
  return v.fulfilment.kind === "delivery"
    ? "If you'd rather pick it up yourself, change something or not go ahead, just say so."
    : "If you'd like to change something or not go ahead, just say so.";
}

function productOptionsFr(v: SummaryProductVars): string {
  return v.fulfilment.kind === "delivery"
    ? "Si vous préférez la récupérer vous-même, changer quelque chose ou ne pas commander, dites-le-moi."
    : "Si vous voulez changer quelque chose ou ne pas commander, dites-le-moi.";
}

const SummaryBookingVars = z.strictObject({
  vendorName: text(80),
  service: text(120),
  /** "tonight, arriving 8:15 pm". */
  slot: When,
  calloutFeeCents: Cents,
  serviceFeeCents: Cents,
  taxCents: Cents,
  totalCents: PositiveCents,
  payment: Payment,
  /** Dovo Points used toward the total (D-089), on their own line (D-134). */
  pointsCents: PositiveCents.optional(),
});
type SummaryBookingVars = z.output<typeof SummaryBookingVars>;

function summaryBookingEn(v: SummaryBookingVars): string {
  return `${v.vendorName} will come to you for: ${v.service}, ${v.slot}. Call-out fee ${money(v.calloutFeeCents, "en")}, held when you book. Any extra work is quoted on site and needs your OK. No delivery fee. Service fee ${money(v.serviceFeeCents, "en")}. Tax ${money(v.taxCents, "en")}. Total ${money(v.totalCents, "en")}. ${paymentEn(v.payment, v.pointsCents)}`;
}

function summaryBookingFr(v: SummaryBookingVars): string {
  return `${v.vendorName} viendra chez vous pour : ${v.service}, ${v.slot}. Frais de déplacement ${money(v.calloutFeeCents, "fr")}, retenus à la réservation. Tout travail en plus est estimé sur place et demande votre accord. Pas de frais de livraison. Frais de service ${money(v.serviceFeeCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Total ${money(v.totalCents, "fr")}. ${paymentFr(v.payment, v.pointsCents)}`;
}

const BOOK_IT_EN = "Shall I book it?";
const BOOK_IT_FR = "Voulez-vous que je réserve?";
const BOOKING_OPTIONS_EN = "If you'd like to change something or not go ahead, just say so.";
const BOOKING_OPTIONS_FR = "Si vous voulez changer quelque chose ou ne pas réserver, dites-le-moi.";

// --- Final quote ---------------------------------------------------------------------------------

/**
 * The pro's final price (D-166 items 2, 3, 4, 18): the whole job before tax (call-out included),
 * the tax, the unchanged service fee and the total, against what the customer already approved.
 * The customer approves or declines on the `final_price` page (`url`), never by a chat reply; the
 * PIN is named only when the total is higher and a saved card pays (a link payer pays the
 * difference by a second link). No points on bookings (item 12).
 */
const FinalQuoteVars = z
  .strictObject({
    ref: OrderRef,
    vendorName: text(80),
    /** The pro's notes (submitFinalQuote's `notes`, up to 500); optional, as the notes are. */
    work: text(500).optional(),
    priceCents: PositiveCents,
    taxCents: Cents,
    serviceFeeCents: Cents,
    totalCents: PositiveCents,
    /** The total the customer already approved (the call-out's summary). */
    approvedCents: Cents,
    payment: Payment,
    /** A revised price after the customer declined the first (item 21). */
    revised: z.boolean(),
    /** The `final_price` page. */
    url: HttpsUrl,
  })
  .refine((v) => v.totalCents === v.priceCents + v.taxCents + v.serviceFeeCents, {
    message: "totalCents must equal price + tax + service fee",
    path: ["totalCents"],
  });
type FinalQuoteVars = z.output<typeof FinalQuoteVars>;

function finalQuoteEn(v: FinalQuoteVars): string {
  const extra = v.totalCents - v.approvedCents;
  const what = v.revised ? "a revised final price" : "the final price";
  const work = v.work === undefined ? "" : `: ${v.work}`;
  const head = `${v.vendorName} sent ${what} for booking ${v.ref}${work}. Price ${money(v.priceCents, "en")}. Tax ${money(v.taxCents, "en")}. Service fee ${money(v.serviceFeeCents, "en")}. Total ${money(v.totalCents, "en")}.`;
  const how =
    extra <= 0
      ? "That's within what you already approved."
      : v.payment.kind === "card"
        ? `That's ${money(extra, "en")} more than you approved: you'd confirm the extra with your PIN on the page.`
        : `That's ${money(extra, "en")} more than you approved: you'd pay the extra by secure link after approving.`;
  return `${head} ${how} Nothing more is charged without your OK.`;
}

function finalQuoteFr(v: FinalQuoteVars): string {
  const extra = v.totalCents - v.approvedCents;
  const what = v.revised ? "un prix final révisé" : "le prix final";
  const work = v.work === undefined ? "" : ` : ${v.work}`;
  const head = `${v.vendorName} a envoyé ${what} pour la réservation ${v.ref}${work}. Prix ${money(v.priceCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Frais de service ${money(v.serviceFeeCents, "fr")}. Total ${money(v.totalCents, "fr")}.`;
  const how =
    extra <= 0
      ? "C'est dans ce que vous avez déjà approuvé."
      : v.payment.kind === "card"
        ? `C'est ${money(extra, "fr")} de plus que ce que vous avez approuvé : vous confirmeriez ce supplément avec votre NIP sur la page.`
        : `C'est ${money(extra, "fr")} de plus que ce que vous avez approuvé : vous paieriez ce supplément par lien sécurisé après l'avoir accepté.`;
  return `${head} ${how} Rien de plus n'est facturé sans votre accord.`;
}

/**
 * The booking is done (D-166 items 5, 19): what was charged, and how. `calloutOnly` when the final
 * price went unanswered or was declined twice, so only the approved call-out was charged and staff
 * settle the rest with the pro; it promises the customer no contact (D-169 L7).
 */
const BookingDoneVars = z.strictObject({
  ref: OrderRef,
  vendorName: text(80),
  chargedCents: PositiveCents,
  payment: Payment,
  calloutOnly: z.boolean(),
});
type BookingDoneVars = z.output<typeof BookingDoneVars>;

function chargedOnEn(payment: Payment): string {
  return payment.kind === "card"
    ? `on your ${payment.brand} •••• ${payment.last4}`
    : "by your secure link";
}

function chargedOnFr(payment: Payment): string {
  return payment.kind === "card"
    ? `sur votre ${payment.brand} •••• ${payment.last4}`
    : "par votre lien sécurisé";
}

function bookingDoneEn(v: BookingDoneVars): string {
  const charged = `${money(v.chargedCents, "en")} was charged ${chargedOnEn(v.payment)}`;
  return v.calloutOnly
    ? `Booking ${v.ref} with ${v.vendorName} is closed. Your pro's call-out has been charged: ${charged}. Our team will follow up with your pro about the rest of the work.`
    : `Booking ${v.ref} with ${v.vendorName} is done. ${charged}. Thanks for booking with Hey Dovo!`;
}

function bookingDoneFr(v: BookingDoneVars): string {
  const charged = `${money(v.chargedCents, "fr")} a été facturé ${chargedOnFr(v.payment)}`;
  return v.calloutOnly
    ? `La réservation ${v.ref} avec ${v.vendorName} est fermée. Les frais de déplacement de votre professionnel ont été facturés : ${charged}. Notre équipe fera le suivi avec votre professionnel pour le reste des travaux.`
    : `La réservation ${v.ref} avec ${v.vendorName} est terminée. ${charged}. Merci d'avoir réservé avec Hey Dovo!`;
}

// --- Cancellation --------------------------------------------------------------------------------

const CancelConfirmVars = z
  .strictObject({
    ref: OrderRef,
    refundCents: Cents,
    paidCents: PositiveCents,
    refundTo: RefundTo,
    /**
     * The paid-cancellation link (§8), present exactly when cancelling costs the customer money: the
     * refund is less than what was paid (docs/ALGORITHMS.md §14). The customer confirms on that page
     * with the PIN, on every channel (D-074, D-079); a full refund needs no page (D-075).
     */
    cancelUrl: HttpsUrl.optional(),
    /** Added after v1 (D-188): a booking's cancel says "booking", not "order". */
    booking: z.boolean().optional(),
  })
  .refine((v) => v.refundCents <= v.paidCents, {
    message: "The refund cannot be more than what was paid",
    path: ["refundCents"],
  })
  .refine((v) => (v.cancelUrl !== undefined) === v.refundCents < v.paidCents, {
    message: "A refund less than what was paid needs the paid-cancellation link, and only then",
    path: ["cancelUrl"],
  });
type CancelConfirmVars = z.output<typeof CancelConfirmVars>;

function cancelOfferEn(v: CancelConfirmVars): string {
  const paid = money(v.paidCents, "en");
  const back =
    v.refundCents === v.paidCents
      ? `You'd get the full ${paid} back ${refundToEn[v.refundTo]}.`
      : v.refundCents === 0
        ? `You wouldn't get any of the ${paid} you paid back.`
        : `You'd get ${money(v.refundCents, "en")} back ${refundToEn[v.refundTo]} (you paid ${paid}).`;
  return `Want me to cancel ${v.booking === true ? "booking" : "order"} ${v.ref}? ${back}`;
}

function cancelOfferFr(v: CancelConfirmVars): string {
  const paid = money(v.paidCents, "fr");
  const back =
    v.refundCents === v.paidCents
      ? `Vous récupéreriez la totalité des ${paid} payés, ${refundToFr[v.refundTo]}.`
      : v.refundCents === 0
        ? `Vous ne récupéreriez rien des ${paid} payés.`
        : `Vous récupéreriez ${money(v.refundCents, "fr")} ${refundToFr[v.refundTo]} (vous avez payé ${paid}).`;
  return `Voulez-vous que j'annule la ${v.booking === true ? "réservation" : "commande"} ${v.ref}? ${back}`;
}

/** A paid cancellation only: the page where the customer confirms with the PIN (D-074, D-079). */
function cancelLinkEn(v: CancelConfirmVars): string {
  return v.cancelUrl === undefined
    ? ""
    : ` To cancel, confirm on this secure page with your PIN: ${v.cancelUrl}`;
}

function cancelLinkFr(v: CancelConfirmVars): string {
  return v.cancelUrl === undefined
    ? ""
    : ` Pour annuler, confirmez sur cette page sécurisée avec votre NIP : ${v.cancelUrl}`;
}

const cancelReasonEn = {
  customer: "as you asked",
  vendor_declined: "because the store could not take it",
  not_accepted: "because the store did not accept it in time",
  vendor_cancelled: "because the vendor cancelled",
  delivery_failed: "because the delivery could not be completed",
  unclaimed: "because it was not picked up in time",
  support: "by our support team",
  not_ready: "because the store could not get it ready in time",
} as const;

const cancelReasonFr = {
  customer: "à votre demande",
  vendor_declined: "parce que le commerce ne pouvait pas la prendre",
  not_accepted: "parce que le commerce ne l'a pas acceptée à temps",
  vendor_cancelled: "parce que le prestataire a annulé",
  delivery_failed: "parce que la livraison n'a pas pu être faite",
  unclaimed: "parce qu'elle n'a pas été récupérée à temps",
  support: "par notre équipe de soutien",
  not_ready: "parce que le commerce n'a pas pu la préparer à temps",
} as const;

/**
 * Why an order was cancelled, as the customer is told. `not_ready` (2026-12-08, D-165): the store
 * accepted it but never got it ready, so order-booking cancelled it at its hold deadline.
 */
const CancelReason = z.enum([
  "customer",
  "vendor_declined",
  "not_accepted",
  "vendor_cancelled",
  "delivery_failed",
  "unclaimed",
  "support",
  "not_ready",
]);

const NoCourierVars = z.strictObject({
  ref: OrderRef,
  vendorName: text(80),
  pickupRefundCents: Cents,
  cancelRefundCents: Cents,
  /**
   * Whole hours until the event's `replyBy` when the message is written, rounded down, so it never
   * promises more than there is; 0 is less than an hour. After `replyBy` it is not sent.
   */
  hoursLeft: z.int().min(0).max(24),
});
type NoCourierVars = z.output<typeof NoCourierVars>;

function noCourierEn(v: NoCourierVars): string {
  const pickup =
    v.pickupRefundCents === 0
      ? ""
      : ` and get ${money(v.pickupRefundCents, "en")} back for the delivery`;
  const full = v.cancelRefundCents === 0 ? "" : `, ${money(v.cancelRefundCents, "en")}`;
  const looking =
    v.hoursLeft === 0
      ? "a little longer"
      : v.hoursLeft === 1
        ? "for 1 more hour"
        : `for ${v.hoursLeft} more hours`;
  return `Order ${v.ref} from ${v.vendorName} is ready, but we can't find a driver. You can pick it up at the store${pickup}, or we can cancel it and refund you in full${full}. If I don't hear from you, we'll keep looking ${looking}, then cancel it with the full refund. Which would you like?`;
}

function noCourierFr(v: NoCourierVars): string {
  const pickup =
    v.pickupRefundCents === 0
      ? ""
      : ` et récupérer ${money(v.pickupRefundCents, "fr")} pour la livraison`;
  const full = v.cancelRefundCents === 0 ? "" : `, ${money(v.cancelRefundCents, "fr")}`;
  const looking =
    v.hoursLeft === 0
      ? "un peu"
      : v.hoursLeft === 1
        ? "pendant 1 heure"
        : `pendant ${v.hoursLeft} heures`;
  return `La commande ${v.ref} de ${v.vendorName} est prête, mais nous ne trouvons pas de livreur. Vous pouvez passer la chercher au commerce${pickup}, ou nous pouvons l'annuler et vous rembourser au complet${full}. Sans réponse de votre part, nous chercherons encore ${looking}, puis nous l'annulerons avec le remboursement complet. Que préférez-vous?`;
}

// --- Safety --------------------------------------------------------------------------------------

const hazardEn = {
  gas: "If you smell gas, leave now. Don't use light switches, phones or flames inside. Once outside, call 911 or your gas utility.",
  fire: "If there is a fire, get everyone out now and call 911.",
  electrical:
    "If there is sparking, or water near outlets or wiring, keep away and don't touch anything. If anyone is in danger or you see smoke, call 911.",
  carbon_monoxide:
    "If your carbon monoxide alarm is going off, get everyone outside into fresh air now and call 911.",
} as const;

const hazardFr = {
  gas: "Si vous sentez une odeur de gaz, sortez tout de suite. N'utilisez ni interrupteur, ni téléphone, ni flamme à l'intérieur. Une fois dehors, appelez le 911 ou votre fournisseur de gaz.",
  fire: "S'il y a un incendie, faites sortir tout le monde maintenant et appelez le 911.",
  electrical:
    "S'il y a des étincelles, ou de l'eau près des prises ou des fils, éloignez-vous et ne touchez à rien. Si quelqu'un est en danger ou si vous voyez de la fumée, appelez le 911.",
  carbon_monoxide:
    "Si votre détecteur de monoxyde de carbone sonne, faites sortir tout le monde à l'air frais maintenant et appelez le 911.",
} as const;

// --- Security alerts (docs/CONVERSATION.md §6) ---------------------------------------------------

/** What the alert is about. */
const AlertEvent = z.enum(["pin_reset", "new_device", "number_change", "unusual_payment"]);

const WasThisYouVars = z.strictObject({
  event: AlertEvent,
  /** When it happened, as a short phrase: "a minute ago", "at 3:42 pm". */
  at: When,
  notMeUrl: HttpsUrl,
});
type WasThisYouVars = z.output<typeof WasThisYouVars>;

function alertEventEn(v: WasThisYouVars): string {
  switch (v.event) {
    case "pin_reset":
      return `Your Hey Dovo PIN was reset ${v.at}.`;
    case "new_device":
      return `Your Hey Dovo account was used from a new device ${v.at}.`;
    case "number_change":
      return `The phone number on your Hey Dovo account changed ${v.at}.`;
    case "unusual_payment":
      return `Someone tried an unusual payment from your Hey Dovo wallet ${v.at}.`;
  }
}

function alertEventFr(v: WasThisYouVars): string {
  switch (v.event) {
    case "pin_reset":
      return `Votre NIP Hey Dovo a été réinitialisé ${v.at}.`;
    case "new_device":
      return `Votre compte Hey Dovo a été utilisé depuis un nouvel appareil ${v.at}.`;
    case "number_change":
      return `Le numéro de téléphone de votre compte Hey Dovo a changé ${v.at}.`;
    case "unusual_payment":
      return `Quelqu'un a tenté un paiement inhabituel depuis votre portefeuille Hey Dovo ${v.at}.`;
  }
}

/** What a freeze stops, and what still works (docs/CONVERSATION.md §6). */
const FROZEN_EN =
  "For your safety, I've frozen wallet spending on your Hey Dovo account and cancelled any open PIN or payment links, so nobody can use them. You can still order and pay by card link. If you have questions, just ask for a person.";
const FROZEN_FR =
  "Pour votre sécurité, j'ai gelé les paiements par portefeuille de votre compte Hey Dovo et annulé les liens de NIP ou de paiement en cours, pour que personne ne puisse s'en servir. Vous pouvez toujours commander et payer par carte avec un lien. Si vous avez des questions, demandez simplement à parler à une personne.";

const UNFROZEN_EN = "Your Hey Dovo account is unfrozen, and wallet payments work again.";
const UNFROZEN_FR =
  "Votre compte Hey Dovo n'est plus gelé, et les paiements par portefeuille fonctionnent de nouveau.";

// --- Marketing -----------------------------------------------------------------------------------

/**
 * The opt-out line at the end of every marketing message (CASL, carriers; docs/CONVERSATION.md §7
 * rule 9). The only keyword any template may show.
 */
const STOP_LINE_EN = "Reply STOP to unsubscribe";
const STOP_LINE_FR = "Répondez ARRÊT pour vous désabonner";

// --- Meta Muse -----------------------------------------------------------------------------------

const MuseLinkedVars = z.strictObject({
  clientName: text(60),
  capCents: PositiveCents,
  /** "3:42 pm tomorrow". */
  until: When,
  notMeUrl: HttpsUrl,
});
type MuseLinkedVars = z.output<typeof MuseLinkedVars>;

const MuseUnlinkedVars = z.strictObject({ clientName: ClientName });

const museLinkedEn = (v: MuseLinkedVars) =>
  `${v.clientName} is now linked to your Hey Dovo account. Until ${v.until}, wallet payments it starts are limited to ${money(v.capCents, "en")} in total.`;
const museLinkedFr = (v: MuseLinkedVars) =>
  `${v.clientName} est maintenant lié à votre compte Hey Dovo. Jusqu'à ${v.until}, les paiements par portefeuille qu'il lance sont limités à ${money(v.capCents, "fr")} au total.`;

const MuseLinkSentVars = z.strictObject({
  clientName: text(60),
  /** What the client asked for; the link is texted to the owner's own phone (docs/ALGORITHMS.md §24). */
  purpose: z.enum(["link", "order", "booking", "topup", "cancel"]),
  ref: OrderRef.optional(),
  url: HttpsUrl,
  expiresMinutes: Minutes,
});
type MuseLinkSentVars = z.output<typeof MuseLinkSentVars>;

const MUSE_NOT_ASKED_EN =
  "If you didn't ask for this, don't open it. Just tell me and I'll bring in a person.";
const MUSE_NOT_ASKED_FR =
  "Si vous n'avez rien demandé, ne l'ouvrez pas. Dites-le-moi et je ferai appel à une personne.";

function museAskEn(v: MuseLinkSentVars): string {
  const order = v.ref === undefined ? "an order" : `order ${v.ref}`;
  switch (v.purpose) {
    case "link":
      return `Here is your secure link to connect ${v.clientName} to Hey Dovo. You'll confirm with a code and your PIN on that page:`;
    case "order":
      return `${v.clientName} asked to place ${order}. Check the summary and approve it on this secure page:`;
    case "booking":
      return `${v.clientName} asked to make booking${v.ref === undefined ? "" : ` ${v.ref}`}. Check the summary and approve it on this secure page:`;
    case "topup":
      return `${v.clientName} asked for a wallet top-up. You can top up on this secure page:`;
    case "cancel":
      return `${v.clientName} asked to cancel ${order}. Check the refund and confirm on this secure page:`;
  }
}

function museAskFr(v: MuseLinkSentVars): string {
  const order = v.ref === undefined ? "une commande" : `la commande ${v.ref}`;
  switch (v.purpose) {
    case "link":
      return `Voici votre lien sécurisé pour connecter ${v.clientName} à Hey Dovo. Vous confirmerez avec un code et votre NIP sur cette page :`;
    case "order":
      return `${v.clientName} a demandé de passer ${order}. Vérifiez le résumé et approuvez-la sur cette page sécurisée :`;
    case "booking":
      return `${v.clientName} a demandé de faire la réservation${v.ref === undefined ? "" : ` ${v.ref}`}. Vérifiez le résumé et approuvez-la sur cette page sécurisée :`;
    case "topup":
      return `${v.clientName} a demandé une recharge du portefeuille. Vous pouvez recharger sur cette page sécurisée :`;
    case "cancel":
      return `${v.clientName} a demandé d'annuler ${order}. Vérifiez le remboursement et confirmez sur cette page sécurisée :`;
  }
}

// --- Templates -----------------------------------------------------------------------------------

export const customerTemplates = defineTemplates({
  "summary.product": template({
    audience: "customer",
    vars: SummaryProductVars,
    text: {
      en: (v) => `${summaryProductEn(v)} ${productOptionsEn(v)} ${PLACE_ORDER_EN}`,
      fr: (v) => `${summaryProductFr(v)} ${productOptionsFr(v)} ${PLACE_ORDER_FR}`,
    },
    rich: {
      text: {
        en: (v) =>
          `${summaryProductEn(v)}${v.fulfilment.kind === "delivery" ? " You can also pick it up yourself instead." : ""} ${PLACE_ORDER_EN}`,
        fr: (v) =>
          `${summaryProductFr(v)}${v.fulfilment.kind === "delivery" ? " Vous pouvez aussi la récupérer vous-même." : ""} ${PLACE_ORDER_FR}`,
      },
      buttons: [
        { kind: "confirm", label: { en: "Place order", fr: "Passer la commande" } },
        { kind: "change", label: { en: "Change", fr: "Modifier" } },
        { kind: "cancel", label: { en: "Cancel", fr: "Annuler" } },
      ],
    },
  }),

  "summary.booking": template({
    audience: "customer",
    vars: SummaryBookingVars,
    text: {
      en: (v) => `${summaryBookingEn(v)} ${BOOKING_OPTIONS_EN} ${BOOK_IT_EN}`,
      fr: (v) => `${summaryBookingFr(v)} ${BOOKING_OPTIONS_FR} ${BOOK_IT_FR}`,
    },
    rich: {
      text: {
        en: (v) => `${summaryBookingEn(v)} ${BOOK_IT_EN}`,
        fr: (v) => `${summaryBookingFr(v)} ${BOOK_IT_FR}`,
      },
      buttons: [
        { kind: "confirm", label: { en: "Yes, book", fr: "Oui, réserver" } },
        { kind: "change", label: { en: "Change", fr: "Modifier" } },
        { kind: "cancel", label: { en: "Cancel", fr: "Annuler" } },
      ],
    },
  }),

  "confirm.pin_link": template({
    audience: "customer",
    vars: z.strictObject({ url: HttpsUrl, amountCents: PositiveCents, expiresMinutes: Minutes }),
    text: {
      en: (v) =>
        `Tap to approve ${money(v.amountCents, "en")} with your PIN: ${v.url} (expires in ${v.expiresMinutes} min). Enter your PIN only on that page, never in chat.`,
      fr: (v) =>
        `Touchez pour approuver ${money(v.amountCents, "fr")} avec votre NIP : ${v.url} (expire dans ${v.expiresMinutes} min). Entrez votre NIP seulement sur cette page, jamais dans la conversation.`,
    },
    rich: {
      text: {
        en: (v) =>
          `Approve ${money(v.amountCents, "en")} with your PIN on our secure page. The link expires in ${v.expiresMinutes} min.`,
        fr: (v) =>
          `Approuvez ${money(v.amountCents, "fr")} avec votre NIP sur notre page sécurisée. Le lien expire dans ${v.expiresMinutes} min.`,
      },
      buttons: [{ kind: "open_link", label: { en: "Approve with PIN", fr: "Approuver avec NIP" } }],
    },
  }),

  "confirm.pay_link": template({
    audience: "customer",
    vars: z.strictObject({ url: HttpsUrl, amountCents: PositiveCents, expiresMinutes: Minutes }),
    text: {
      en: (v) =>
        `Review your order and pay ${money(v.amountCents, "en")} here: ${v.url} (expires in ${v.expiresMinutes} min).`,
      fr: (v) =>
        `Vérifiez votre commande et payez ${money(v.amountCents, "fr")} ici : ${v.url} (expire dans ${v.expiresMinutes} min).`,
    },
    rich: {
      text: {
        en: (v) =>
          `Review your order and pay ${money(v.amountCents, "en")} on our secure page. The link expires in ${v.expiresMinutes} min.`,
        fr: (v) =>
          `Vérifiez votre commande et payez ${money(v.amountCents, "fr")} sur notre page sécurisée. Le lien expire dans ${v.expiresMinutes} min.`,
      },
      buttons: [{ kind: "open_link", label: { en: "Pay now", fr: "Payer" } }],
    },
  }),

  "order.confirmed": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      fulfilment: z.enum(["delivery", "pickup"]),
    }),
    text: {
      en: (v) =>
        `Done. Order ${v.ref} from ${v.vendorName} is confirmed. ${v.fulfilment === "delivery" ? "I'll text you when the driver picks it up." : "I'll text you when it is ready, with your pickup code."}`,
      fr: (v) =>
        `C'est fait. La commande ${v.ref} de ${v.vendorName} est confirmée. ${v.fulfilment === "delivery" ? "Je vous écrirai quand le livreur l'aura récupérée." : "Je vous écrirai quand elle sera prête, avec votre code de ramassage."}`,
    },
    whatsappUtility: true,
  }),

  "order.accepted": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      fulfilment: z.enum(["delivery", "pickup"]),
      /** "in about 20 min", "by 6:30 pm". */
      ready: When,
    }),
    text: {
      en: (v) =>
        `${v.vendorName} accepted order ${v.ref}. It should be ready ${v.ready}. ${v.fulfilment === "delivery" ? "A driver will bring it to you." : "I'll send your pickup code when it is ready."}`,
      fr: (v) =>
        `${v.vendorName} a accepté la commande ${v.ref}. Elle devrait être prête ${v.ready}. ${v.fulfilment === "delivery" ? "Un livreur vous l'apportera." : "Je vous enverrai votre code de ramassage quand elle sera prête."}`,
    },
    whatsappUtility: true,
  }),

  "order.ready_pickup": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      address: text(160),
      /** "9 pm". */
      openUntil: When.optional(),
      /** "8:30 pm": when the hold ends (config `pickupHoldMinutes`). */
      holdUntil: When,
      pickupCode: PickupCode,
      mapUrl: HttpsUrl.optional(),
    }),
    text: {
      en: (v) =>
        `Order ${v.ref} is ready at ${v.vendorName}, ${v.address}${v.openUntil === undefined ? "" : ` (open till ${v.openUntil})`}. Show this code at the counter: ${v.pickupCode}. Please pick it up by ${v.holdUntil}.${v.mapUrl === undefined ? "" : ` Map: ${v.mapUrl}`}`,
      fr: (v) =>
        `La commande ${v.ref} est prête chez ${v.vendorName}, ${v.address}${v.openUntil === undefined ? "" : ` (ouvert jusqu'à ${v.openUntil})`}. Montrez ce code au comptoir : ${v.pickupCode}. Merci de la récupérer avant ${v.holdUntil}.${v.mapUrl === undefined ? "" : ` Carte : ${v.mapUrl}`}`,
    },
    whatsappUtility: true,
    sensitiveVars: ["pickupCode"],
  }),

  "delivery.picked_up": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      /** "around 6:45 pm", "in about 25 min". */
      eta: When,
      trackUrl: HttpsUrl,
    }),
    text: {
      en: (v) =>
        `The driver picked up order ${v.ref}. It should arrive ${v.eta}. Track it here: ${v.trackUrl}`,
      fr: (v) =>
        `Le livreur a récupéré la commande ${v.ref}. Elle devrait arriver ${v.eta}. Suivez-la ici : ${v.trackUrl}`,
    },
    whatsappUtility: true,
  }),

  "delivery.arriving": template({
    audience: "customer",
    vars: z.strictObject({ ref: OrderRef, minutes: z.int().min(1).max(60) }),
    text: {
      en: (v) => `Your driver is almost there with order ${v.ref}, about ${v.minutes} min away.`,
      fr: (v) =>
        `Votre livreur arrive bientôt avec la commande ${v.ref}, dans environ ${v.minutes} min.`,
    },
    whatsappUtility: true,
  }),

  "order.delivered": template({
    audience: "customer",
    vars: z.strictObject({ ref: OrderRef }),
    text: {
      en: (v) =>
        `Order ${v.ref} was delivered. If anything is missing, wrong or damaged, tell me within 24 hours and send a photo.`,
      fr: (v) =>
        `La commande ${v.ref} a été livrée. S'il manque quelque chose, ou si un article est mauvais ou abîmé, dites-le-moi d'ici 24 heures avec une photo.`,
    },
    whatsappUtility: true,
  }),

  /** The booking's payment went through (order-booking's `booking.confirmed`); no amounts, as order.confirmed. */
  "booking.confirmed": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      service: text(120),
      /** "Sat, Dec 6, 2:00 p.m.–4:00 p.m.", in the customer's time zone. */
      slot: When,
    }),
    text: {
      en: (v) =>
        `Done. Booking ${v.ref} is confirmed: ${v.vendorName} will come to you on ${v.slot} for ${v.service}. I'll text you when they are on the way.`,
      fr: (v) =>
        `C'est fait. La réservation ${v.ref} est confirmée : ${v.vendorName} viendra chez vous le ${v.slot} pour ${v.service}. Je vous écrirai quand le professionnel sera en route.`,
    },
    whatsappUtility: true,
  }),

  "booking.on_the_way": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      /** "around 8:15 pm". */
      eta: When,
      /**
       * Added after v1 (D-188): our short `track` link for the booking (order-booking's
       * `getTrackLink`, D-187), never the pro's own. Absent: the text reads as before.
       */
      trackUrl: HttpsUrl.optional(),
    }),
    text: {
      en: (v) =>
        `${v.vendorName} is on the way for booking ${v.ref} and should arrive ${v.eta}.${v.trackUrl === undefined ? "" : ` Follow along here: ${v.trackUrl}`}`,
      fr: (v) =>
        `${v.vendorName} est en route pour la réservation ${v.ref} et devrait arriver ${v.eta}.${v.trackUrl === undefined ? "" : ` Suivez la visite ici : ${v.trackUrl}`}`,
    },
    whatsappUtility: true,
  }),

  /** The pro started the work (order-booking's `booking.started`). */
  "booking.started": template({
    audience: "customer",
    vars: z.strictObject({ ref: OrderRef, vendorName: text(80) }),
    text: {
      en: (v) =>
        `${v.vendorName} has started the work for booking ${v.ref}. I'll text you the final price when they send it.`,
      fr: (v) =>
        `${v.vendorName} a commencé les travaux pour la réservation ${v.ref}. Je vous enverrai le prix final dès qu'il sera envoyé.`,
    },
    whatsappUtility: true,
  }),

  /**
   * The final price (D-166 item 18): the chat points to the `final_price` page, which has Approve
   * and Decline; a reply in chat only gets the link again (nothing is approved in chat).
   */
  "booking.final_quote": template({
    audience: "customer",
    vars: FinalQuoteVars,
    text: {
      en: (v) =>
        `${finalQuoteEn(v)} You can also ask to talk to a person. Approve or decline it on our secure page: ${v.url}`,
      fr: (v) =>
        `${finalQuoteFr(v)} Vous pouvez aussi demander à parler à une personne. Acceptez-le ou refusez-le sur notre page sécurisée : ${v.url}`,
    },
    rich: {
      text: {
        en: (v) => `${finalQuoteEn(v)} Approve or decline it on our secure page.`,
        fr: (v) => `${finalQuoteFr(v)} Acceptez-le ou refusez-le sur notre page sécurisée.`,
      },
      buttons: [{ kind: "open_link", label: { en: "See the price", fr: "Voir le prix" } }],
    },
    whatsappUtility: true,
  }),

  /** The booking is done and charged (D-166), or closed on the call-out alone (items 5, 19, 21). */
  "booking.done": template({
    audience: "customer",
    vars: BookingDoneVars,
    text: { en: bookingDoneEn, fr: bookingDoneFr },
    whatsappUtility: true,
  }),

  "order.cancelled": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      reason: CancelReason,
      refundCents: Cents,
      refundTo: RefundTo,
    }),
    text: {
      en: (v) => {
        const refund =
          v.refundCents === 0
            ? "No refund is due."
            : v.refundTo === "wallet"
              ? `${money(v.refundCents, "en")} is back in your wallet now.`
              : `${money(v.refundCents, "en")} goes back to your card within 5 to 10 business days.`;
        const sorry = v.reason === "customer" ? "" : " Sorry about that.";
        return `Order ${v.ref} is cancelled ${cancelReasonEn[v.reason]}. ${refund}${sorry}`;
      },
      fr: (v) => {
        const refund =
          v.refundCents === 0
            ? "Aucun remboursement n'est dû."
            : v.refundTo === "wallet"
              ? `${money(v.refundCents, "fr")} est déjà de retour dans votre portefeuille.`
              : `${money(v.refundCents, "fr")} sera remboursé sur votre carte d'ici 5 à 10 jours ouvrables.`;
        const sorry = v.reason === "customer" ? "" : " Toutes nos excuses.";
        return `La commande ${v.ref} est annulée ${cancelReasonFr[v.reason]}. ${refund}${sorry}`;
      },
    },
    whatsappUtility: true,
  }),

  "refund.issued": template({
    audience: "customer",
    vars: z.strictObject({ ref: OrderRef, amountCents: PositiveCents, refundTo: RefundTo }),
    text: {
      en: (v) =>
        v.refundTo === "wallet"
          ? `I refunded ${money(v.amountCents, "en")} for order ${v.ref} to your wallet. It is there now.`
          : `I refunded ${money(v.amountCents, "en")} for order ${v.ref} to your card. It can take 5 to 10 business days to show.`,
      fr: (v) =>
        v.refundTo === "wallet"
          ? `J'ai remboursé ${money(v.amountCents, "fr")} pour la commande ${v.ref} dans votre portefeuille. Le montant y est déjà.`
          : `J'ai remboursé ${money(v.amountCents, "fr")} pour la commande ${v.ref} sur votre carte. Cela peut prendre 5 à 10 jours ouvrables.`,
    },
    whatsappUtility: true,
  }),

  "payment.failed": template({
    audience: "customer",
    /**
     * An order that order-booking failed because its own payment link failed for good
     * (`payment.failed`, `method: "link"`: a delayed payment that failed at the bank,
     * `async_payment_failed`, or too many declines, `too_many_declines`; D-158 item 3). Nothing
     * was charged. The sender texts it only once order-booking's `getStatus` answers FAILED for
     * that order: the wallet sends the same event for an over-cap extra's link (same `refType`, no
     * part named), which fails nothing, and for a booking's link, which order-booking does not act
     * on. It asks no yes-or-no question, and agent-orchestrator must never take a reply to it as
     * consent to any summary (to be built and tested in step 7b); asked to, Dovo makes a new
     * draft and a new summary (the old summary is never reused). `ref` is an order's only (D or
     * P): order-booking fails no booking on this event.
     */
    vars: z.strictObject({ ref: ProductOrderRef }),
    text: {
      en: (v) =>
        `The payment for order ${v.ref} didn't go through, so nothing was charged and the order won't go ahead. If you still want it, just tell me and I'll set it up again.`,
      fr: (v) =>
        `Le paiement de la commande ${v.ref} n'a pas abouti, donc rien n'a été débité et la commande ne sera pas traitée. Si vous la voulez toujours, dites-le-moi et je la préparerai de nouveau.`,
    },
    whatsappUtility: true,
  }),

  // Going with the balance (D-089, D-156): never sent; removed once no caller names it.
  "wallet.low_balance": template({
    audience: "customer",
    vars: z.strictObject({ balanceCents: Cents }),
    text: {
      en: (v) =>
        `Your Dovo wallet balance is ${money(v.balanceCents, "en")}. To top up, just ask me and I'll send a secure link.`,
      fr: (v) =>
        `Le solde de votre portefeuille Dovo est de ${money(v.balanceCents, "fr")}. Pour le recharger, demandez-le-moi et je vous enverrai un lien sécurisé.`,
    },
    whatsappUtility: true,
  }),

  "pin.locked": template({
    audience: "customer",
    vars: z.strictObject({ resetUrl: HttpsUrl, expiresMinutes: Minutes }),
    text: {
      en: (v) =>
        `Your PIN is locked after too many wrong tries, so card payments approved with your PIN are paused. One-time payment links still work. To unlock, set a new PIN on this secure page: ${v.resetUrl} (expires in ${v.expiresMinutes} min).`,
      fr: (v) =>
        `Votre NIP est bloqué après trop d'essais incorrects, donc les paiements par carte approuvés avec votre NIP sont suspendus. Les liens de paiement à usage unique fonctionnent toujours. Pour le débloquer, choisissez un nouveau NIP sur cette page sécurisée : ${v.resetUrl} (expire dans ${v.expiresMinutes} min).`,
    },
    rich: {
      text: {
        en: (v) =>
          `Your PIN is locked after too many wrong tries, so card payments approved with your PIN are paused. One-time payment links still work. Set a new PIN on our secure page. The link expires in ${v.expiresMinutes} min.`,
        fr: (v) =>
          `Votre NIP est bloqué après trop d'essais incorrects, donc les paiements par carte approuvés avec votre NIP sont suspendus. Les liens de paiement à usage unique fonctionnent toujours. Choisissez un nouveau NIP sur notre page sécurisée. Le lien expire dans ${v.expiresMinutes} min.`,
      },
      buttons: [{ kind: "open_link", label: { en: "Set a new PIN", fr: "Nouveau NIP" } }],
    },
    whatsappUtility: true,
  }),

  "pin.reset_hold": template({
    audience: "customer",
    vars: z.strictObject({
      capCents: PositiveCents,
      /** "3:42 pm tomorrow". */
      until: When,
    }),
    text: {
      en: (v) =>
        `Because your PIN was changed recently, card payments approved with your PIN are limited to ${money(v.capCents, "en")} in total until ${v.until}. An order that would go over that is paid in full with a secure payment link.`,
      fr: (v) =>
        `Comme votre NIP a été changé récemment, les paiements par carte approuvés avec votre NIP sont limités à ${money(v.capCents, "fr")} au total jusqu'à ${v.until}. Une commande qui ferait dépasser ce montant se paie au complet avec un lien de paiement sécurisé.`,
    },
  }),

  "cancel.confirm": template({
    audience: "customer",
    vars: CancelConfirmVars,
    text: {
      en: (v) => `${cancelOfferEn(v)}${cancelLinkEn(v)}`,
      fr: (v) => `${cancelOfferFr(v)}${cancelLinkFr(v)}`,
    },
    rich: {
      /** A paid cancellation keeps its link in the rich form too: it is confirmed only on the page. */
      text: {
        en: (v) => `${cancelOfferEn(v)}${cancelLinkEn(v)}`,
        fr: (v) => `${cancelOfferFr(v)}${cancelLinkFr(v)}`,
      },
      buttons: [
        { kind: "confirm", label: { en: "Cancel order", fr: "Annuler la commande" } },
        { kind: "keep", label: { en: "Keep order", fr: "Garder la commande" } },
      ],
    },
  }),

  "secret.exposed_warning": template({
    audience: "customer",
    vars: z.strictObject({
      kind: z.enum(["pin", "card"]),
      /** The `pin_reset` link, when the sender has one ready. */
      resetUrl: HttpsUrl.optional(),
      /**
       * A card heard on a call (D-050): a milder warning, since a number said on a call may not
       * have been a card. Never a PIN reset.
       */
      onCall: z.boolean().optional(),
    }),
    text: {
      en: (v) =>
        v.kind === "pin"
          ? `For your safety, I hid a number that matched your PIN. Wallet payments are paused until you set a new PIN. ${v.resetUrl === undefined ? "Ask me for a link to set a new one." : `Set one on this secure page: ${v.resetUrl}`} Your PIN only goes on our secure page, never in chat.`
          : v.onCall === true
            ? "If that was a card number, please don't share it on calls. I've hidden it."
            : "For your safety, I hid a card number from your message. Never share card details in chat: card payments only happen on the secure payment page. If you shared this card number anywhere else, call your bank.",
      fr: (v) =>
        v.kind === "pin"
          ? `Pour votre sécurité, j'ai masqué un nombre qui correspond à votre NIP. Les paiements par portefeuille sont suspendus jusqu'à ce que vous choisissiez un nouveau NIP. ${v.resetUrl === undefined ? "Demandez-moi un lien pour en choisir un nouveau." : `Choisissez-le sur cette page sécurisée : ${v.resetUrl}`} Votre NIP s'entre seulement sur notre page sécurisée, jamais dans la conversation.`
          : v.onCall === true
            ? "Si c'était un numéro de carte, ne le donnez pas pendant un appel, s'il vous plaît. Je l'ai masqué."
            : "Pour votre sécurité, j'ai masqué un numéro de carte dans votre message. Ne partagez jamais vos données de carte dans la conversation : les paiements par carte se font seulement sur la page de paiement sécurisée. Si vous avez donné ce numéro de carte ailleurs, appelez votre banque.",
    },
  }),

  "secret.otp_in_chat": template({
    audience: "customer",
    vars: z.strictObject({}),
    text: {
      en: () =>
        "I hid that code and cancelled it, so nobody can use it. One-time codes go only on the secure page, never in chat. If you still need one, ask me and I'll send a new code.",
      fr: () =>
        "J'ai masqué ce code et je l'ai annulé, donc personne ne peut l'utiliser. Les codes à usage unique s'entrent seulement sur la page sécurisée, jamais dans la conversation. Si vous en avez encore besoin, demandez-moi et je vous enverrai un nouveau code.",
    },
  }),

  "secret.reminder": template({
    audience: "customer",
    vars: z.strictObject({
      /**
       * The open `setup` or `pin_reset` link, while a PIN is being chosen (D-050): the digits were
       * hidden without any check, and the reply points back to the secure page.
       */
      setupUrl: HttpsUrl.optional(),
      /**
       * A `pin_reset` link offered right away when the exposure check could not run (D-051), so the
       * customer can change the PIN without waiting for the re-check. Not shown with `setupUrl`.
       */
      changePinUrl: HttpsUrl.optional(),
      /** The link could not be made (auth-security is down): offer to send one (D-051). */
      changePinLater: z.boolean().optional(),
    }),
    text: {
      en: (v) =>
        v.setupUrl === undefined
          ? `I hid part of your message to keep it safe. Please never share PINs, passwords or codes in chat. A PIN is only entered on our secure page.${changePinEn(v.changePinUrl, v.changePinLater)}`
          : `I've hidden that for your safety. PINs are only set on the secure page: ${v.setupUrl}`,
      fr: (v) =>
        v.setupUrl === undefined
          ? `J'ai masqué une partie de votre message par sécurité. Ne partagez jamais de NIP, de mot de passe ou de code dans la conversation. Un NIP s'entre seulement sur notre page sécurisée.${changePinFr(v.changePinUrl, v.changePinLater)}`
          : `Je l'ai masqué pour votre sécurité. Un NIP se choisit seulement sur la page sécurisée : ${v.setupUrl}`,
    },
  }),

  "secret.number_hidden": template({
    audience: "customer",
    vars: z.strictObject({
      /** A `pin_reset` link offered right away when the exposure check could not run (D-051). */
      changePinUrl: HttpsUrl.optional(),
      /** The link could not be made (auth-security is down): offer to send one (D-051). */
      changePinLater: z.boolean().optional(),
    }),
    text: {
      en: (v) =>
        `I hid a number in your message in case it was a PIN or a code. If it was something else, please send it again with a word, for example "unit 1250" or "buzzer 4821".${changePinEn(v.changePinUrl, v.changePinLater)}`,
      fr: (v) =>
        `J'ai masqué un nombre dans votre message au cas où ce serait un NIP ou un code. Si c'était autre chose, renvoyez-le avec un mot, par exemple « app. 1250 » ou « interphone 4821 ».${changePinFr(v.changePinUrl, v.changePinLater)}`,
    },
  }),

  "emergency.safety_first": template({
    audience: "customer",
    vars: z.strictObject({ hazard: z.enum(["gas", "fire", "electrical", "carbon_monoxide"]) }),
    text: {
      en: (v) => `${hazardEn[v.hazard]} When you are safe, tell me and I'll find help.`,
      fr: (v) =>
        `${hazardFr[v.hazard]} Quand vous serez en sécurité, écrivez-moi et je trouverai de l'aide.`,
    },
  }),

  "handoff.started": template({
    audience: "customer",
    vars: z.strictObject({
      /** "within 10 min". */
      wait: When.optional(),
    }),
    text: {
      en: (v) =>
        `I'm bringing in a person from the Hey Dovo team. They'll reply right here${v.wait === undefined ? "" : `, usually ${v.wait}`}. To talk to me again, just say "back to Dovo".`,
      fr: (v) =>
        `Je fais appel à une personne de l'équipe Hey Dovo. Elle vous répondra ici même${v.wait === undefined ? "" : `, en général ${v.wait}`}. Pour me reparler, dites simplement « retour à Dovo ».`,
    },
  }),

  "handoff.ended": template({
    audience: "customer",
    /**
     * The reply when the customer asks for Dovo back during a handoff (D-150): sent by
     * agent-orchestrator with no model call, with the handoff.ended event (reason user_ended).
     */
    vars: z.strictObject({}),
    text: {
      en: () => "Dovo here again. What can I do for you?",
      fr: () => "Dovo est de retour. Qu'est-ce que je peux faire pour vous ?",
    },
  }),

  "error.generic": template({
    audience: "customer",
    vars: z.strictObject({}),
    text: {
      en: () =>
        "Sorry, something went wrong on my side. Please try again in a moment. If it keeps happening, just ask for a person.",
      fr: () =>
        "Désolé, un problème est survenu de mon côté. Réessayez dans un instant. Si le problème continue, demandez simplement à parler à une personne.",
    },
  }),

  "security.was_this_you": template({
    audience: "customer",
    /** One alert for a PIN reset, a new device, a number change or an unusual payment attempt. */
    vars: WasThisYouVars,
    text: {
      en: (v) => `${alertEventEn(v)} ${WAS_THIS_YOU_EN} ${notMeReplyEn(v.notMeUrl)}`,
      fr: (v) => `${alertEventFr(v)} ${WAS_THIS_YOU_FR} ${notMeReplyFr(v.notMeUrl)}`,
    },
    rich: {
      text: {
        en: (v) => `${alertEventEn(v)} ${WAS_THIS_YOU_EN}`,
        fr: (v) => `${alertEventFr(v)} ${WAS_THIS_YOU_FR}`,
      },
      buttons: WAS_THIS_YOU_BUTTONS,
    },
    whatsappUtility: true,
  }),

  "security.frozen": template({
    audience: "customer",
    /**
     * The result of a freeze the owner set with "That wasn't me", so no "Was this you?".
     * `unfreezeUrl` is the secure page where the person secures and unfreezes the account
     * themselves: a code texted to them, then their PIN. Only for that kind of freeze: a freeze set
     * by staff or after a lost chargeback is explained by a person (handoff), and `unfreeze`
     * refuses it anyway (BLOCK_NOT_LIFTABLE).
     */
    vars: z.strictObject({ unfreezeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `${FROZEN_EN} When you're ready, secure your account and unfreeze it on this page (I'll text you a code, then you enter your PIN): ${v.unfreezeUrl}`,
      fr: (v) =>
        `${FROZEN_FR} Quand vous serez prêt, sécurisez votre compte et dégelez-le sur cette page (je vous enverrai un code par texto, puis vous entrerez votre NIP) : ${v.unfreezeUrl}`,
    },
    rich: {
      text: {
        en: () =>
          `${FROZEN_EN} When you're ready, tap the button to secure your account: I'll text you a code, then you enter your PIN on our secure page.`,
        fr: () =>
          `${FROZEN_FR} Quand vous serez prêt, touchez le bouton pour sécuriser votre compte : je vous enverrai un code par texto, puis vous entrerez votre NIP sur notre page sécurisée.`,
      },
      buttons: [
        { kind: "open_link", label: { en: "Secure my account", fr: "Sécuriser le compte" } },
      ],
    },
    whatsappUtility: true,
  }),

  "security.unfrozen": template({
    audience: "customer",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    text: {
      en: (v) => `${UNFROZEN_EN} ${WAS_THIS_YOU_EN} ${notMeReplyEn(v.notMeUrl)}`,
      fr: (v) => `${UNFROZEN_FR} ${WAS_THIS_YOU_FR} ${notMeReplyFr(v.notMeUrl)}`,
    },
    rich: {
      text: {
        en: () => `${UNFROZEN_EN} ${WAS_THIS_YOU_EN}`,
        fr: () => `${UNFROZEN_FR} ${WAS_THIS_YOU_FR}`,
      },
      buttons: WAS_THIS_YOU_BUTTONS,
    },
    whatsappUtility: true,
  }),

  "security.not_me_link": template({
    audience: "customer",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `To report something you didn't do, open this secure link and tap the button: ${v.notMeUrl} It works once.`,
      fr: (v) =>
        `Pour signaler quelque chose que vous n'avez pas fait, ouvrez ce lien sécurisé et touchez le bouton : ${v.notMeUrl} Il fonctionne une seule fois.`,
    },
    rich: {
      text: {
        en: () => "To report something you didn't do, tap the button. It works once.",
        fr: () =>
          "Pour signaler quelque chose que vous n'avez pas fait, touchez le bouton. Il fonctionne une seule fois.",
      },
      buttons: [NOT_ME_BUTTON],
    },
  }),

  "muse.linked": template({
    audience: "customer",
    vars: MuseLinkedVars,
    text: {
      en: (v) => `${museLinkedEn(v)} ${WAS_THIS_YOU_EN} ${notMeReplyEn(v.notMeUrl)}`,
      fr: (v) => `${museLinkedFr(v)} ${WAS_THIS_YOU_FR} ${notMeReplyFr(v.notMeUrl)}`,
    },
    rich: {
      text: {
        en: (v) => `${museLinkedEn(v)} ${WAS_THIS_YOU_EN}`,
        fr: (v) => `${museLinkedFr(v)} ${WAS_THIS_YOU_FR}`,
      },
      buttons: WAS_THIS_YOU_BUTTONS,
    },
    whatsappUtility: true,
  }),

  "muse.unlinked": template({
    audience: "customer",
    vars: MuseUnlinkedVars,
    text: {
      en: (v) =>
        `${v.clientName} is no longer linked to your Hey Dovo account. It can't see your orders or place new ones. Orders you already approved go ahead.`,
      fr: (v) =>
        `${v.clientName} n'est plus lié à votre compte Hey Dovo. Il ne peut plus voir vos commandes ni en passer de nouvelles. Les commandes déjà approuvées suivent leur cours.`,
    },
    whatsappUtility: true,
  }),

  "muse.link_sent": template({
    audience: "customer",
    vars: MuseLinkSentVars,
    text: {
      en: (v) =>
        `${museAskEn(v)} ${v.url} (expires in ${v.expiresMinutes} min). ${MUSE_NOT_ASKED_EN}`,
      fr: (v) =>
        `${museAskFr(v)} ${v.url} (expire dans ${v.expiresMinutes} min). ${MUSE_NOT_ASKED_FR}`,
    },
    rich: {
      text: {
        en: (v) =>
          `${museAskEn(v).replace(/:$/, ".")} The link expires in ${v.expiresMinutes} min. ${MUSE_NOT_ASKED_EN}`,
        fr: (v) =>
          `${museAskFr(v).replace(/ :$/, ".")} Le lien expire dans ${v.expiresMinutes} min. ${MUSE_NOT_ASKED_FR}`,
      },
      buttons: [{ kind: "open_link", label: { en: "Open secure page", fr: "Ouvrir la page" } }],
    },
    whatsappUtility: true,
  }),

  /**
   * No courier can be had for a ready order (order-booking's `delivery.no_courier`, D-241): pickup,
   * or cancel with everything back; with no answer we keep looking until the event's `replyBy`. The
   * reply is matched in code and goes to `chooseOverCapOption`. An amount of 0 is left out.
   */
  "delivery.no_courier": template({
    audience: "customer",
    vars: NoCourierVars,
    text: { en: noCourierEn, fr: noCourierFr },
    rich: {
      text: { en: noCourierEn, fr: noCourierFr },
      buttons: [
        { kind: "pickup", label: { en: "Pick it up", fr: "Passer la chercher" } },
        { kind: "cancel", label: { en: "Cancel order", fr: "Annuler la commande" } },
      ],
    },
    whatsappUtility: true,
  }),

  "delivery.short_delay": template({
    audience: "customer",
    vars: z.strictObject({ ref: OrderRef }),
    text: {
      en: (v) =>
        `There's a short delay booking a driver for order ${v.ref}. We're on it and I'll update you soon. You don't need to do anything.`,
      fr: (v) =>
        `Il y a un court délai pour trouver un livreur pour la commande ${v.ref}. Nous nous en occupons et je vous tiens au courant bientôt. Vous n'avez rien à faire.`,
    },
    whatsappUtility: true,
  }),

  "marketing.footer_stop": template({
    audience: "customer",
    /** Appended to every marketing message; never to order, safety or security updates. */
    vars: z.strictObject({}),
    text: { en: () => STOP_LINE_EN, fr: () => STOP_LINE_FR },
  }),
  "onboarding.welcome": template({
    audience: "customer",
    /**
     * The first reply to a new number (§10): who Dovo is (an AI assistant) and what it needs to set
     * the person up. Sent by agent-orchestrator's code when user-service creates the pending user.
     */
    vars: z.strictObject({}),
    text: {
      en: () =>
        "Hi, I'm Dovo, Hey Dovo's AI assistant. I can order from local stores and book tradespeople for you. To set you up, what's your first name? You can write in English or French.",
      fr: () =>
        "Bonjour, je suis Dovo, l'assistant IA de Hey Dovo. Je peux commander dans les commerces du quartier et réserver des gens de métier pour vous. Pour commencer, quel est votre prénom? Vous pouvez m'écrire en français ou en anglais.",
    },
  }),
  "onboarding.ask_name": template({
    audience: "customer",
    /**
     * The first name, asked by our code: at onboarding's NAME step, or at a delivery summary when
     * order-booking answers FIRST_NAME_REQUIRED (D-129: the courier needs it; never invented).
     */
    vars: z.strictObject({ forDelivery: z.boolean() }),
    text: {
      en: (v) =>
        v.forDelivery
          ? "Before I place it: what first name should the driver ask for?"
          : "What's your first name?",
      fr: (v) =>
        v.forDelivery
          ? "Avant de passer la commande : quel prénom le livreur doit-il demander?"
          : "Quel est votre prénom?",
    },
  }),
  "onboarding.vault_offer": template({
    audience: "customer",
    /**
     * VAULT_OFFERED (§10, D-091 item 3, D-156): the optional offer to save a card, which the person
     * can skip. A yes makes Dovo text the Vault link (`vault.link`); nothing to type.
     */
    vars: z.strictObject({}),
    text: {
      en: () =>
        "You're all set. Want to save a card in your Vault, so next time you just approve with your PIN? Say yes and I'll text you a secure link, or skip it: you can always pay by secure link.",
      fr: () =>
        "Tout est prêt. Voulez-vous enregistrer une carte dans votre coffre, pour simplement approuver avec votre NIP la prochaine fois? Dites oui et je vous texte un lien sécurisé, ou passez cette étape : vous pouvez toujours payer par lien sécurisé.",
    },
  }),
  "vault.link": template({
    audience: "customer",
    /**
     * The `vault` link (D-089 item 2, D-091 item 2, D-156), texted by our code when the person asks
     * to see their Vault or says yes to the offer. The PIN is asked on the page, never in chat.
     */
    vars: z.strictObject({ url: HttpsUrl, expiresMinutes: Minutes }),
    text: {
      en: (v) =>
        `Here's your Vault, with your saved cards and Dovo Points: ${v.url} (expires in ${v.expiresMinutes} min). You'll enter your PIN on that page, never in chat.`,
      fr: (v) =>
        `Voici votre coffre, avec vos cartes enregistrées et vos points Dovo : ${v.url} (expire dans ${v.expiresMinutes} min). Vous entrerez votre NIP sur cette page, jamais dans la conversation.`,
    },
    rich: {
      text: {
        en: (v) =>
          `Your Vault: your saved cards and Dovo Points, on our secure page. The link expires in ${v.expiresMinutes} min.`,
        fr: (v) =>
          `Votre coffre : vos cartes enregistrées et vos points Dovo, sur notre page sécurisée. Le lien expire dans ${v.expiresMinutes} min.`,
      },
      buttons: [{ kind: "open_link", label: { en: "Open my Vault", fr: "Ouvrir mon coffre" } }],
    },
  }),
  "onboarding.not_served": template({
    audience: "customer",
    /** The address is outside the served area (§10): no waitlist method exists yet, so no promise. */
    vars: z.strictObject({}),
    text: {
      en: () =>
        "Sorry, Hey Dovo doesn't serve that address yet. If you have another address in Canada, send it and I'll check it.",
      fr: () =>
        "Désolé, Hey Dovo ne dessert pas encore cette adresse. Si vous avez une autre adresse au Canada, envoyez-la-moi et je vérifierai.",
    },
  }),
  "onboarding.setup_link": template({
    audience: "customer",
    /**
     * SETUP_LINK_SENT (§10): the secure `setup` link, where the person confirms a code, accepts the
     * terms, sets a PIN and adds an email. Also sent in place of a PIN reset to someone who never
     * set a PIN (D-130 item 1).
     */
    vars: z.strictObject({ url: HttpsUrl }),
    text: {
      en: (v) =>
        `Almost done. Finish setting up your account on this secure page (it takes a minute): ${v.url} Your PIN is only ever entered there, never in chat.`,
      fr: (v) =>
        `C'est presque fini. Terminez la création de votre compte sur cette page sécurisée (une minute) : ${v.url} Votre NIP s'entre seulement là, jamais dans la conversation.`,
    },
  }),
  "messaging.help": template({
    audience: "customer",
    /**
     * The reply to a message that is only HELP or AIDE (D-048, carriers require one): who we are,
     * and how to reach a person. Sent by agent-orchestrator with no model call. No STOP line: only
     * marketing.footer_stop and messaging.start_confirmed show a keyword (D-039, D-113). Whether
     * carriers need the opt-out line in this reply too, and the wording, are [CONFIRM owner and lawyer].
     */
    vars: z.strictObject({}),
    text: {
      en: () =>
        `Dovo: Hey Dovo's AI assistant for groceries and home services. Just tell me what you need, or ask for a person. Email support@heydovo.com. Msg & data rates may apply.`,
      fr: () =>
        `Dovo : l'assistant IA de Hey Dovo pour l'épicerie et les services à domicile. Dites-moi simplement ce qu'il vous faut, ou demandez à parler à une personne. Courriel : support@heydovo.com. Des frais de messagerie peuvent s'appliquer.`,
    },
  }),
  "messaging.start_confirmed": template({
    audience: "customer",
    /** Telnyx's one reply to START / UNSTOP from an opted-out number; wording of record for its rule (D-113, D-114). */
    vars: z.strictObject({}),
    text: {
      en: () => `Dovo: You're back! Text us anytime. ${STOP_LINE_EN}.`,
      fr: () => `Dovo : Vous êtes de retour! Écrivez-nous en tout temps. ${STOP_LINE_FR}.`,
    },
  }),
});
