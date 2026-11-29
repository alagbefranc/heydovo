import { z } from "zod";

import { ActionCode, Cents, HttpsUrl, OrderRef, PositiveCents, text } from "../common/primitives";
import { defineTemplates, money, template } from "./define";

/**
 * Vendor messages (docs/CONVERSATION.md, "Vendor conversation"; docs/ALGORITHMS.md §14, §17).
 * Every template has both forms: `text`, the complete SMS form that states the exact reply to type,
 * and `rich`, shorter text with buttons for WhatsApp and RCS.
 *
 * `code` is the one-time reply code from `auth.issueActionCode`. The sender passes it only when the
 * step needs one by SMS (a delivery order's READY, PAUSE, or any command during a step-up hour).
 * With a code the plain form says "reply READY 4F9"; without, the plain word ("reply READY").
 * The rich form never shows the code: its buttons carry the button token.
 */

/** A short phrase giving a time or date, already in the reader's language and time zone. */
const When = text(40);

/** A staff member's first name, as shown in the dashboard. */
const StaffName = text(60);

const Fulfilment = z.enum(["delivery", "pickup"]);
const fulfilmentEn = { delivery: "delivery", pickup: "pickup" } as const;
const fulfilmentFr = { delivery: "livraison", pickup: "ramassage" } as const;

/** "Reply YES or NO." or, during a step-up hour, "Reply YES 4F9 or NO 4F9." */
function yesNoEn(code: string | undefined): string {
  return code === undefined ? "Reply YES or NO." : `Reply YES ${code} or NO ${code}.`;
}
function yesNoFr(code: string | undefined): string {
  return code === undefined ? "Répondez OUI ou NON." : `Répondez OUI ${code} ou NON ${code}.`;
}

/** " 4F9" or "". */
function withCode(code: string | undefined): string {
  return code === undefined ? "" : ` ${code}`;
}

const ACCEPT_DECLINE = [
  { kind: "accept", label: { en: "Accept", fr: "Accepter" } },
  { kind: "decline", label: { en: "Decline", fr: "Refuser" } },
] as const;

const DASHBOARD_BUTTON = {
  kind: "open_dashboard",
  label: { en: "Open dashboard", fr: "Tableau de bord" },
} as const;

const NOT_ME_BUTTON = {
  kind: "not_me",
  label: { en: "This wasn't me", fr: "Ce n'était pas moi" },
} as const;

const NO_REPLY_EN = "No reply needed.";
const NO_REPLY_FR = "Aucune réponse n'est nécessaire.";

// --- Actions that can need a code -----------------------------------------------------------------

const CodedAction = z.enum(["accept", "decline", "ready", "pause", "resume"]);
type CodedAction = z.output<typeof CodedAction>;

const ORDER_ACTIONS: readonly CodedAction[] = ["accept", "decline", "ready"];

/** "To mark D4821 ready, reply READY 7KQ." */
function promptEn(action: CodedAction, ref: string | undefined, reply: string): string {
  const order = ref ?? "the order";
  switch (action) {
    case "accept":
      return `To accept ${order}, ${reply ? `reply YES${reply}` : "tap Confirm"}.`;
    case "decline":
      return `To decline ${order}, ${reply ? `reply NO${reply} and a reason` : "tap Confirm"}.`;
    case "ready":
      return `To mark ${order} ready, ${reply ? `reply READY${reply}` : "tap Confirm"}.`;
    case "pause":
      return `To pause your store, ${reply ? `reply PAUSE${reply}` : "tap Confirm"}.`;
    case "resume":
      return `To reopen your store, ${reply ? `reply RESUME${reply}` : "tap Confirm"}.`;
  }
}

