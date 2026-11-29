import { z } from "zod";

import {
  ActionCode,
  Cents,
  HttpsUrl,
  OrderRef,
  PickupCode,
  PositiveCents,
  text,
} from "../common/primitives";
import { defineTemplates, money, template } from "./define";

/**
 * Customer messages (docs/CONVERSATION.md). `text` is the complete SMS form; `rich` adds buttons
 * for WhatsApp and RCS. Times and dates arrive already formatted for the reader, as a short phrase
 * in the reader's language ("about 45 min", "by 6:30 pm", "environ 45 min").
 */

// --- Shared variable shapes ----------------------------------------------------------------------

/** A short phrase giving a time, already in the reader's language and time zone. */
const When = text(40);

/** Minutes a link stays valid; the sender passes the configured TTL. */
const Minutes = z.int().min(1).max(120);

const RefundTo = z.enum(["wallet", "card"]);

/** How the total is paid (docs/ALGORITHMS.md §7: a wallet cap can split it). */
const Payment = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("wallet"), balanceCents: Cents }),
  z.strictObject({ kind: z.literal("link") }),
  z.strictObject({
    kind: z.literal("split"),
    walletCents: PositiveCents,
    linkCents: PositiveCents,
  }),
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

function paymentEn(payment: Payment): string {
  switch (payment.kind) {
    case "wallet":
      return `Pay from wallet (balance ${money(payment.balanceCents, "en")}).`;
    case "link":
      return "Pay by card with a secure link.";
    case "split":
      return `Your wallet pays ${money(payment.walletCents, "en")} and you pay the remaining ${money(payment.linkCents, "en")} by secure link.`;
  }
}

function paymentFr(payment: Payment): string {
  switch (payment.kind) {
    case "wallet":
      return `Paiement par portefeuille (solde ${money(payment.balanceCents, "fr")}).`;
    case "link":
      return "Paiement par carte avec un lien sécurisé.";
    case "split":
      return `Votre portefeuille paie ${money(payment.walletCents, "fr")} et vous payez le reste, ${money(payment.linkCents, "fr")}, par lien sécurisé.`;
  }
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
  wallet: "to your wallet right away",
  card: "to your card within 5 to 10 business days",
};
const refundToFr = {
  wallet: "dans votre portefeuille tout de suite",
  card: "sur votre carte d'ici 5 à 10 jours ouvrables",
};

const NOT_ME_BUTTON = {
  kind: "not_me",
  label: { en: "This wasn't me", fr: "Ce n'était pas moi" },
} as const;

// --- Summaries -----------------------------------------------------------------------------------

const SummaryProductVars = z.strictObject({
  vendorName: text(80),
  items: z.array(LineItem).min(1).max(10),
  fulfilment: ProductFulfilment,
  serviceFeeCents: Cents,
  taxCents: Cents,
  totalCents: PositiveCents,
  payment: Payment,
});
type SummaryProductVars = z.output<typeof SummaryProductVars>;

function summaryProductEn(v: SummaryProductVars): string {
  const f = v.fulfilment;
  const how =
    f.kind === "delivery"
      ? `Delivery ${money(f.feeCents, "en")}, ${f.eta}.`
      : `Pickup at ${f.address}, ready ${f.ready}. No delivery fee.`;
  return `${v.vendorName}: ${itemsEn(v.items)}. ${how} Service fee ${money(v.serviceFeeCents, "en")}. Tax ${money(v.taxCents, "en")}. Total ${money(v.totalCents, "en")}. ${paymentEn(v.payment)}`;
}

function summaryProductFr(v: SummaryProductVars): string {
  const f = v.fulfilment;
  const how =
    f.kind === "delivery"
      ? `Livraison ${money(f.feeCents, "fr")}, ${f.eta}.`
      : `Ramassage au ${f.address}, prête ${f.ready}. Pas de frais de livraison.`;
  return `${v.vendorName} : ${itemsFr(v.items)}. ${how} Frais de service ${money(v.serviceFeeCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Total ${money(v.totalCents, "fr")}. ${paymentFr(v.payment)}`;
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
});
type SummaryBookingVars = z.output<typeof SummaryBookingVars>;

