/**
 * The Orders page's logic (D-198): order-booking `listVendorOrders`' rows read field by field (so
 * the page never pulls zod into the browser), the tabs, the actions each state allows, and what each
 * action sends. The gateway adds the verified actor; the page never sends a vendor, a location or a
 * role (packages/contracts `supplied`), and the service enforces every rule again.
 */

import type { Lang } from "./i18n";
import type { VendorStatus } from "./vendor";

export const ORDER_STATUSES = [
  "DRAFT",
  "SUMMARY_SHOWN",
  "AWAITING_PAYMENT",
  "CONFIRMED",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "COURIER_ASSIGNED",
  "PICKED_UP",
  "DELIVERED",
  "READY_FOR_PICKUP",
  "COLLECTED",
  "COMPLETED",
  "EXPIRED",
  "FAILED",
  "DECLINED",
  "AUTO_CANCELLED",
  "CANCELLED",
  "DELIVERY_FAILED",
  "UNCLAIMED",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

/** What the store still has to do or hand over: the inbox's call (at most 10, the contract's cap). */
export const ACTIVE_STATUSES = [
  "CONFIRMED",
  "ACCEPTED",
  "PREPARING",
  "READY",
  "COURIER_ASSIGNED",
  "READY_FOR_PICKUP",
] as const satisfies readonly OrderStatus[];
/** Gone from the store: handed to the courier or the customer, or ended. */
export const DONE_STATUSES = [
  "PICKED_UP",
  "DELIVERED",
  "COLLECTED",
  "COMPLETED",
  "DECLINED",
  "AUTO_CANCELLED",
  "CANCELLED",
  "DELIVERY_FAILED",
  "UNCLAIMED",
] as const satisfies readonly OrderStatus[];

export type Tab = "new" | "progress" | "ready" | "done";
export const TABS: readonly Tab[] = ["new", "progress", "ready", "done"];

const VIAS = ["portal", "sms", "rcs", "whatsapp", "system", "link"] as const;
export type Via = (typeof VIAS)[number];

export interface OrderItem {
  qty: number;
  name: string;
}

export interface VendorOrder {
  orderId: string;
  ref: string;
  status: OrderStatus;
  fulfilment: "pickup" | "delivery";
  /** The customer's first name only (AUTH.md §7), when the service sends one. */
  firstName: string | undefined;
  items: OrderItem[];
  /** The items before tax, in integer cents. */
  subtotalCents: number;
  createdAt: string;
  acceptDeadline: string | undefined;
  readyAt: string | undefined;
  lastAction: { status: OrderStatus; via: Via; at: string; byName: string | undefined } | undefined;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const isStatus = (v: unknown): v is OrderStatus => ORDER_STATUSES.includes(v as OrderStatus);
const isIso = (v: unknown): v is string => typeof v === "string" && !Number.isNaN(Date.parse(v));
const optIso = (v: unknown): string | undefined => (isIso(v) ? v : undefined);
const REF = /^[DP]\d{4,6}$/;
/**
 * A first name never reads as a phone number (AUTH.md §7): packages/contracts
 * `looksLikePhoneNumber`, mirrored so the page pulls no zod into the browser, and at most 60
 * characters.
 */
const PHONE_RUN = /\+?(?:\d[\s()-]*){7,}/;
const PHONE_DOTTED = /\d{3}\.\d{3}\.\d{4}/;
const firstNameOf = (v: unknown): string | undefined =>
  typeof v === "string" &&
  v.trim() !== "" &&
  v.length <= 60 &&
  !PHONE_RUN.test(v) &&
  !PHONE_DOTTED.test(v)
    ? v
    : undefined;

/** One row of `itemsSummary`: "2 × Palm oil 1L, 1 × Puna yam" (order-booking's own format). */
export function splitItems(summary: string): OrderItem[] {
  const items: OrderItem[] = [];
  for (const part of summary.split(", ")) {
    const at = part.indexOf(" × ");
    const qty = at > 0 ? Number(part.slice(0, at)) : Number.NaN;
    if (Number.isInteger(qty) && qty > 0) {
      items.push({ qty, name: part.slice(at + 3) });
    } else if (items.length > 0) {
      // A comma inside a name: it belongs to the item before.
      const last = items[items.length - 1];
      if (last !== undefined) last.name = `${last.name}, ${part}`;
    } else {
      items.push({ qty: 1, name: part });
    }
  }
  return items;
}

function readRow(row: unknown): VendorOrder | undefined {
  if (!isRecord(row)) return undefined;
  const { orderId, ref, status, fulfilment, itemsSummary, itemsSubtotalCents, createdAt } = row;
  if (typeof orderId !== "string" || orderId === "") return undefined;
  if (typeof ref !== "string" || !REF.test(ref)) return undefined;
  if (!isStatus(status)) return undefined;
  if (fulfilment !== "pickup" && fulfilment !== "delivery") return undefined;
  if (typeof itemsSummary !== "string") return undefined;
  if (!Number.isSafeInteger(itemsSubtotalCents) || (itemsSubtotalCents as number) < 0) {
    return undefined;
  }
  if (!isIso(createdAt)) return undefined;
  const name = row["customerFirstName"];
  const last = row["lastAction"];
  const lastAction =
    isRecord(last) &&
    isStatus(last["status"]) &&
    VIAS.includes(last["via"] as Via) &&
    isIso(last["at"])
      ? {
          status: last["status"],
          via: last["via"] as Via,
          at: last["at"],
          byName: typeof last["byName"] === "string" ? last["byName"] : undefined,
        }
      : undefined;
  return {
    orderId,
    ref,
    status,
    fulfilment,
    firstName: firstNameOf(name),
    items: splitItems(itemsSummary),
    subtotalCents: itemsSubtotalCents as number,
    createdAt,
    acceptDeadline: optIso(row["acceptDeadline"]),
    readyAt: optIso(row["readyAt"]),
    lastAction,
  };
}

/** A page of orders; a row it cannot read is left out, never shown half-read. */
export function readOrders(
  answer: unknown,
): { items: VendorOrder[]; nextCursor: string | undefined } | undefined {
  if (!isRecord(answer) || !Array.isArray(answer["items"])) return undefined;
  const items = (answer["items"] as unknown[])
    .map(readRow)
    .filter((o): o is VendorOrder => o !== undefined);
  const cursor = answer["nextCursor"];
  return { items, nextCursor: typeof cursor === "string" ? cursor : undefined };
}

export function tabOf(status: OrderStatus): Tab | undefined {
  if (status === "CONFIRMED") return "new";
  if (status === "ACCEPTED" || status === "PREPARING") return "progress";
  if (status === "READY" || status === "COURIER_ASSIGNED" || status === "READY_FOR_PICKUP") {
    return "ready";
  }
  return (DONE_STATUSES as readonly OrderStatus[]).includes(status) ? "done" : undefined;
}

/** Every vendor write needs an approved store (D-040, D-047); paused and closed read only. */
export const canAct = (status: VendorStatus): boolean => status === "approved";

export type Action = "accept" | "decline" | "ready" | "handOver";

/**
 * The actions the contracts route for this state, the main one first (docs/design/VENDOR_PORTAL.md
 * "Every text command has a dashboard action"). A courier's leg has none: the courier moves it.
 * No substitution yet: the list's rows carry no product ids (docs/PENDING.md). ACCEPTED offers
 * nothing: `markReady` takes PREPARING only, and `accept` passes ACCEPTED in the same transaction.
 */
export function actionsFor(order: VendorOrder, allowed: boolean): Action[] {
  if (!allowed) return [];
  switch (order.status) {
    case "CONFIRMED":
      return ["accept", "decline"];
    case "PREPARING":
      return ["ready"];
    case "READY_FOR_PICKUP":
      return ["handOver"];
    default:
      return [];
  }
}

const PATHS: Readonly<Record<Action, string>> = {
  accept: "/api/order-booking-service/accept",
  decline: "/api/order-booking-service/decline",
  ready: "/api/order-booking-service/markReady",
  handOver: "/api/order-booking-service/verifyPickupCode",
};
export const actionPath = (action: Action): string => PATHS[action];

export const DECLINE_REASONS = ["out_of_stock", "too_busy", "closing_soon", "other"] as const;
export type DeclineReason = (typeof DECLINE_REASONS)[number];

/** The body the page sends: the order and the key; the gateway adds the actor. */
export function actionBody(
  action: Action,
  ref: string,
  idempotencyKey: string,
  extra: { reason?: DeclineReason; pickupCode?: string } = {},
): Record<string, string> {
  if (action === "decline") return { ref, reason: extra.reason ?? "other", idempotencyKey };
  if (action === "handOver") return { ref, pickupCode: extra.pickupCode ?? "", idempotencyKey };
  return { ref, idempotencyKey };
}

/**
 * Where an action's idempotency key is kept: one per request body, so a retry after an unsure
 * failure sends the same key, and a decline with another reason gets a new one (the service
 * refuses a key reused for a different body).
 */
export function actionSlot(
  action: Action,
  ref: string,
  extra: { reason?: DeclineReason } = {},
): string {
  return action === "decline" ? `decline:${ref}:${extra.reason ?? ""}` : `${action}:${ref}`;
}

export interface AfterRefusal {
  /** The request may have landed: keep the key, so a retry is the same request. */
  keepKey: boolean;
  /** Read the list again (the order may have moved). */
  refresh: boolean;
  /** Close the dialog: the action no longer applies. */
  close: boolean;
  /** Say "we couldn't confirm that", never "nothing was changed". */
  unsure: boolean;
}

/** Codes that mean the order moved on or left this store's list: the action no longer applies. */
const MOVED_ON = new Set(["INVALID_TRANSITION", "NOT_FOUND", "IDEMPOTENCY_KEY_REUSED"]);

/** What the page does after an action that did not succeed (401 is handled before this). */
export function afterRefusal(status: number, code: string | undefined): AfterRefusal {
  if (status === 0 || status >= 500) {
    return { keepKey: true, refresh: true, close: false, unsure: true };
  }
  const moved = code !== undefined && MOVED_ON.has(code);
  return { keepKey: false, refresh: moved, close: moved, unsure: false };
}

/** packages/contracts PickupCode: 6 of the code alphabet, at least one letter and one digit. */
const PICKUP_CODE = /^(?=.*[A-Z])(?=.*[2-9])[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{6}$/;
const SPACING = /[\s-]+/g;

/** The code as read at the counter: lower case, spaces and dashes forgiven. */
export function pickupCodeOf(input: string): string | undefined {
  const code = input.replace(SPACING, "").toUpperCase();
  return PICKUP_CODE.test(code) ? code : undefined;
}

/** Integer cents as Canadian dollars, in the page's language. */
export function money(cents: number, lang: Lang): string {
  return new Intl.NumberFormat(lang === "fr" ? "fr-CA" : "en-CA", {
    style: "currency",
    currency: "CAD",
  }).format(cents === 0 ? 0 : cents / 100);
}

/** Whole minutes left before the accept deadline, rounded up; 0 once past. */
export function minutesLeft(deadline: string, now: number): number {
  return Math.max(0, Math.ceil((Date.parse(deadline) - now) / 60_000));
}

/** New orders with the least time to accept first (the countdown, VENDOR_PORTAL.md), then newest. */
export function sortOrders(orders: readonly VendorOrder[]): VendorOrder[] {
  const due = (o: VendorOrder): number =>
    o.status === "CONFIRMED" && o.acceptDeadline !== undefined
      ? Date.parse(o.acceptDeadline)
      : Number.POSITIVE_INFINITY;
  return [...orders].sort(
    (a, b) => due(a) - due(b) || Date.parse(b.createdAt) - Date.parse(a.createdAt),
  );
}

/** Ended without a sale: left out of the day's totals. */
const NO_SALE: ReadonlySet<OrderStatus> = new Set([
  "DECLINED",
  "AUTO_CANCELLED",
  "CANCELLED",
  "UNCLAIMED",
  "EXPIRED",
  "FAILED",
]);

/**
 * The strip above the list (Shopify admin's totals): today's orders, their items and their items
 * subtotal in cents, today being the device's own day. Counted from the orders the page loaded.
 */
export function todayStats(
  orders: readonly VendorOrder[],
  now: number,
): { orders: number; items: number; salesCents: number } {
  const day = new Date(now).toDateString();
  let count = 0;
  let items = 0;
  let salesCents = 0;
  for (const o of orders) {
    if (NO_SALE.has(o.status) || new Date(o.createdAt).toDateString() !== day) continue;
    count += 1;
    items += o.items.reduce((sum, i) => sum + i.qty, 0);
    salesCents += o.subtotalCents;
  }
  return { orders: count, items, salesCents };
}

/** The statuses that may read their orders (listVendorOrders' `approved_or_inactive`, D-047). */
const READS_ORDERS: readonly VendorStatus[] = ["approved", "paused", "closed"];

/**
 * The Orders page's feature flag (D-198), a public build value: off until order-booking exports the
 * `VendorPortalApi` the gateway binds and an owner's orders reach them (docs/PENDING.md). Off, the
 * menu item and Home's card stay as before and the page says it is not open yet.
 */
export const ORDERS_ENABLED = process.env["NEXT_PUBLIC_VP_ORDERS_ENABLED"] === "true";

/**
 * Where the Orders menu item goes: the page, for a store or kitchen whose orders the contract lets
 * it read; undefined keeps the item disabled (flag off, before approval, Jobs and Calendar niches).
 * With no niche known on this device, a product store is a store (vendor-service `kind`).
 */
export function ordersHref(
  lang: Lang,
  store: { status: VendorStatus | undefined; menu: string | undefined; kind?: string | undefined },
  enabled: boolean = ORDERS_ENABLED,
): string | undefined {
  const { status, menu, kind } = store;
  const orders = menu === "navOrders" || (menu === undefined && kind === "product");
  if (!enabled || !orders || status === undefined || !READS_ORDERS.includes(status)) {
    return undefined;
  }
  return `/${lang}/orders`;
}