function promptFr(action: CodedAction, ref: string | undefined, reply: string): string {
  const order = ref ?? "la commande";
  switch (action) {
    case "accept":
      return `Pour accepter ${order}, ${reply ? `répondez OUI${reply}` : "touchez Confirmer"}.`;
    case "decline":
      return `Pour refuser ${order}, ${reply ? `répondez NON${reply} suivi d'une raison` : "touchez Confirmer"}.`;
    case "ready":
      return `Pour marquer ${order} comme prête, ${reply ? `répondez PRÊT${reply}` : "touchez Confirmer"}.`;
    case "pause":
      return `Pour mettre votre commerce en pause, ${reply ? `répondez PAUSE${reply}` : "touchez Confirmer"}.`;
    case "resume":
      return `Pour rouvrir votre commerce, ${reply ? `répondez REPRENDRE${reply}` : "touchez Confirmer"}.`;
  }
}

const orderActionNeedsRef = {
  message: "An order action needs the order ref",
  path: ["ref"],
};

// --- Variables used by more than one form -------------------------------------------------------

const NewOrderVars = z.strictObject({
  ref: OrderRef,
  /** "Garri 2 kg x2, Palm Oil 1 L". */
  items: text(300),
  subtotalCents: PositiveCents,
  fulfilment: Fulfilment,
  acceptMinutes: z.int().min(1).max(60),
  /** Only during a step-up hour (docs/ALGORITHMS.md §17, "What each command needs"). */
  code: ActionCode.optional(),
});
type NewOrderVars = z.output<typeof NewOrderVars>;

const newOrderEn = (v: NewOrderVars) =>
  `New order ${v.ref}: ${v.items}. ${money(v.subtotalCents, "en")}, ${fulfilmentEn[v.fulfilment]}. Accept within ${v.acceptMinutes} min.`;
const newOrderFr = (v: NewOrderVars) =>
  `Nouvelle commande ${v.ref} : ${v.items}. ${money(v.subtotalCents, "fr")}, ${fulfilmentFr[v.fulfilment]}. Acceptez d'ici ${v.acceptMinutes} min.`;

const NewBookingVars = z.strictObject({
  ref: OrderRef,
  service: text(120),
  /** "tonight 8:15 pm". */
  slot: When,
  /** Neighbourhood only, never the street address before acceptance. */
  area: text(80),
  calloutCents: Cents,
  acceptMinutes: z.int().min(1).max(60),
  code: ActionCode.optional(),
});
type NewBookingVars = z.output<typeof NewBookingVars>;

const newBookingEn = (v: NewBookingVars) =>
  `New booking ${v.ref}: ${v.service}, ${v.slot}, ${v.area}. Call-out ${money(v.calloutCents, "en")}. Accept within ${v.acceptMinutes} min.`;
const newBookingFr = (v: NewBookingVars) =>
  `Nouvelle réservation ${v.ref} : ${v.service}, ${v.slot}, ${v.area}. Déplacement ${money(v.calloutCents, "fr")}. Acceptez d'ici ${v.acceptMinutes} min.`;

const DoneAction = z.enum(["accepted", "declined", "marked_ready", "picked_up", "cancelled"]);
const doneEn = {
  accepted: "accepted",
  declined: "declined",
  marked_ready: "marked ready",
  picked_up: "picked up",
  cancelled: "cancelled",
} as const;
const doneFr = {
  accepted: "acceptée",
  declined: "refusée",
  marked_ready: "marquée prête",
  picked_up: "remise",
  cancelled: "annulée",
} as const;

const AlreadyDoneVars = z.strictObject({
  ref: OrderRef,
  action: DoneAction,
  by: StaffName.optional(),
  /** "3:42 pm". */
  at: When,
});
type AlreadyDoneVars = z.output<typeof AlreadyDoneVars>;

const alreadyDoneEn = (v: AlreadyDoneVars) =>
  `${v.ref} was already ${doneEn[v.action]}${v.by === undefined ? "" : ` by ${v.by}`} at ${v.at}.`;
const alreadyDoneFr = (v: AlreadyDoneVars) =>
  `${v.ref} a déjà été ${doneFr[v.action]}${v.by === undefined ? "" : ` par ${v.by}`} à ${v.at}.`;

