/**
 * The Orders page's words (D-198), English and French, kept apart from src/lib/i18n.ts so the page's
 * copy sits with the page. French puts U+00A0 before ? ! : ; as i18n.ts does; it is a draft for the
 * native-speaker check (docs/design/VENDOR_PORTAL.md open questions).
 */

import { type Lang, SUPPORT_EMAIL, fill } from "./i18n";
import type { OrderStatus, VendorOrder, Via } from "./orders";

const NBSP = " ";

const en = {
  title: "Orders",
  lead: "New orders arrive here and by text. Whatever you do in one shows in the other.",
  tabsLabel: "Order status",
  tab_new: "New",
  tab_progress: "In progress",
  tab_ready: "Ready",
  tab_done: "Done",
  loading: "Loading orders",
  listLabel: "Orders",
  empty_new_title: "No new orders right now",
  empty_new_body: "When a customer orders, it shows here and Dovo texts you too.",
  empty_progress_title: "Nothing being prepared",
  empty_progress_body: "Orders you accept move here until they're ready.",
  empty_ready_title: "Nothing waiting",
  empty_ready_body: "Orders ready for a courier or a customer wait here.",
  empty_done_title: "No finished orders yet",
  empty_done_body: "Handed-over, delivered and cancelled orders are kept here.",
  failedTitle: "We couldn't load your orders",
  failedBody: "Nothing was changed. Try again in a moment.",
  tryAgain: "Try again",
  stale: "Showing the last orders we loaded. We'll keep trying.",
  readOnly:
    "Your store can't take actions right now, so orders are read only. Write to {email} for help.",
  // A row and the drawer
  customer: "Customer",
  pickup: "Pickup",
  delivery: "Delivery",
  itemCount: "{count} items",
  itemCountOne: "1 item",
  acceptWithin: "{minutes} min to accept",
  timeUp: "Time's up",
  countSuffix: "orders",
  statsLabel: "Today",
  statOrders: "Orders today",
  statItems: "Items",
  statSales: "Sales",
  statSalesHint: "before tax",
  colOrder: "Order",
  colStatus: "Status",
  colCustomer: "Customer",
  colFulfilment: "Pickup or delivery",
  colItems: "Items",
  colTotal: "Total",
  back: "Back to orders",
  moreActions: "More actions",
  qtyLabel: "quantity {qty}",
  chooseReason: "Choose a reason.",
  more: "Showing the latest 50 open orders.",
  placedAt: "Placed",
  readyAtLabel: "Ready",
  subtotal: "Items subtotal",
  subtotalNote: "Before tax and the Hey Dovo fee.",
  items: "Items",
  details: "Details",
  fulfilment: "Pickup or delivery",
  lastAction: "Last update",
  lastActionLine: "{status} · {via}",
  close: "Close",
  orderTitle: "Order {ref}",
  courierNote: "A courier picks this order up. Its status updates here.",
  doneNote: "This order is finished. Nothing more to do.",
  // Actions
  accept: "Accept",
  decline: "Decline",
  ready: "Mark ready",
  handOver: "Hand over",
  declineTitle: "Decline order {ref}?",
  declineBody: "We'll tell {name} and help them order elsewhere. You can't undo this.",
  declineBodyNoName: "We'll tell the customer and help them order elsewhere. You can't undo this.",
  declineReason: "Why are you declining?",
  reason_out_of_stock: "Something is out of stock",
  reason_too_busy: "Too busy right now",
  reason_closing_soon: "Closing soon",
  reason_other: "Another reason",
  declineConfirm: "Decline order",
  keepOrder: "Keep order",
  readyDeliveryTitle: "Mark order {ref} ready?",
  readyDeliveryBody: "This books a courier to collect it. Only mark it ready when it's packed.",
  readyDeliveryConfirm: "Mark ready and book courier",
  notYet: "Not yet",
  handOverTitle: "Hand over order {ref}",
  handOverBody: "Ask the customer for their 6-character pickup code.",
  pickupCode: "Pickup code",
  pickupCodeHint: "Letters and numbers, for example K7P2QX",
  pickupCodeInvalid: "Pickup codes are 6 letters and numbers, like K7P2QX.",
  handOverConfirm: "Confirm hand-over",
  cancel: "Cancel",
  // Toasts
  done_accept: "Order {ref} accepted",
  done_decline: "Order {ref} declined",
  done_ready: "Order {ref} is ready",
  done_handOver: "Order {ref} handed over",
  // Refusals
  err_INVALID_TRANSITION:
    "Someone already updated this order, by text or here. We've refreshed it, so check its status.",
  err_NOT_FOUND: "This order isn't in your store's list any more. We've refreshed the list.",
  err_FORBIDDEN: "You can't do this for your store right now. Write to {email} if that's wrong.",
  err_CONFLICT: "Pick the order to act on.",
  err_PICKUP_CODE_INCORRECT: "That pickup code doesn't match. Check it with the customer.",
  err_PICKUP_CODE_LOCKED: "Too many wrong codes by text. Hand it over here with the right code.",
  err_SESSION: "Your session ended. Sign in again.",
  err_UNAVAILABLE: "We couldn't save that. Nothing was changed. Try again.",
  err_IDEMPOTENCY_KEY_REUSED: "This order changed while we were saving. Check its status.",
  err_unsure: "We couldn't confirm that. We're checking the order; try again if it hasn't moved.",
  // Statuses as a store reads them
  status_CONFIRMED: "New",
  status_ACCEPTED: "Accepted",
  status_PREPARING: "Preparing",
  status_READY: "Waiting for courier",
  status_COURIER_ASSIGNED: "Courier on the way",
  status_READY_FOR_PICKUP: "Ready for pickup",
  status_PICKED_UP: "With the courier",
  status_DELIVERED: "Delivered",
  status_COLLECTED: "Picked up",
  status_COMPLETED: "Completed",
  status_DECLINED: "Declined",
  status_AUTO_CANCELLED: "Not accepted in time",
  status_CANCELLED: "Cancelled",
  status_DELIVERY_FAILED: "Delivery failed",
  status_UNCLAIMED: "Not picked up",
  via_portal: "in the dashboard",
  via_sms: "by text",
  via_rcs: "by text",
  via_whatsapp: "on WhatsApp",
  via_system: "automatically",
  via_link: "by link",
};

