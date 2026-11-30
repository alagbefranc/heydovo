import { z } from "zod";

import { ActionCode, Cents, HttpsUrl, OrderRef, PositiveCents, text } from "../common/primitives";
import { defineTemplates, money, template } from "./define";

/**
 * Vendor messages (docs/CONVERSATION.md §5; docs/ALGORITHMS.md §14, §17). Every template has both
 * forms: `text`, the complete SMS form, and `rich`, text with buttons for WhatsApp and RCS.
 *
 * Vendors talk to Dovo naturally: "got it, ready in 20" accepts an order. Short forms (YES D4821,
 * READY D4821, PICKED K7P2QX, PAUSE) still work, but no template asks for them. The plain form asks
 * a natural question and names the ref ("New order D4821 … Can you take it?").
 *
 * `code` is the one-time reply code from `auth.issueActionCode`, for the commands that cost money or
 * stop the store by SMS (D-006): READY on a delivery order, and pausing. The plain form says it in
 * plain words ("When it's ready, just tell me and add 4F9."). The rich form never shows the code:
 * its buttons carry the button token.
 *
 * Step-up codes are never texted: during a step-up hour the code is only in the dashboard (signed
 * in) and in the owner's push or email, because a faked or taken-over number must not receive it.
 * No template carries one.
 */

/** A short phrase giving a time or date, already in the reader's language and time zone. */
const When = text(40);

/** A staff member's first name, as shown in the dashboard. */
const StaffName = text(60);

const Fulfilment = z.enum(["delivery", "pickup"]);
const fulfilmentEn = { delivery: "delivery", pickup: "pickup" } as const;
const fulfilmentFr = { delivery: "livraison", pickup: "ramassage" } as const;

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

// --- Actions whose code comes in our SMS ----------------------------------------------------------

/**
 * Only the two commands whose code we text (docs/ALGORITHMS.md §17): READY on a delivery order and
 * pausing. Any other action needed a code only during a step-up hour, and that code is never texted.
 */
const CodedAction = z.enum(["ready", "pause"]);
type CodedAction = z.output<typeof CodedAction>;

const ORDER_ACTIONS: readonly CodedAction[] = ["ready"];

/** With a code: "To mark D4821 ready, just tell me again and add 7K3." Without: "… tap Confirm." */
function promptEn(action: CodedAction, ref: string | undefined, code: string | undefined): string {
  const how = code === undefined ? "tap Confirm" : `just tell me again and add ${code}`;
  switch (action) {
    case "ready":
      return `To mark ${ref ?? "the order"} ready, ${how}.`;
    case "pause":
      return `To pause new orders, ${how}.`;
  }
}

function promptFr(action: CodedAction, ref: string | undefined, code: string | undefined): string {
  const how = code === undefined ? "touchez Confirmer" : `redites-le-moi en ajoutant ${code}`;
  switch (action) {
    case "ready":
      return `Pour marquer ${ref ?? "la commande"} comme prête, ${how}.`;
    case "pause":
      return `Pour mettre les nouvelles commandes en pause, ${how}.`;
  }
}

const wrongCodeEn = (ref: string | undefined) =>
  `That code is not valid${ref === undefined ? "" : ` for ${ref}`}.`;
const wrongCodeFr = (ref: string | undefined) =>
  `Ce code n'est pas valide${ref === undefined ? "" : ` pour ${ref}`}.`;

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
});
type NewOrderVars = z.output<typeof NewOrderVars>;

const newOrderEn = (v: NewOrderVars) =>
  `New order ${v.ref}: ${v.items}. ${money(v.subtotalCents, "en")}, ${fulfilmentEn[v.fulfilment]}.`;
const newOrderFr = (v: NewOrderVars) =>
  `Nouvelle commande ${v.ref} : ${v.items}. ${money(v.subtotalCents, "fr")}, ${fulfilmentFr[v.fulfilment]}.`;
const answerWithinEn = (minutes: number) => `Please answer within ${minutes} min.`;
const answerWithinFr = (minutes: number) => `Merci de répondre d'ici ${minutes} min.`;

const NewBookingVars = z.strictObject({
  ref: OrderRef,
  service: text(120),
  /** "tonight 8:15 pm". */
  slot: When,
  /** Neighbourhood only, never the street address before acceptance. */
  area: text(80),
  calloutCents: Cents,
  acceptMinutes: z.int().min(1).max(60),
});
type NewBookingVars = z.output<typeof NewBookingVars>;