const LateReplyVars = z.strictObject({
  ref: OrderRef,
  reason: z.enum(["not_accepted", "customer_cancelled", "support"]),
  at: When,
});
type LateReplyVars = z.output<typeof LateReplyVars>;
const lateReasonEn = {
  not_accepted: "because it was not accepted in time",
  customer_cancelled: "because the customer cancelled it",
  support: "by Hey Dovo support",
} as const;
const lateReasonFr = {
  not_accepted: "parce qu'elle n'a pas été acceptée à temps",
  customer_cancelled: "parce que le client l'a annulée",
  support: "par le soutien Hey Dovo",
} as const;
const lateReplyEn = (v: LateReplyVars) =>
  `${v.ref} was cancelled at ${v.at} ${lateReasonEn[v.reason]}.`;
const lateReplyFr = (v: LateReplyVars) =>
  `${v.ref} a été annulée à ${v.at} ${lateReasonFr[v.reason]}.`;

const OrderCancelledVars = z.strictObject({
  ref: OrderRef,
  reason: z.enum(["customer", "not_accepted", "delivery_failed", "support"]),
});
type OrderCancelledVars = z.output<typeof OrderCancelledVars>;
const cancelReasonEn = {
  customer: "by the customer",
  not_accepted: "because it was not accepted in time",
  delivery_failed: "because the delivery could not be done",
  support: "by Hey Dovo support",
} as const;
const cancelReasonFr = {
  customer: "par le client",
  not_accepted: "parce qu'elle n'a pas été acceptée à temps",
  delivery_failed: "parce que la livraison n'a pas pu se faire",
  support: "par le soutien Hey Dovo",
} as const;
const orderCancelledEn = (v: OrderCancelledVars) =>
  `${v.ref} was cancelled ${cancelReasonEn[v.reason]}. Please stop work on it.`;
const orderCancelledFr = (v: OrderCancelledVars) =>
  `${v.ref} a été annulée ${cancelReasonFr[v.reason]}. Merci d'arrêter de vous en occuper.`;

const PausedVars = z.strictObject({
  storeName: text(80),
  by: StaffName.optional(),
  at: When,
  notMeUrl: HttpsUrl,
  /** RESUME needs one only during a step-up hour. */
  code: ActionCode.optional(),
});
type PausedVars = z.output<typeof PausedVars>;
const pausedEn = (v: PausedVars) =>
  `${v.storeName} was paused${v.by === undefined ? "" : ` by ${v.by}`} at ${v.at}. New orders are stopped.`;
const pausedFr = (v: PausedVars) =>
  `Le commerce ${v.storeName} a été mis en pause${v.by === undefined ? "" : ` par ${v.by}`} à ${v.at}. Les nouvelles commandes sont arrêtées.`;

const ResumedVars = z.strictObject({
  storeName: text(80),
  by: StaffName.optional(),
  at: When,
  notMeUrl: HttpsUrl,
});
type ResumedVars = z.output<typeof ResumedVars>;
const resumedEn = (v: ResumedVars) =>
  `${v.storeName} is open for orders again (resumed${v.by === undefined ? "" : ` by ${v.by}`} at ${v.at}).`;
const resumedFr = (v: ResumedVars) =>
  `Le commerce ${v.storeName} accepte de nouveau les commandes (reprise${v.by === undefined ? "" : ` par ${v.by}`} à ${v.at}).`;

const stepUpEn = (until: string) =>
  `We saw unusual commands from this number, so until ${until} every text command needs a code. Each message from us will say exactly what to send. The dashboard and WhatsApp work as usual.`;
const stepUpFr = (until: string) =>
  `Nous avons vu des commandes inhabituelles depuis ce numéro. Jusqu'à ${until}, chaque commande par texto demande un code. Chacun de nos messages dira exactement quoi envoyer. Le tableau de bord et WhatsApp fonctionnent comme d'habitude.`;

const smsLockedEn = (until: string) =>
  `Text commands are paused for this number until ${until}, after too many wrong codes. Use the dashboard or WhatsApp.`;