function summaryBookingEn(v: SummaryBookingVars): string {
  return `${v.vendorName} will come to you for: ${v.service}, ${v.slot}. Call-out fee ${money(v.calloutFeeCents, "en")}, held when you book. Any extra work is quoted on site and needs your YES. No delivery fee. Service fee ${money(v.serviceFeeCents, "en")}. Tax ${money(v.taxCents, "en")}. Total ${money(v.totalCents, "en")}. ${paymentEn(v.payment)}`;
}

function summaryBookingFr(v: SummaryBookingVars): string {
  return `${v.vendorName} viendra chez vous pour : ${v.service}, ${v.slot}. Frais de déplacement ${money(v.calloutFeeCents, "fr")}, retenus à la réservation. Tout travail en plus est estimé sur place et demande votre OUI. Pas de frais de livraison. Frais de service ${money(v.serviceFeeCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Total ${money(v.totalCents, "fr")}. ${paymentFr(v.payment)}`;
}

// --- Cancellation --------------------------------------------------------------------------------

const CancelConfirmVars = z
  .strictObject({
    ref: OrderRef,
    refundCents: Cents,
    paidCents: PositiveCents,
    refundTo: RefundTo,
    /** Only on SMS, and only when the refund is less than what was paid (docs/ALGORITHMS.md §14). */
    code: ActionCode.optional(),
  })
  .refine((v) => v.refundCents <= v.paidCents, {
    message: "The refund cannot be more than what was paid",
    path: ["refundCents"],
  });
type CancelConfirmVars = z.output<typeof CancelConfirmVars>;

function cancelOfferEn(v: CancelConfirmVars): string {
  const back =
    v.refundCents === v.paidCents
      ? `you get the full ${money(v.paidCents, "en")} back`
      : `you get ${money(v.refundCents, "en")} of the ${money(v.paidCents, "en")} you paid back`;
  return `If you cancel order ${v.ref}, ${back}, ${refundToEn[v.refundTo]}.`;
}

function cancelOfferFr(v: CancelConfirmVars): string {
  const back =
    v.refundCents === v.paidCents
      ? `vous récupérez la totalité des ${money(v.paidCents, "fr")} payés`
      : `vous récupérez ${money(v.refundCents, "fr")} sur les ${money(v.paidCents, "fr")} payés`;
  return `Si vous annulez la commande ${v.ref}, ${back}, ${refundToFr[v.refundTo]}.`;
}

const cancelReasonEn = {
  customer: "as you asked",
  vendor_declined: "because the store could not take it",
  not_accepted: "because the store did not accept it in time",
  vendor_cancelled: "because the vendor cancelled",
  delivery_failed: "because the delivery could not be completed",
  unclaimed: "because it was not picked up in time",
  support: "by our support team",
} as const;

const cancelReasonFr = {
  customer: "à votre demande",
  vendor_declined: "parce que le commerce ne pouvait pas la prendre",
  not_accepted: "parce que le commerce ne l'a pas acceptée à temps",
  vendor_cancelled: "parce que le prestataire a annulé",
  delivery_failed: "parce que la livraison n'a pas pu être faite",
  unclaimed: "parce qu'elle n'a pas été récupérée à temps",
  support: "par notre équipe de soutien",
} as const;

const CancelReason = z.enum([
  "customer",
  "vendor_declined",
  "not_accepted",
  "vendor_cancelled",
  "delivery_failed",
  "unclaimed",
  "support",
]);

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

// --- Meta Muse -----------------------------------------------------------------------------------