const newBookingEn = (v: NewBookingVars) =>
  `New booking ${v.ref}: ${v.service}, ${v.slot}, ${v.area}. Call-out ${money(v.calloutCents, "en")}. Can you take it? ${answerWithinEn(v.acceptMinutes)}`;
const newBookingFr = (v: NewBookingVars) =>
  `Nouvelle réservation ${v.ref} : ${v.service}, ${v.slot}, ${v.area}. Déplacement ${money(v.calloutCents, "fr")}. Pouvez-vous la prendre? ${answerWithinFr(v.acceptMinutes)}`;

const AcceptedVars = z.strictObject({
  ref: OrderRef,
  /** When the vendor said it will be ready: "6:40 pm" / "18 h 40". */
  readyBy: When.optional(),
  /** Only for a delivery order by SMS, where READY needs a code we text. */
  code: ActionCode.optional(),
});
type AcceptedVars = z.output<typeof AcceptedVars>;

const acceptedEn = (v: AcceptedVars) =>
  `${v.ref} accepted${v.readyBy === undefined ? "" : `, ready by ${v.readyBy}`}.`;
const acceptedFr = (v: AcceptedVars) =>
  `${v.ref} acceptée${v.readyBy === undefined ? "" : `, prête vers ${v.readyBy}`}.`;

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

/** Never carries a code (docs/CONVERSATION.md §5): it is only in the dashboard and the owner's push or email. */
const stepUpEn = (until: string) =>
  `We noticed unusual activity from this number, so until ${until} any store action sent from it needs a one-time code. For safety we never text that code: it's in the dashboard when you're signed in, and the owner gets it by push or email. Just add it to your message. The dashboard works as usual.`;
const stepUpFr = (until: string) =>
  `Nous avons remarqué une activité inhabituelle depuis ce numéro. Jusqu'à ${until}, toute action pour le commerce envoyée depuis ce numéro demande un code à usage unique. Par sécurité, nous n'envoyons jamais ce code par texto : il se trouve dans le tableau de bord, une fois connecté, et le propriétaire le reçoit par notification ou par courriel. Ajoutez-le simplement à votre message. Le tableau de bord fonctionne comme d'habitude.`;

/**
 * Which lock fired (docs/ALGORITHMS.md §14, §17; D-034):
 * - `reply_codes`: too many wrong SMS reply codes. Coded commands by SMS stop; WhatsApp and the
 *   dashboard still work.
 * - `step_up`: 3 wrong step-up codes. Vendor actions from this number by text (SMS and RCS) stop for
 *   the rest of the hour; WhatsApp (which verifies the sender, with the step-up code) and the
 *   dashboard still work, and the owner is told (D-047).
 */
const SmsLock = z.enum(["reply_codes", "step_up"]);

const SmsLockedVars = z.strictObject({ lock: SmsLock, until: When, notMeUrl: HttpsUrl });
type SmsLockedVars = z.output<typeof SmsLockedVars>;

const smsLockedEn = (v: SmsLockedVars) =>
  v.lock === "reply_codes"
    ? `Store actions by text are paused for this number until ${v.until}, after too many wrong codes. Please use the dashboard or WhatsApp.`
    : `Store actions by text from this number are blocked until ${v.until}, after too many wrong codes, and the owner has been told. Please use the vendor dashboard or WhatsApp.`;