const smsLockedFr = (until: string) =>
  `Les commandes par texto sont suspendues pour ce numéro jusqu'à ${until}, après trop de codes incorrects. Utilisez le tableau de bord ou WhatsApp.`;

const DocumentKind = z.enum([
  "id",
  "business_reg",
  "licence_electrical",
  "licence_gas",
  "licence_plumbing",
  "insurance_liability",
  "other",
]);
const documentEn = {
  id: "ID",
  business_reg: "business registration",
  licence_electrical: "electrical licence",
  licence_gas: "gas licence",
  licence_plumbing: "plumbing licence",
  insurance_liability: "liability insurance",
  other: "document",
} as const;
const documentFr = {
  id: "pièce d'identité",
  business_reg: "enregistrement d'entreprise",
  licence_electrical: "licence d'électricien",
  licence_gas: "licence de gaz",
  licence_plumbing: "licence de plombier",
  insurance_liability: "assurance responsabilité",
  other: "document",
} as const;

const PayoutVars = z.strictObject({
  amountCents: PositiveCents,
  /** "Nov 17 to 23". */
  period: When,
  /** "Dec 2". */
  arrivesBy: When.optional(),
});
type PayoutVars = z.output<typeof PayoutVars>;
const payoutEn = (v: PayoutVars) =>
  `Payout sent: ${money(v.amountCents, "en")} for ${v.period}.${v.arrivesBy === undefined ? "" : ` It should reach your bank by ${v.arrivesBy}.`} Your statement is in the dashboard.`;
const payoutFr = (v: PayoutVars) =>
  `Versement envoyé : ${money(v.amountCents, "fr")} pour ${v.period}.${v.arrivesBy === undefined ? "" : ` Il devrait arriver à votre banque d'ici le ${v.arrivesBy}.`} Votre relevé se trouve dans le tableau de bord.`;

// --- Templates -----------------------------------------------------------------------------------