const MuseLinkSentVars = z.strictObject({
  clientName: text(60),
  /** What the client asked for; the link is texted to the owner's own phone (docs/ALGORITHMS.md §24). */
  purpose: z.enum(["link", "order", "booking", "topup", "cancel"]),
  ref: OrderRef.optional(),
  url: HttpsUrl,
  expiresMinutes: Minutes,
});
type MuseLinkSentVars = z.output<typeof MuseLinkSentVars>;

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
      en: (v) =>
        `${summaryProductEn(v)} Reply YES to order, CHANGE to edit, ${v.fulfilment.kind === "delivery" ? "PICKUP to collect it yourself, " : ""}or CANCEL.`,
      fr: (v) =>
        `${summaryProductFr(v)} Répondez OUI pour commander, MODIFIER pour changer, ${v.fulfilment.kind === "delivery" ? "RAMASSAGE pour la récupérer vous-même, " : ""}ou ANNULER.`,
    },
    rich: {
      text: {
        en: (v) =>
          `${summaryProductEn(v)}${v.fulfilment.kind === "delivery" ? " Or reply PICKUP to collect it yourself." : ""}`,
        fr: (v) =>
          `${summaryProductFr(v)}${v.fulfilment.kind === "delivery" ? " Ou répondez RAMASSAGE pour la récupérer vous-même." : ""}`,
      },
      buttons: [
        { kind: "confirm", label: { en: "Yes, order", fr: "Oui, commander" } },
        { kind: "change", label: { en: "Change", fr: "Modifier" } },
        { kind: "cancel", label: { en: "Cancel", fr: "Annuler" } },
      ],
    },
  }),

  "summary.booking": template({
    audience: "customer",
    vars: SummaryBookingVars,
    text: {
      en: (v) => `${summaryBookingEn(v)} Reply YES to book, CHANGE to edit, or CANCEL.`,
      fr: (v) =>
        `${summaryBookingFr(v)} Répondez OUI pour réserver, MODIFIER pour changer, ou ANNULER.`,
    },
    rich: {
      text: { en: summaryBookingEn, fr: summaryBookingFr },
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
        `Pay ${money(v.amountCents, "en")} by card on this secure page: ${v.url} (expires in ${v.expiresMinutes} min).`,
      fr: (v) =>
        `Payez ${money(v.amountCents, "fr")} par carte sur cette page sécurisée : ${v.url} (expire dans ${v.expiresMinutes} min).`,
    },
    rich: {
      text: {
        en: (v) =>
          `Pay ${money(v.amountCents, "en")} by card on our secure page. The link expires in ${v.expiresMinutes} min.`,
        fr: (v) =>
          `Payez ${money(v.amountCents, "fr")} par carte sur notre page sécurisée. Le lien expire dans ${v.expiresMinutes} min.`,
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

  "booking.on_the_way": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      /** "around 8:15 pm". */
      eta: When,
    }),
    text: {
      en: (v) => `${v.vendorName} is on the way for booking ${v.ref} and should arrive ${v.eta}.`,
      fr: (v) =>
        `${v.vendorName} est en route pour la réservation ${v.ref} et devrait arriver ${v.eta}.`,
    },
    whatsappUtility: true,
  }),

  "booking.final_quote": template({
    audience: "customer",
    vars: z.strictObject({
      ref: OrderRef,
      vendorName: text(80),
      work: text(300),
      priceCents: PositiveCents,
      taxCents: Cents,
      totalCents: PositiveCents,
      payment: Payment,
    }),
    text: {
      en: (v) =>
        `${v.vendorName} sent the final quote for booking ${v.ref}: ${v.work}. Price ${money(v.priceCents, "en")}. Tax ${money(v.taxCents, "en")}. Total ${money(v.totalCents, "en")}. ${paymentEn(v.payment)} Nothing more is charged without your YES. Reply YES to approve, NO to decline, or AGENT to talk to a person.`,
      fr: (v) =>
        `${v.vendorName} a envoyé le prix final pour la réservation ${v.ref} : ${v.work}. Prix ${money(v.priceCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Total ${money(v.totalCents, "fr")}. ${paymentFr(v.payment)} Rien de plus n'est facturé sans votre OUI. Répondez OUI pour accepter, NON pour refuser, ou AGENT pour parler à une personne.`,
    },
    rich: {
      text: {
        en: (v) =>
          `${v.vendorName} sent the final quote for booking ${v.ref}: ${v.work}. Price ${money(v.priceCents, "en")}. Tax ${money(v.taxCents, "en")}. Total ${money(v.totalCents, "en")}. ${paymentEn(v.payment)} Nothing more is charged without your YES.`,
        fr: (v) =>
          `${v.vendorName} a envoyé le prix final pour la réservation ${v.ref} : ${v.work}. Prix ${money(v.priceCents, "fr")}. Taxes ${money(v.taxCents, "fr")}. Total ${money(v.totalCents, "fr")}. ${paymentFr(v.payment)} Rien de plus n'est facturé sans votre OUI.`,
      },
      buttons: [
        { kind: "confirm", label: { en: "Approve", fr: "Accepter" } },
        { kind: "decline", label: { en: "Decline", fr: "Refuser" } },
      ],
    },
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
        `Your PIN is locked after too many wrong tries, so wallet payments are paused. Card payment links still work. To unlock, set a new PIN on this secure page: ${v.resetUrl} (expires in ${v.expiresMinutes} min).`,
      fr: (v) =>
        `Votre NIP est bloqué après trop d'essais incorrects, donc les paiements par portefeuille sont suspendus. Les liens de paiement par carte fonctionnent toujours. Pour le débloquer, choisissez un nouveau NIP sur cette page sécurisée : ${v.resetUrl} (expire dans ${v.expiresMinutes} min).`,
    },
    rich: {
      text: {
        en: (v) =>
          `Your PIN is locked after too many wrong tries, so wallet payments are paused. Card payment links still work. Set a new PIN on our secure page. The link expires in ${v.expiresMinutes} min.`,
        fr: (v) =>
          `Votre NIP est bloqué après trop d'essais incorrects, donc les paiements par portefeuille sont suspendus. Les liens de paiement par carte fonctionnent toujours. Choisissez un nouveau NIP sur notre page sécurisée. Le lien expire dans ${v.expiresMinutes} min.`,
      },
      buttons: [{ kind: "open_link", label: { en: "Set a new PIN", fr: "Nouveau NIP" } }],
    },
    whatsappUtility: true,
  }),

  "pin.reset_alert": template({
    audience: "customer",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `Your Dovo PIN was just changed. If this was you, there is nothing to do. If it wasn't you, tap this secure link right away: ${v.notMeUrl}`,
      fr: (v) =>
        `Votre NIP Dovo vient d'être changé. Si c'était vous, vous n'avez rien à faire. Si ce n'était pas vous, touchez ce lien sécurisé tout de suite : ${v.notMeUrl}`,
    },
    rich: {
      text: {
        en: () =>
          "Your Dovo PIN was just changed. If this was you, there is nothing to do. If it wasn't you, tap the button right away.",
        fr: () =>
          "Votre NIP Dovo vient d'être changé. Si c'était vous, vous n'avez rien à faire. Si ce n'était pas vous, touchez le bouton tout de suite.",
      },
      buttons: [NOT_ME_BUTTON],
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
        `Because your PIN was changed recently, wallet payments are limited to ${money(v.capCents, "en")} in total until ${v.until}. Anything above that is paid by card with a secure link.`,
      fr: (v) =>
        `Comme votre NIP a été changé récemment, les paiements par portefeuille sont limités à ${money(v.capCents, "fr")} au total jusqu'à ${v.until}. Le reste se paie par carte avec un lien sécurisé.`,
    },
  }),

  "cancel.confirm": template({
    audience: "customer",
    vars: CancelConfirmVars,
    text: {
      en: (v) =>
        `${cancelOfferEn(v)} Reply ${v.code === undefined ? "YES" : `YES ${v.code}`} to cancel, or NO to keep it.`,
      fr: (v) =>
        `${cancelOfferFr(v)} Répondez ${v.code === undefined ? "OUI" : `OUI ${v.code}`} pour annuler, ou NON pour la garder.`,
    },
    rich: {
      text: { en: cancelOfferEn, fr: cancelOfferFr },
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
    }),
    text: {
      en: (v) =>
        v.kind === "pin"
          ? `For your safety, I hid a number that matched your PIN. Wallet payments are paused until you set a new PIN. ${v.resetUrl === undefined ? "Ask me for a link to set a new one." : `Set one on this secure page: ${v.resetUrl}`} Your PIN only goes on our secure page, never in chat.`
          : "For your safety, I hid a card number from your message. Never share card details in chat: card payments only happen on the secure payment page. If you think your card is at risk, call your bank.",
      fr: (v) =>
        v.kind === "pin"
          ? `Pour votre sécurité, j'ai masqué un nombre qui correspond à votre NIP. Les paiements par portefeuille sont suspendus jusqu'à ce que vous choisissiez un nouveau NIP. ${v.resetUrl === undefined ? "Demandez-moi un lien pour en choisir un nouveau." : `Choisissez-le sur cette page sécurisée : ${v.resetUrl}`} Votre NIP s'entre seulement sur notre page sécurisée, jamais dans la conversation.`
          : "Pour votre sécurité, j'ai masqué un numéro de carte dans votre message. Ne partagez jamais vos données de carte dans la conversation : les paiements par carte se font seulement sur la page de paiement sécurisée. Si vous pensez que votre carte est à risque, appelez votre banque.",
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
    vars: z.strictObject({}),
    text: {
      en: () =>
        "I hid part of your message to keep it safe. Please never share PINs, passwords or codes in chat. A PIN is only entered on our secure page.",
      fr: () =>
        "J'ai masqué une partie de votre message par sécurité. Ne partagez jamais de NIP, de mot de passe ou de code dans la conversation. Un NIP s'entre seulement sur notre page sécurisée.",
    },
  }),

  "secret.number_hidden": template({
    audience: "customer",
    vars: z.strictObject({}),
    text: {
      en: () =>
        `I hid a number in your message in case it was a PIN or a code. If it was something else, please send it again with a word, for example "unit 1250" or "buzzer 4821".`,
      fr: () =>
        "J'ai masqué un nombre dans votre message au cas où ce serait un NIP ou un code. Si c'était autre chose, renvoyez-le avec un mot, par exemple « app. 1250 » ou « interphone 4821 ».",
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
        `I'm bringing in a person from the Hey Dovo team. They'll reply right here${v.wait === undefined ? "" : `, usually ${v.wait}`}.`,
      fr: (v) =>
        `Je fais appel à une personne de l'équipe Hey Dovo. Elle vous répondra ici même${v.wait === undefined ? "" : `, en général ${v.wait}`}.`,
    },
  }),

  "error.generic": template({
    audience: "customer",
    vars: z.strictObject({}),
    text: {
      en: () =>
        "Sorry, something went wrong on my side. Please try again in a moment, or reply AGENT to talk to a person.",
      fr: () =>
        "Désolé, un problème est survenu de mon côté. Réessayez dans un instant, ou répondez AGENT pour parler à une personne.",
    },
  }),

  "account.frozen": template({
    audience: "customer",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `For your safety, your Hey Dovo account is frozen. Wallet payments, PIN changes and address changes are paused. You can still pay for orders by card link. Our team will check that it's really you. Reply AGENT if you have questions. If you didn't expect this, tell us on this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `Pour votre sécurité, votre compte Hey Dovo est gelé. Les paiements par portefeuille et les changements de NIP et d'adresse sont suspendus. Vous pouvez toujours payer vos commandes par lien de paiement. Notre équipe vérifiera que c'est bien vous. Répondez AGENT si vous avez des questions. Si vous ne vous y attendiez pas, dites-le-nous sur ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: {
        en: () =>
          "For your safety, your Hey Dovo account is frozen. Wallet payments, PIN changes and address changes are paused. You can still pay for orders by card link. Our team will check that it's really you. Reply AGENT if you have questions.",
        fr: () =>
          "Pour votre sécurité, votre compte Hey Dovo est gelé. Les paiements par portefeuille et les changements de NIP et d'adresse sont suspendus. Vous pouvez toujours payer vos commandes par lien de paiement. Notre équipe vérifiera que c'est bien vous. Répondez AGENT si vous avez des questions.",
      },
      buttons: [NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "account.unfrozen": template({
    audience: "customer",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `Your Hey Dovo account is unfrozen. Wallet payments and changes work again. If you didn't ask for this, tap this secure link right away: ${v.notMeUrl}`,
      fr: (v) =>
        `Votre compte Hey Dovo n'est plus gelé. Les paiements par portefeuille et les changements fonctionnent de nouveau. Si vous n'avez pas demandé cela, touchez ce lien sécurisé tout de suite : ${v.notMeUrl}`,
    },
    rich: {
      text: {
        en: () =>
          "Your Hey Dovo account is unfrozen. Wallet payments and changes work again. If you didn't ask for this, tap the button right away.",
        fr: () =>
          "Votre compte Hey Dovo n'est plus gelé. Les paiements par portefeuille et les changements fonctionnent de nouveau. Si vous n'avez pas demandé cela, touchez le bouton tout de suite.",
      },
      buttons: [NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "security.not_me_link": template({
    audience: "customer",
    vars: z.strictObject({ notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `To report something you didn't do, open this secure link and tap the button: ${v.notMeUrl} It works once. A typed message can't do this, to keep your account safe.`,
      fr: (v) =>
        `Pour signaler quelque chose que vous n'avez pas fait, ouvrez ce lien sécurisé et touchez le bouton : ${v.notMeUrl} Il fonctionne une seule fois. Un message écrit ne peut pas le faire, pour protéger votre compte.`,
    },
    rich: {
      text: {
        en: () =>
          "To report something you didn't do, tap the button. A typed message can't do this, to keep your account safe.",
        fr: () =>
          "Pour signaler quelque chose que vous n'avez pas fait, touchez le bouton. Un message écrit ne peut pas le faire, pour protéger votre compte.",
      },
      buttons: [NOT_ME_BUTTON],
    },
  }),

  "muse.linked": template({
    audience: "customer",
    vars: z.strictObject({
      clientName: text(60),
      capCents: PositiveCents,
      /** "3:42 pm tomorrow". */
      until: When,
      notMeUrl: HttpsUrl,
    }),
    text: {
      en: (v) =>
        `${v.clientName} is now linked to your Hey Dovo account. Until ${v.until}, wallet payments it starts are limited to ${money(v.capCents, "en")} in total. If this wasn't you, tap this secure link right away: ${v.notMeUrl}`,
      fr: (v) =>
        `${v.clientName} est maintenant lié à votre compte Hey Dovo. Jusqu'à ${v.until}, les paiements par portefeuille qu'il lance sont limités à ${money(v.capCents, "fr")} au total. Si ce n'était pas vous, touchez ce lien sécurisé tout de suite : ${v.notMeUrl}`,
    },
    rich: {
      text: {
        en: (v) =>
          `${v.clientName} is now linked to your Hey Dovo account. Until ${v.until}, wallet payments it starts are limited to ${money(v.capCents, "en")} in total. If this wasn't you, tap the button right away.`,
        fr: (v) =>
          `${v.clientName} est maintenant lié à votre compte Hey Dovo. Jusqu'à ${v.until}, les paiements par portefeuille qu'il lance sont limités à ${money(v.capCents, "fr")} au total. Si ce n'était pas vous, touchez le bouton tout de suite.`,
      },
      buttons: [NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "muse.link_sent": template({
    audience: "customer",
    vars: MuseLinkSentVars,
    text: {
      en: (v) =>
        `${museAskEn(v)} ${v.url} (expires in ${v.expiresMinutes} min). If you didn't ask for this, don't open it and reply AGENT.`,
      fr: (v) =>
        `${museAskFr(v)} ${v.url} (expire dans ${v.expiresMinutes} min). Si vous n'avez rien demandé, ne l'ouvrez pas et répondez AGENT.`,
    },
    rich: {
      text: {
        en: (v) =>
          `${museAskEn(v).replace(/:$/, ".")} The link expires in ${v.expiresMinutes} min. If you didn't ask for this, don't open it and reply AGENT.`,
        fr: (v) =>
          `${museAskFr(v).replace(/ :$/, ".")} Le lien expire dans ${v.expiresMinutes} min. Si vous n'avez rien demandé, ne l'ouvrez pas et répondez AGENT.`,
      },
      buttons: [{ kind: "open_link", label: { en: "Open secure page", fr: "Ouvrir la page" } }],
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
});