const smsLockedFr = (v: SmsLockedVars) =>
  v.lock === "reply_codes"
    ? `Les actions par texto pour le commerce sont suspendues pour ce numéro jusqu'à ${v.until}, après trop de codes incorrects. Utilisez le tableau de bord ou WhatsApp.`
    : `Les actions par texto pour le commerce depuis ce numéro sont bloquées jusqu'à ${v.until}, après trop de codes incorrects, et le propriétaire a été averti. Utilisez le tableau de bord du commerce ou WhatsApp.`;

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
      en: (v) =>
        `${newOrderEn(v)} Can you take it, and when will it be ready? ${answerWithinEn(v.acceptMinutes)}`,
      fr: (v) =>
        `${newOrderFr(v)} Pouvez-vous la prendre, et quand sera-t-elle prête? ${answerWithinFr(v.acceptMinutes)}`,
    },
    rich: {
      text: {
        en: (v) => `${newOrderEn(v)} Can you take it? ${answerWithinEn(v.acceptMinutes)}`,
        fr: (v) => `${newOrderFr(v)} Pouvez-vous la prendre? ${answerWithinFr(v.acceptMinutes)}`,
      },
      buttons: ACCEPT_DECLINE,
    },
    whatsappUtility: true,
  }),

  "vendor.new_booking": template({
    audience: "vendor",
    vars: NewBookingVars,
    text: { en: newBookingEn, fr: newBookingFr },
    rich: { text: { en: newBookingEn, fr: newBookingFr }, buttons: ACCEPT_DECLINE },
    whatsappUtility: true,
  }),

  "vendor.order_reminder": template({
    audience: "vendor",
    vars: z.strictObject({
      ref: OrderRef,
      minutesLeft: z.int().min(1).max(60),
    }),
    text: {
      en: (v) =>
        `Reminder: ${v.ref} is still waiting, with ${v.minutesLeft} min left to accept. Can you take it?`,
      fr: (v) =>
        `Rappel : ${v.ref} attend toujours, il reste ${v.minutesLeft} min pour l'accepter. Pouvez-vous la prendre?`,
    },
    rich: {
      text: {
        en: (v) => `Reminder: ${v.ref} is still waiting, with ${v.minutesLeft} min left to accept.`,
        fr: (v) =>
          `Rappel : ${v.ref} attend toujours, il reste ${v.minutesLeft} min pour l'accepter.`,
      },
      buttons: ACCEPT_DECLINE,
    },
    whatsappUtility: true,
  }),

  "vendor.accepted_ready_prompt": template({
    audience: "vendor",
    vars: AcceptedVars,
    text: {
      en: (v) =>
        `${acceptedEn(v)} When it's ready, just tell me${v.code === undefined ? "" : ` and add ${v.code}`}.`,
      fr: (v) =>
        `${acceptedFr(v)} Quand c'est prêt, dites-le-moi${v.code === undefined ? "" : ` en ajoutant ${v.code}`}.`,
    },
    rich: {
      text: {
        en: (v) => `${acceptedEn(v)} Tap Mark ready when it's ready.`,
        fr: (v) => `${acceptedFr(v)} Touchez Marquer prête quand c'est prêt.`,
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
        /** Needed for ready; pausing is for the store. */
        ref: OrderRef.optional(),
        /** A fresh code; the re-prompt voids the old one (docs/ALGORITHMS.md §17). */
        code: ActionCode,
      })
      .refine((v) => !ORDER_ACTIONS.includes(v.action) || v.ref !== undefined, orderActionNeedsRef),
    text: {
      en: (v) => promptEn(v.action, v.ref, v.code),
      fr: (v) => promptFr(v.action, v.ref, v.code),
    },
    rich: {
      text: {
        en: (v) => promptEn(v.action, v.ref, undefined),
        fr: (v) => promptFr(v.action, v.ref, undefined),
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
        `Pause new orders at ${v.storeName}? They stay stopped until you tell me to reopen.${v.code === undefined ? "" : ` If yes, reply with ${v.code}.`}`,
      fr: (v) =>
        `Mettre en pause les nouvelles commandes de ${v.storeName}? Elles restent arrêtées jusqu'à ce que vous me demandiez de rouvrir.${v.code === undefined ? "" : ` Si oui, répondez avec ${v.code}.`}`,
    },
    rich: {
      text: {
        en: (v) => `Pause new orders at ${v.storeName}? They stay stopped until you reopen.`,
        fr: (v) =>
          `Mettre en pause les nouvelles commandes de ${v.storeName}? Elles restent arrêtées jusqu'à la réouverture.`,
      },
      buttons: [{ kind: "confirm_pause", label: { en: "Pause store", fr: "Mettre en pause" } }],
    },
  }),

  "vendor.paused": template({
    audience: "vendor",
    vars: PausedVars,
    text: {
      en: (v) =>
        `${pausedEn(v)} Just tell me when you want to reopen. If this wasn't you, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${pausedFr(v)} Dites-moi simplement quand vous voulez rouvrir. Si ce n'était pas vous, touchez ce lien sécurisé : ${v.notMeUrl}`,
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
        `${resumedEn(v)} If you need a break, just tell me. If this wasn't you, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${resumedFr(v)} Si vous avez besoin d'une pause, dites-le-moi. Si ce n'était pas vous, touchez ce lien sécurisé : ${v.notMeUrl}`,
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

  "vendor.stepup_code_required": template({
    audience: "vendor",
    vars: z.strictObject({ until: When, notMeUrl: HttpsUrl }),
    text: {
      en: (v) =>
        `${stepUpEn(v.until)} If you did not send those messages, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${stepUpFr(v.until)} Si vous n'avez pas envoyé ces messages, touchez ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: { en: (v) => stepUpEn(v.until), fr: (v) => stepUpFr(v.until) },
      buttons: [DASHBOARD_BUTTON, NOT_ME_BUTTON],
    },
    whatsappUtility: true,
  }),

  "vendor.sms_locked": template({
    audience: "vendor",
    vars: SmsLockedVars,
    text: {
      en: (v) =>
        `${smsLockedEn(v)} If you did not send those codes, tap this secure link: ${v.notMeUrl}`,
      fr: (v) =>
        `${smsLockedFr(v)} Si vous n'avez pas envoyé ces codes, touchez ce lien sécurisé : ${v.notMeUrl}`,
    },
    rich: {
      text: { en: smsLockedEn, fr: smsLockedFr },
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
        `${wrongCodeEn(v.ref)} ${v.code !== undefined && v.action !== undefined ? promptEn(v.action, v.ref, v.code) : "Use the code in our latest message, or the dashboard."}`,
      fr: (v) =>
        `${wrongCodeFr(v.ref)} ${v.code !== undefined && v.action !== undefined ? promptFr(v.action, v.ref, v.code) : "Utilisez le code de notre dernier message, ou le tableau de bord."}`,
    },
    rich: {
      text: {
        en: (v) => `${wrongCodeEn(v.ref)} Use the buttons in our latest message, or the dashboard.`,
        fr: (v) =>
          `${wrongCodeFr(v.ref)} Utilisez les boutons de notre dernier message, ou le tableau de bord.`,
      },
      buttons: [DASHBOARD_BUTTON],
    },
  }),

  "vendor.help": template({
    audience: "vendor",
    vars: z.strictObject({}),
    text: {
      en: () =>
        `Just tell me in plain words, for example "got it, ready in 20", "out of palm oil" or "close early today". If you have more than one order, mention its number, like D4821. When a customer collects an order, send me their pickup code. Everything else is in the dashboard.`,
      fr: () =>
        "Écrivez-moi simplement, par exemple « c'est bon, prête dans 20 min », « plus d'huile de palme » ou « on ferme plus tôt aujourd'hui ». Si vous avez plus d'une commande, indiquez son numéro, comme D4821. Quand un client récupère sa commande, envoyez-moi son code de ramassage. Tout le reste se trouve dans le tableau de bord.",
    },
    rich: {
      text: {
        en: () =>
          `Tap the buttons on each order message, or just tell me in plain words, for example "got it, ready in 20". Everything else is in the dashboard.`,
        fr: () =>
          "Touchez les boutons de chaque message de commande, ou écrivez-moi simplement, par exemple « c'est bon, prête dans 20 min ». Tout le reste se trouve dans le tableau de bord.",
      },
      buttons: [DASHBOARD_BUTTON],
    },
  }),

  "vendor.which_do_you_mean": template({
    audience: "vendor",
    /**
     * A number that is both staff and customer sent a bare yes or no and the meaning is not clear
     * from context (D-024, docs/CONVERSATION.md §5). A bare word never acts on a store order from
     * such a number: ask one line naming the order instead of guessing.
     */
    vars: z.strictObject({
      /** The bare word the person sent. */
      word: z.enum(["yes", "no"]),
      vendorRef: OrderRef,
    }),
    text: {
      en: (v) => `Is that for store order ${v.vendorRef}?`,
      fr: (v) => `Est-ce pour la commande du commerce ${v.vendorRef}?`,
    },
    rich: {
      text: {
        en: (v) => `Is that for store order ${v.vendorRef}?`,
        fr: (v) => `Est-ce pour la commande du commerce ${v.vendorRef}?`,
      },
      buttons: [{ kind: "as_vendor", label: { en: "Yes, store order", fr: "Oui, le commerce" } }],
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