export const vendorTemplates = defineTemplates({
  "vendor.new_order": template({
    audience: "vendor",
    vars: NewOrderVars,
    text: {
      en: (v) => `${newOrderEn(v)} ${yesNoEn(v.code)}`,
      fr: (v) => `${newOrderFr(v)} ${yesNoFr(v.code)}`,
    },
    rich: { text: { en: newOrderEn, fr: newOrderFr }, buttons: ACCEPT_DECLINE },
    whatsappUtility: true,
  }),

  "vendor.new_booking": template({
    audience: "vendor",
    vars: NewBookingVars,
    text: {
      en: (v) => `${newBookingEn(v)} ${yesNoEn(v.code)}`,
      fr: (v) => `${newBookingFr(v)} ${yesNoFr(v.code)}`,
    },
    rich: { text: { en: newBookingEn, fr: newBookingFr }, buttons: ACCEPT_DECLINE },
    whatsappUtility: true,
  }),

  "vendor.order_reminder": template({
    audience: "vendor",
    vars: z.strictObject({
      ref: OrderRef,
      minutesLeft: z.int().min(1).max(60),
      code: ActionCode.optional(),
    }),
    text: {
      en: (v) =>
        `Reminder: ${v.ref} is still waiting. ${v.minutesLeft} min left to accept. ${yesNoEn(v.code)}`,
      fr: (v) =>
        `Rappel : ${v.ref} attend toujours. Il reste ${v.minutesLeft} min pour accepter. ${yesNoFr(v.code)}`,
    },
    rich: {
      text: {
        en: (v) => `Reminder: ${v.ref} is still waiting. ${v.minutesLeft} min left to accept.`,
        fr: (v) =>
          `Rappel : ${v.ref} attend toujours. Il reste ${v.minutesLeft} min pour accepter.`,
      },
      buttons: ACCEPT_DECLINE,
    },
    whatsappUtility: true,
  }),

  "vendor.accepted_ready_prompt": template({
    audience: "vendor",
    vars: z.strictObject({
      ref: OrderRef,
      /** Delivery orders by SMS, and any order during a step-up hour. */
      code: ActionCode.optional(),
    }),
    text: {
      en: (v) => `${v.ref} accepted. When it is ready, reply READY${withCode(v.code)}.`,
      fr: (v) =>
        `Commande ${v.ref} acceptée. Quand elle est prête, répondez PRÊT${withCode(v.code)}.`,
    },
    rich: {
      text: {
        en: (v) => `${v.ref} accepted. Tap Mark ready when it is ready.`,
        fr: (v) => `Commande ${v.ref} acceptée. Touchez Marquer prête quand elle est prête.`,
      },
      buttons: [{ kind: "mark_ready", label: { en: "Mark ready", fr: "Marquer prête" } }],
    },
    whatsappUtility: true,
  }),

  "vendor.code_reprompt": template({
    audience: "vendor",
    vars: z
      .strictObject({
        action: CodedAction,
        /** Needed for accept, decline and ready; pause and resume are for the store. */
        ref: OrderRef.optional(),
        /** A fresh code; the re-prompt voids the old one (docs/ALGORITHMS.md §17). */
        code: ActionCode,
      })
      .refine((v) => !ORDER_ACTIONS.includes(v.action) || v.ref !== undefined, orderActionNeedsRef),
    text: {
      en: (v) => promptEn(v.action, v.ref, ` ${v.code}`),
      fr: (v) => promptFr(v.action, v.ref, ` ${v.code}`),
    },
    rich: {
      text: {
        en: (v) => promptEn(v.action, v.ref, ""),
        fr: (v) => promptFr(v.action, v.ref, ""),
      },
      buttons: [{ kind: "confirm_action", label: { en: "Confirm", fr: "Confirmer" } }],
    },
  }),

  "vendor.already_done": template({
    audience: "vendor",
    vars: AlreadyDoneVars,
    text: {
      en: (v) => `${alreadyDoneEn(v)} ${NO_REPLY_EN}`,
      fr: (v) => `${alreadyDoneFr(v)} ${NO_REPLY_FR}`,
    },
    rich: { text: { en: alreadyDoneEn, fr: alreadyDoneFr }, buttons: [DASHBOARD_BUTTON] },
  }),

  "vendor.late_reply": template({
    audience: "vendor",
    vars: LateReplyVars,
    text: {
      en: (v) => `${lateReplyEn(v)} ${NO_REPLY_EN}`,
      fr: (v) => `${lateReplyFr(v)} ${NO_REPLY_FR}`,
    },
    rich: { text: { en: lateReplyEn, fr: lateReplyFr }, buttons: [DASHBOARD_BUTTON] },
  }),

  "vendor.order_cancelled": template({
    audience: "vendor",
    vars: OrderCancelledVars,
    text: {
      en: (v) => `${orderCancelledEn(v)} ${NO_REPLY_EN}`,
      fr: (v) => `${orderCancelledFr(v)} ${NO_REPLY_FR}`,
    },
    rich: { text: { en: orderCancelledEn, fr: orderCancelledFr }, buttons: [DASHBOARD_BUTTON] },
    whatsappUtility: true,
  }),

  "vendor.pause_confirm": template({
    audience: "vendor",
    vars: z.strictObject({
      storeName: text(80),
      /** Always by SMS; never on WhatsApp, where the confirm tap does it. */
      code: ActionCode.optional(),
    }),
    text: {
      en: (v) =>
        `To pause ${v.storeName}, reply ${v.code === undefined ? "PAUSE again" : `PAUSE ${v.code}`}. New orders stop until you reply RESUME.`,
      fr: (v) =>
        `Pour mettre ${v.storeName} en pause, répondez ${v.code === undefined ? "PAUSE de nouveau" : `PAUSE ${v.code}`}. Les nouvelles commandes s'arrêtent jusqu'à ce que vous répondiez REPRENDRE.`,
    },
    rich: {
      text: {
        en: (v) => `Pause ${v.storeName}? New orders stop until you resume.`,
        fr: (v) =>
          `Mettre ${v.storeName} en pause? Les nouvelles commandes s'arrêtent jusqu'à la reprise.`,
      },
      buttons: [{ kind: "confirm_pause", label: { en: "Pause store", fr: "Mettre en pause" } }],
    },
  }),

  "vendor.paused": template({
    audience: "vendor",
    vars: PausedVars,
    text: {
      en: (v) =>
        `${pausedEn(v)} To reopen, reply RESUME${withCode(v.code)}. If this wasn't you, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${pausedFr(v)} Pour rouvrir, répondez REPRENDRE${withCode(v.code)}. Si ce n'était pas vous, touchez ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: { en: pausedEn, fr: pausedFr },
      buttons: [{ kind: "resume", label: { en: "Resume", fr: "Reprendre" } }, NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "vendor.resumed": template({
    audience: "vendor",
    vars: ResumedVars,
    text: {
      en: (v) =>
        `${resumedEn(v)} To pause, reply PAUSE. If this wasn't you, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${resumedFr(v)} Pour faire une pause, répondez PAUSE. Si ce n'était pas vous, touchez ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: { en: resumedEn, fr: resumedFr },
      buttons: [
        { kind: "pause", label: { en: "Pause store", fr: "Mettre en pause" } },
        NOT_ME_BUTTON,
      ],
    },
    whatsappUtility: true,
  }),

  "vendor.step_up": template({
    audience: "vendor",
    vars: z.strictObject({ until: When, notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `${stepUpEn(v.until)} If you did not send those commands, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${stepUpFr(v.until)} Si vous n'avez pas envoyé ces commandes, touchez ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: { en: (v) => stepUpEn(v.until), fr: (v) => stepUpFr(v.until) },
      buttons: [DASHBOARD_BUTTON, NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "vendor.sms_locked": template({
    audience: "vendor",
    vars: z.strictObject({ until: When, notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `${smsLockedEn(v.until)} If you did not send those codes, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${smsLockedFr(v.until)} Si vous n'avez pas envoyé ces codes, touchez ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: { en: (v) => smsLockedEn(v.until), fr: (v) => smsLockedFr(v.until) },
      buttons: [DASHBOARD_BUTTON, NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "vendor.wrong_code": template({
    audience: "vendor",
    vars: z
      .strictObject({
        action: CodedAction.optional(),
        ref: OrderRef.optional(),
        /** A fresh code for the same step, when the sender issues one. Needs `action`. */
        code: ActionCode.optional(),
      })
      .refine((v) => v.code === undefined || v.action !== undefined, {
        message: "A code needs the action it is for",
        path: ["action"],
      })
      .refine(
        (v) => v.action === undefined || !ORDER_ACTIONS.includes(v.action) || v.ref !== undefined,
        orderActionNeedsRef,
      ),
    text: {
      en: (v) =>
        `That code is not valid. ${v.code !== undefined && v.action !== undefined ? promptEn(v.action, v.ref, ` ${v.code}`) : "Use the code in our latest message, or the dashboard."}`,
      fr: (v) =>
        `Ce code n'est pas valide. ${v.code !== undefined && v.action !== undefined ? promptFr(v.action, v.ref, ` ${v.code}`) : "Utilisez le code de notre dernier message, ou le tableau de bord."}`,
    },
    rich: {
      text: {
        en: () =>
          "That code is not valid. Use the buttons in our latest message, or the dashboard.",
        fr: () =>
          "Ce code n'est pas valide. Utilisez les boutons de notre dernier message, ou le tableau de bord.",
      },
      buttons: [DASHBOARD_BUTTON],
    },
  }),

  "vendor.help": template({
    audience: "vendor",
    vars: z.strictObject({}),
    text: {
      en: () =>
        "Dovo commands: YES, or NO and a reason, for a new order. READY when an order is ready. PICKED and the customer's code when they collect it. PAUSE to pause your store, RESUME to reopen. If you have more than one order, add its number, for example YES D4821. Everything else is in the dashboard.",
      fr: () =>
        "Commandes Dovo : OUI, ou NON suivi d'une raison, pour une nouvelle commande. PRÊT quand une commande est prête. REMIS suivi du code du client quand il la récupère. PAUSE pour mettre votre commerce en pause, REPRENDRE pour le rouvrir. Si vous avez plus d'une commande, ajoutez son numéro, par exemple OUI D4821. Tout le reste se trouve dans le tableau de bord.",
    },
    rich: {
      text: {
        en: () =>
          "Tap the buttons on each order message, or use the dashboard. By text: YES, NO and a reason, READY, PICKED and the customer's code, PAUSE, RESUME.",
        fr: () =>
          "Touchez les boutons de chaque message de commande, ou utilisez le tableau de bord. Par texto : OUI, NON suivi d'une raison, PRÊT, REMIS suivi du code du client, PAUSE, REPRENDRE.",
      },
      buttons: [DASHBOARD_BUTTON],
    },
  }),

  "vendor.which_do_you_mean": template({
    audience: "vendor",
    vars: z.strictObject({
      /** The bare word the person sent. */
      word: z.enum(["yes", "no"]),
      vendorRef: OrderRef,
    }),
    text: {
      en: (v) => {
        const w = v.word === "yes" ? "YES" : "NO";
        return `Did you mean store order ${v.vendorRef}, or your own order? Reply ${w} ${v.vendorRef} for the store order, or ${w} MINE for your own order.`;
      },
      fr: (v) => {
        const w = v.word === "yes" ? "OUI" : "NON";
        return `Parlez-vous de la commande du commerce ${v.vendorRef}, ou de votre propre commande? Répondez ${w} ${v.vendorRef} pour la commande du commerce, ou ${w} MOI pour votre propre commande.`;
      },
    },
    rich: {
      text: {
        en: (v) => `Did you mean store order ${v.vendorRef}, or your own order?`,
        fr: (v) =>
          `Parlez-vous de la commande du commerce ${v.vendorRef}, ou de votre propre commande?`,
      },
      buttons: [
        { kind: "as_vendor", label: { en: "Store order", fr: "Commande du commerce" } },
        { kind: "as_customer", label: { en: "My own order", fr: "Ma commande" } },
      ],
    },
  }),

  "vendor.payout_sent": template({
    audience: "vendor",
    vars: PayoutVars,
    text: {
      en: (v) => `${payoutEn(v)} ${NO_REPLY_EN}`,
      fr: (v) => `${payoutFr(v)} ${NO_REPLY_FR}`,
    },
    rich: {
      text: { en: payoutEn, fr: payoutFr },
      buttons: [{ kind: "open_dashboard", label: { en: "View statement", fr: "Voir le relevé" } }],
    },
    whatsappUtility: true,
  }),

  "vendor.document_expiring": template({
    audience: "vendor",
    vars: z.strictObject({
      documentKind: DocumentKind,
      /** "Dec 15" / "15 décembre". */
      expiresOn: When,
    }),
    text: {
      en: (v) =>
        `Your ${documentEn[v.documentKind]} on file expires on ${v.expiresOn}. Please upload the new one in the dashboard before then. ${NO_REPLY_EN}`,
      fr: (v) =>
        `Votre ${documentFr[v.documentKind]} au dossier expire le ${v.expiresOn}. Merci de téléverser le nouveau document dans le tableau de bord avant cette date. ${NO_REPLY_FR}`,
    },
    rich: {
      text: {
        en: (v) =>
          `Your ${documentEn[v.documentKind]} on file expires on ${v.expiresOn}. Please upload the new one before then.`,
        fr: (v) =>
          `Votre ${documentFr[v.documentKind]} au dossier expire le ${v.expiresOn}. Merci de téléverser le nouveau document avant cette date.`,
      },
      buttons: [{ kind: "open_dashboard", label: { en: "Upload", fr: "Téléverser" } }],
    },
    whatsappUtility: true,
  }),
});
