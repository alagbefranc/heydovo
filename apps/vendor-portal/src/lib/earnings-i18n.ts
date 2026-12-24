/**
 * The Earnings page's words, English and French, kept with their page as the Orders page's are.
 * French puts U+00A0 before ? ! : ; as i18n.ts does; it is a draft for the native-speaker check
 * (docs/design/VENDOR_PORTAL.md open questions).
 */
import type { Lang } from "./i18n";

const NBSP = "\u00a0";

const en = {
  title: "Earnings",
  lead: "What you sold, our fee and what we paid you.",
  loading: "Loading your earnings",
  monthLoading: "Loading {month}",
  payoutsLoading: "Loading your payouts",
  // The month
  statement: "Statement",
  month: "Month",
  earned: "You earned, tax included",
  earnedSoFar: "You've earned so far, tax included",
  refundedMore: "More was refunded than you earned, tax included",
  sales: "Sales before tax",
  fee: "Hey Dovo fee",
  refunds: "Refunds",
  tax: "Tax collected",
  refundNote: "Refunds show what came off your earnings, in the month they were made.",
  download: "Download statement",
  downloadFailed: "We couldn't make that file. Try again.",
  quietTitle: "No sales in {month}",
  quietBody: "A sale counts here once it's finished.",
  monthFailed: "We can't show {month} right now.",
  // Payouts
  payouts: "Payouts",
  held: "Not paid out yet, tax included",
  heldNote: "A sale can be paid out once it's been finished for a week.",
  dispute: "{amount} stays on hold while a customer's bank looks into a payment.",
  bankNote: "A sent payout goes to your Stripe account first, then to your bank.",
  payout_sent: "Sent",
  payoutSentOn: "Sent {date}",
  payout_pending: "Not sent yet",
  payout_failed: "Didn't go through",
  payoutFor: "For {period}",
  // `held`'s first words, kept on one line.
  payoutNotSent: `For {period}. Still counted in “Not${NBSP}paid${NBSP}out${NBSP}yet”.`,
  payoutsNone: "No payouts yet. Your first one will show here.",
  payoutsFailed: "We can't show your payouts right now.",
  more: "Show more",
  moreFailed: "We couldn't load more. Try again.",
  // The whole page
  newTitle: "No sales yet",
  newBody: "Finish your first sale and you'll see what you sold, our fee and what you earned here.",
  goTo: "Go to {page}",
  ownerTitle: "Only the store's owner sees earnings",
  ownerBody: "Sales, fees and payouts are kept to the owner. Ask them if you need a figure.",
  failedTitle: "We can't show your earnings right now",
  failedBody: "Nothing has changed. Check your connection and try again.",
  notOpenTitle: "Earnings start when your store opens",
  notOpenBody: "Once you're approved and selling, what you earn shows here.",
  // Under "Your application wasn't approved" (i18n.ts).
  rejectedBody: "There are no earnings to show. Write to {email} if you have questions.",
};

export type EarningsText = Readonly<Record<keyof typeof en, string>>;

const fr: EarningsText = {
  title: "Revenus",
  lead: "Ce que vous avez vendu, nos frais et ce que nous vous avons versé.",
  loading: "Chargement de vos revenus",
  monthLoading: `Chargement${NBSP}: {month}`,
  payoutsLoading: "Chargement de vos versements",
  statement: "Relevé",
  month: "Mois",
  earned: "Vous avez gagné, taxes comprises",
  earnedSoFar: "Vous avez gagné jusqu'ici, taxes comprises",
  refundedMore: "Les remboursements dépassent vos revenus, taxes comprises",
  sales: "Ventes avant taxes",
  fee: "Frais de Hey Dovo",
  refunds: "Remboursements",
  tax: "Taxes perçues",
  refundNote:
    "Les remboursements montrent ce qui a été retiré de vos revenus, le mois où ils ont été faits.",
  download: "Télécharger le relevé",
  downloadFailed: "Nous n'avons pas pu créer ce fichier. Réessayez.",
  quietTitle: "Aucune vente en {month}",
  quietBody: "Une vente compte ici une fois terminée.",
  monthFailed: "Nous ne pouvons pas afficher {month} pour le moment.",
  payouts: "Versements",
  held: "Pas encore versé, taxes comprises",
  heldNote: "Une vente peut être versée une fois terminée depuis une semaine.",
  dispute: "{amount} restent retenus pendant que la banque d'un client examine un paiement.",
  bankNote: "Un versement envoyé passe d'abord par votre compte Stripe, puis va à votre banque.",
  payout_sent: "Envoyé",
  payoutSentOn: `Envoyé${NBSP}: {date}`,
  payout_pending: "Pas encore envoyé",
  payout_failed: "N'a pas abouti",
  payoutFor: `Période${NBSP}: {period}`,
  payoutNotSent: `Période${NBSP}: {period}. Toujours compté dans «${NBSP}Pas${NBSP}encore${NBSP}versé${NBSP}».`,
  payoutsNone: "Aucun versement pour l'instant. Le premier s'affichera ici.",
  payoutsFailed: "Nous ne pouvons pas afficher vos versements pour le moment.",
  more: "Afficher plus",
  moreFailed: "Nous n'avons pas pu charger la suite. Réessayez.",
  newTitle: "Aucune vente pour l'instant",
  newBody:
    "Terminez votre première vente et vous verrez ici ce que vous avez vendu, nos frais et ce que vous avez gagné.",
  goTo: "Aller à la page {page}",
  ownerTitle: "Seul le propriétaire du commerce voit les revenus",
  ownerBody:
    "Les ventes, les frais et les versements sont réservés au propriétaire, qui peut vous donner un chiffre au besoin.",
  failedTitle: "Nous ne pouvons pas afficher vos revenus pour le moment",
  failedBody: "Rien n'a changé. Vérifiez votre connexion et réessayez.",
  notOpenTitle: "Vos revenus commencent à l'ouverture de votre commerce",
  notOpenBody:
    "Une fois votre commerce approuvé et vos ventes lancées, vos revenus s'affichent ici.",
  rejectedBody: "Il n'y a aucun revenu à afficher. Écrivez à {email} si vous avez des questions.",
};

export const EARNINGS_TEXT: Readonly<Record<Lang, EarningsText>> = { en, fr };