type OrdersText = typeof en;

const fr: OrdersText = {
  title: "Commandes",
  lead: "Les nouvelles commandes arrivent ici et par texto. Ce que vous faites d'un côté s'affiche de l'autre.",
  tabsLabel: "État des commandes",
  tab_new: "Nouvelles",
  tab_progress: "En cours",
  tab_ready: "Prêtes",
  tab_done: "Terminées",
  loading: "Chargement des commandes",
  listLabel: "Commandes",
  empty_new_title: "Aucune nouvelle commande pour l'instant",
  empty_new_body: "Quand un client commande, elle s'affiche ici et Dovo vous texte aussi.",
  empty_progress_title: "Rien en préparation",
  empty_progress_body: "Les commandes acceptées restent ici jusqu'à ce qu'elles soient prêtes.",
  empty_ready_title: "Rien en attente",
  empty_ready_body: "Les commandes prêtes pour un livreur ou un client attendent ici.",
  empty_done_title: "Aucune commande terminée",
  empty_done_body: "Les commandes remises, livrées et annulées sont gardées ici.",
  failedTitle: "Impossible de charger vos commandes",
  failedBody: "Rien n'a changé. Réessayez dans un instant.",
  tryAgain: "Réessayer",
  stale: "Voici les dernières commandes chargées. Nous réessayons.",
  readOnly: `Votre commerce ne peut pas agir pour le moment${NBSP}: les commandes sont en lecture seule. Écrivez à {email} pour de l'aide.`,
  customer: "Client",
  pickup: "Cueillette",
  delivery: "Livraison",
  itemCount: "{count} articles",
  itemCountOne: "1 article",
  acceptWithin: "{minutes} min pour accepter",
  timeUp: "Temps écoulé",
  countSuffix: "commandes",
  statsLabel: "Aujourd’hui",
  statOrders: "Commandes aujourd’hui",
  statItems: "Articles",
  statSales: "Ventes",
  statSalesHint: "avant taxes",
  colOrder: "Commande",
  colStatus: "État",
  colCustomer: "Client",
  colFulfilment: "Cueillette ou livraison",
  colItems: "Articles",
  colTotal: "Total",
  back: "Retour aux commandes",
  moreActions: "Autres actions",
  qtyLabel: "quantité {qty}",
  chooseReason: "Choisissez une raison.",
  more: "Les 50 commandes en cours les plus récentes.",
  placedAt: "Passée",
  readyAtLabel: "Prête",
  subtotal: "Sous-total des articles",
  subtotalNote: "Avant les taxes et les frais de Hey Dovo.",
  items: "Articles",
  details: "Détails",
  fulfilment: "Cueillette ou livraison",
  lastAction: "Dernière mise à jour",
  lastActionLine: "{status} · {via}",
  close: "Fermer",
  orderTitle: "Commande {ref}",
  courierNote: "Un livreur vient chercher cette commande. Son état se met à jour ici.",
  doneNote: "Cette commande est terminée. Rien d'autre à faire.",
  accept: "Accepter",
  decline: "Refuser",
  ready: "Marquer comme prête",
  handOver: "Remettre",
  declineTitle: `Refuser la commande {ref}${NBSP}?`,
  declineBody:
    "Nous prévenons {name} et l'aidons à commander ailleurs. Vous ne pourrez pas annuler.",
  declineBodyNoName:
    "Nous prévenons le client et l'aidons à commander ailleurs. Vous ne pourrez pas annuler.",
  declineReason: `Pourquoi refusez-vous${NBSP}?`,
  reason_out_of_stock: "Un article est en rupture de stock",
  reason_too_busy: "Trop occupé en ce moment",
  reason_closing_soon: "Fermeture bientôt",
  reason_other: "Une autre raison",
  declineConfirm: "Refuser la commande",
  keepOrder: "Garder la commande",
  readyDeliveryTitle: `Marquer la commande {ref} comme prête${NBSP}?`,
  readyDeliveryBody:
    "Un livreur est alors réservé pour la récupérer. Marquez-la prête seulement une fois emballée.",
  readyDeliveryConfirm: "Marquer prête et réserver le livreur",
  notYet: "Pas encore",
  handOverTitle: "Remettre la commande {ref}",
  handOverBody: "Demandez au client son code de cueillette à 6 caractères.",
  pickupCode: "Code de cueillette",
  pickupCodeHint: "Lettres et chiffres, par exemple K7P2QX",
  pickupCodeInvalid: "Les codes de cueillette ont 6 lettres et chiffres, comme K7P2QX.",
  handOverConfirm: "Confirmer la remise",
  cancel: "Annuler",
  done_accept: "Commande {ref} acceptée",
  done_decline: "Commande {ref} refusée",
  done_ready: "Commande {ref} prête",
  done_handOver: "Commande {ref} remise",
  err_INVALID_TRANSITION:
    "Quelqu'un a déjà mis à jour cette commande, par texto ou ici. Nous l'avons actualisée, vérifiez son état.",
  err_NOT_FOUND:
    "Cette commande n'est plus dans la liste de votre commerce. Nous avons actualisé la liste.",
  err_FORBIDDEN:
    "Vous ne pouvez pas faire cela pour votre commerce pour le moment. Écrivez à {email} si c'est une erreur.",
  err_CONFLICT: "Choisissez la commande à traiter.",
  err_PICKUP_CODE_INCORRECT: "Ce code de cueillette ne correspond pas. Vérifiez-le avec le client.",
  err_PICKUP_CODE_LOCKED: "Trop de codes erronés par texto. Remettez-la ici avec le bon code.",
  err_SESSION: "Votre session a pris fin. Reconnectez-vous.",
  err_UNAVAILABLE: "Impossible d'enregistrer. Rien n'a changé. Réessayez.",
  err_IDEMPOTENCY_KEY_REUSED:
    "Cette commande a changé pendant l'enregistrement. Vérifiez son état.",
  err_unsure:
    "Impossible de le confirmer. Nous vérifions la commande ; réessayez si elle n'a pas bougé.",
  status_CONFIRMED: "Nouvelle",
  status_ACCEPTED: "Acceptée",
  status_PREPARING: "En préparation",
  status_READY: "En attente du livreur",
  status_COURIER_ASSIGNED: "Livreur en route",
  status_READY_FOR_PICKUP: "Prête pour la cueillette",
  status_PICKED_UP: "Avec le livreur",
  status_DELIVERED: "Livrée",
  status_COLLECTED: "Récupérée",
  status_COMPLETED: "Terminée",
  status_DECLINED: "Refusée",
  status_AUTO_CANCELLED: "Non acceptée à temps",
  status_CANCELLED: "Annulée",
  status_DELIVERY_FAILED: "Livraison échouée",
  status_UNCLAIMED: "Non récupérée",
  via_portal: "dans le tableau de bord",
  via_sms: "par texto",
  via_rcs: "par texto",
  via_whatsapp: "sur WhatsApp",
  via_system: "automatiquement",
  via_link: "par lien",
};

export const ORDERS_TEXT: Readonly<Record<Lang, OrdersText>> = { en, fr };

export function orderStatusText(lang: Lang, status: OrderStatus): string {
  const key = `status_${status}`;
  return Object.hasOwn(ORDERS_TEXT[lang], key)
    ? ORDERS_TEXT[lang][key as keyof OrdersText]
    : status;
}

export function viaText(lang: Lang, via: Via): string {
  return ORDERS_TEXT[lang][`via_${via}`];
}

const ERROR_CODES = [
  "INVALID_TRANSITION",
  "NOT_FOUND",
  "FORBIDDEN",
  "CONFLICT",
  "PICKUP_CODE_INCORRECT",
  "PICKUP_CODE_LOCKED",
  "IDEMPOTENCY_KEY_REUSED",
] as const;

/** What the page says when an action is refused; anything unknown is "nothing was changed". */
export function orderErrorText(lang: Lang, code: string): string {
  const t = ORDERS_TEXT[lang];
  const known = (ERROR_CODES as readonly string[]).includes(code);
  const text = known ? t[`err_${code as (typeof ERROR_CODES)[number]}`] : t.err_UNAVAILABLE;
  return fill(text, { email: SUPPORT_EMAIL });
}

/** "3 items". */
export function itemCount(lang: Lang, order: VendorOrder): string {
  const t = ORDERS_TEXT[lang];
  const count = order.items.reduce((sum, i) => sum + i.qty, 0);
  return count === 1 ? t.itemCountOne : fill(t.itemCount, { count: String(count) });
}
