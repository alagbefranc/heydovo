import { orderBookingEvents } from "@heydovo/contracts";
import type { Address, OrderDraft, orderBookingMethods } from "@heydovo/contracts";
import type { z } from "zod";

import { claimKey, emit, keyed, recordKey, remoteCode, Replay, SYSTEM, transition } from "./deps";
import type { Deps, EnvelopeActor, Key, Mover, SavedCard } from "./deps";
import { linkKey, MINT_TIMEOUT_MS, underLease } from "./lease";
import { uuidv7 } from "./lib/ids";
import {
  cancelRefund,
  cardShare,
  feeShown,
  paymentPlan,
  priceOrder,
  quoteAtConfirmation,
} from "./money";
import { cancelBooking, LateCancel } from "./bookings";
import { finalTotals } from "./final";
import { everythingBack, noCourierCancel, openOffer } from "./no-courier";
import { refuse } from "./refuse";
import { captureAll, giveBack, giveBackExtra, settle, splitsOf } from "./settle";
import type { Actor, BookingRow, LineRow, OrderRow, Settlement, Tx } from "./store";
import { sha256Hex, summaryHash } from "./summary";

/**
 * Product orders from draft to payment, the customer's status read and cancellation
 * (docs/ALGORITHMS.md §3, §4, §5, §12, §19 steps 1 and 2). The agent and Meta Muse call these.
 */

type M = typeof orderBookingMethods;
type In<K extends keyof M> = z.output<M[K]["input"]>;
type Draft = z.input<typeof OrderDraft>;

const MINUTE = 60_000;

/**
 * Runs `work` on the locked order and saves it; NOT_FOUND when absent (or not `userId`'s). With a
 * `key`, the keyed call's claim comes first in the transaction (`claimKey`; `work` records its
 * answer); with an `eventId`, the event is recorded first, and one handled before is `Replay`ed.
 */
export async function withOrder<T>(
  deps: Deps,
  actor: Actor,
  orderId: string,
  work: (tx: Tx, order: OrderRow) => T | Promise<T>,
  options: { userId?: string; key?: Key | undefined; eventId?: string } = {},
): Promise<T> {
  return deps.store.tx(
    actor,
    async (tx) => {
      if (options.key !== undefined) await claimKey(tx, options.key);
      // One change per delivery records its id: a second `withOrder` with the same id in one
      // delivery would read as a duplicate (no handler does that).
      if (options.eventId !== undefined && !(await tx.recordEvent(options.eventId))) {
        throw new Replay(undefined);
      }
      const order = await tx.order(orderId, true);
      if (
        order === undefined ||
        (options.userId !== undefined && order.userId !== options.userId)
      ) {
        throw refuse("NOT_FOUND");
      }
      const result = await work(tx, order);
      await tx.saveOrder(order);
      return result;
    },
    "write",
  );
}

/** A remote refusal mapped onto this method's own codes; anything else is rethrown (UNAVAILABLE). */
export function mapRemote(error: unknown, map: Record<string, string>): never {
  const code = remoteCode(error);
  const mine = code === undefined || !Object.hasOwn(map, code) ? undefined : map[code];
  if (mine !== undefined) throw refuse(mine as never);
  throw error;
}

interface Priced {
  vendorName: string;
  locationId: string;
  province: string;
  pickupAddress: Address;
  commissionBps: number;
  lines: LineRow[];
  dropoff?: Address | undefined;
  quote?: { quoteId: string; feeCents: number; expiresAt: Date; etaAt: Date } | undefined;
  totals: OrderRow["totals"];
  deliveryFeeTaxCents: number;
  paymentPlan: OrderRow["paymentPlan"];
  savedCard?: SavedCard | undefined;
  summaryHash: string;
}

/**
 * Builds a draft's summary from live data (§3, §4, §19 step 1): the vendor and its store, live
 * prices and stock, a fresh courier quote for delivery, the tax rates, the spend allowance after a
 * PIN reset (§7) and the Vault, so the summary already shows how it will be paid.
 */
async function price(
  deps: Deps,
  correlationId: string,
  input: {
    userId: string;
    vendorId: string;
    locationId?: string | undefined;
    items: { productId: string; qty: number }[];
    fulfilment: "delivery" | "pickup";
    addressId?: string | undefined;
    /** false: the courier quote is still valid, so none is asked (§19 step 2). */
    requote?: boolean;
  },
): Promise<Priced> {
  const call = { correlationId };
  const settings = await deps.settings();
  const vendor = await deps.clients.vendors
    .getVendor({ vendorId: input.vendorId }, call)
    .catch((error: unknown) => mapRemote(error, { NOT_FOUND: "VENDOR_CLOSED" }));
  if (vendor.status !== "approved" || vendor.kind !== "product") throw refuse("VENDOR_CLOSED");

  const ids = [...new Set(input.items.map((i) => i.productId))];
  const { items: live } = await deps.clients.catalogue.getProducts({ ids }, call);
  const locationId = input.locationId ?? live[0]?.locationId;
  const location = vendor.locations.find((l) => l.locationId === locationId);
  if (location === undefined || location.paused) throw refuse("VENDOR_CLOSED");
  if (input.fulfilment === "pickup" ? !location.pickupEnabled : !location.deliveryEnabled) {
    throw refuse("NOT_SERVED");
  }
  const lines: LineRow[] = input.items.map((item) => {
    const product = live.find((p) => p.productId === item.productId);
    if (
      product?.vendorId !== vendor.vendorId ||
      product.locationId !== location.locationId ||
      !product.active ||
      !product.inStock ||
      (product.stockQty !== undefined && product.stockQty < item.qty)
    ) {
      throw refuse("OUT_OF_STOCK");
    }
    return {
      id: uuidv7(deps.now()),
      productId: product.productId,
      name: product.name,
      qty: item.qty,
      unitPriceCents: product.priceCents,
      taxCategory: product.taxCategory,
      taxCents: 0,
      status: "ok",
    };
  });
  const subtotal = lines.reduce((sum, l) => sum + l.unitPriceCents * l.qty, 0);

  let dropoff: Address | undefined;
  let quote: Priced["quote"];
  if (input.fulfilment === "delivery") {
    // Only the address chosen for the order (D-133). user-service's NOT_FOUND (not this customer's,
    // gone, or the customer unknown or closed) is NOT_SERVED: nothing to deliver to.
    if (input.addressId === undefined) throw refuse("NOT_SERVED");
    dropoff = await deps.clients.users
      .getDeliveryAddress({ userId: input.userId, addressId: input.addressId }, call)
      .catch((error: unknown) => mapRemote(error, { NOT_FOUND: "NOT_SERVED" }));
    // D-136: the courier must reach both ends, so refuse before the summary. A store with no public
    // phone delivers nothing (NOT_SERVED: Dovo offers pickup); a customer with no phone at
    // user-service (WhatsApp only, NOT_FOUND) gets PHONE_REQUIRED: Dovo asks for one or offers pickup.
    const store = await deps
      .storeContact(vendor.vendorId, location.locationId, correlationId)
      .catch((error: unknown) => mapRemote(error, { NOT_FOUND: "NOT_SERVED" }));
    if (store === undefined) throw refuse("NOT_SERVED");
    await deps.clients.users
      .getCourierContact({ userId: input.userId }, call)
      .catch((error: unknown) => mapRemote(error, { NOT_FOUND: "PHONE_REQUIRED" }));
  }
  if (input.fulfilment === "delivery" && dropoff !== undefined && input.requote !== false) {
    const { best } = await deps.clients.delivery
      .quote(
        {
          pickup: location.address,
          dropoff,
          orderValueCents: subtotal,
          readyAt: new Date(deps.now()).toISOString(),
        },
        call,
      )
      .catch((error: unknown) => mapRemote(error, { NO_COVERAGE: "NOT_SERVED" }));
    quote = {
      quoteId: best.quoteId,
      feeCents: best.feeCents,
      expiresAt: new Date(best.expiresAt),
      etaAt: new Date(best.etaAt),
    };
  }

  const rates = await deps.taxRates(location.address.province);
  const deliveryFee =
    quote === undefined ? 0 : feeShown(quote.feeCents, settings.deliveryFeeAdjustmentBps);
  for (const line of lines) {
    line.taxCents = priceOrder({
      lines: [line],
      deliveryFeeCents: 0,
      serviceFeeCents: 0,
      rates,
    }).totals.itemsTaxCents;
  }
  const { totals, deliveryFeeTaxCents } = priceOrder({
    lines,
    deliveryFeeCents: deliveryFee,
    serviceFeeCents: settings.serviceFeeCents,
    rates,
  });
  const { plan, card } = await cardPlan(deps, input.userId, totals.totalCents, correlationId);
  const commissionBps = vendor.commissionBpsOverride ?? settings.commissionBps.goods;
  const hash = await summaryHash({
    vendorId: vendor.vendorId,
    locationId: location.locationId,
    fulfilment: input.fulfilment,
    items: lines.map((l) => ({
      productId: l.productId,
      qty: l.qty,
      unitPriceCents: l.unitPriceCents,
    })),
    addressId: input.fulfilment === "delivery" ? (input.addressId ?? null) : null,
    deliveryFeeCents: totals.deliveryFeeCents,
    serviceFeeCents: totals.serviceFeeCents,
    taxCents: totals.taxCents,
    totalCents: totals.totalCents,
    paymentPlan: plan,
    savedCardId: card?.cardId,
  });
  return {
    vendorName: vendor.displayName,
    locationId: location.locationId,
    province: location.address.province,
    pickupAddress: location.address,
    commissionBps,
    lines,
    dropoff,
    quote,
    totals,
    deliveryFeeTaxCents,
    paymentPlan: plan,
    savedCard: card,
    summaryHash: hash,
  };
}

/**
 * The payment plan for an amount (D-089 item 4; §7's allowance after a PIN reset) and, for a PIN
 * plan, the Vault's default card it names (D-156). The Vault not answering is no card: the order
 * goes by payment link, which always works (logged `vault_unavailable`, never a failed draft).
 */
export async function cardPlan(
  deps: Deps,
  userId: string,
  amountCents: number,
  correlationId: string,
  options: { atYes?: boolean } = {},
): Promise<{ plan: OrderRow["paymentPlan"]; card?: SavedCard }> {
  const allowance = await deps.clients.auth
    .getSpendAllowance({ userId }, { correlationId })
    .catch((error: unknown) => mapRemote(error, { NOT_FOUND: "USER_NOT_VERIFIED" }));
  // The Vault is asked only when a card could pay: PIN payments blocked, or an amount above the
  // post-reset cap, is a payment link whatever card is saved.
  const couldPin = paymentPlan(amountCents, allowance, true).walletCents > 0;
  const card = !couldPin
    ? undefined
    : await deps.vault.defaultCard(userId, correlationId).catch((error: unknown) => {
        const code = remoteCode(error) ?? "unexpected";
        deps.logger(correlationId).warn("vault_unavailable", { code });
        // At the YES the plan is checked against the summary's: a wallet that cannot say is a
        // passing failure (try again), never a changed summary (pricing falls back to a link).
        if (options.atYes === true) throw refuse("UNAVAILABLE");
        return undefined;
      });
  const named = card === undefined ? undefined : namedCard(card);
  if (card !== undefined && named === undefined) {
    // Only Stripe's brand word (letters and underscores at the wallet), never the card's id or digits.
    deps.logger(correlationId).warn("vault_card_unnamed", { brand: card.brand.slice(0, 30) });
  }
  const plan = paymentPlan(amountCents, allowance, named !== undefined);
  return plan.walletCents > 0 && named !== undefined ? { plan, card: named } : { plan };
}

/**
 * Stripe's brand word as people say it, the same names as the approve page (apps/secure-pages
 * src/lib/vault.ts), so the summary and the page name the card alike. Only the table's own names
 * count (never an object's own property such as "constructor").
 */
const BRAND_NAMES: Readonly<Record<string, string>> = {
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
 * The saved card with its brand named, or undefined for a brand we cannot name (Stripe's
 * "unknown" or one not in the table): the summary would have to print the raw word, and it has
 * no language for a "Card" / "Carte" fallback, so that order is paid by link, which always works.
 */
function namedCard(card: SavedCard): SavedCard | undefined {
  const brand = Object.hasOwn(BRAND_NAMES, card.brand) ? BRAND_NAMES[card.brand] : undefined;
  return brand === undefined ? undefined : { ...card, brand };
}

/** The payment plan alone (an over-cap extra names no card on its summary). */
export async function planFor(
  deps: Deps,
  userId: string,
  amountCents: number,
  correlationId: string,
): Promise<OrderRow["paymentPlan"]> {
  return (await cardPlan(deps, userId, amountCents, correlationId)).plan;
}

function applyPriced(order: OrderRow, priced: Priced, now: number): void {
  Object.assign(order, {
    vendorName: priced.vendorName,
    locationId: priced.locationId,
    province: priced.province,
    pickupAddress: priced.pickupAddress,
    commissionBps: priced.commissionBps,
    lines: priced.lines,
    dropoff: priced.dropoff,
    quoteId: priced.quote?.quoteId,
    quoteFeeCents: priced.quote?.feeCents,
    quoteExpiresAt: priced.quote?.expiresAt,
    etaAt: priced.quote?.etaAt,
    totals: priced.totals,
    deliveryFeeTaxCents: priced.deliveryFeeTaxCents,
    paymentPlan: priced.paymentPlan,
    savedCard: priced.savedCard,
    summaryHash: priced.summaryHash,
    summaryShownAt: new Date(now),
    updatedAt: new Date(now),
  });
}

export async function draftOf(deps: Deps, order: OrderRow): Promise<Draft> {
  const settings = await deps.settings();
  return {
    draftId: order.id,
    ref: order.ref,
    status: order.status,
    vendorId: order.vendorId,
    vendorName: order.vendorName,
    fulfilment: order.fulfilment,
    lines: order.lines
      .filter((l) => l.status !== "refunded")
      .map((l) => ({
        productId: l.productId,
        name: l.name,
        qty: l.qty,
        unitPriceCents: l.unitPriceCents,
      })),
    totals: order.totals,
    paymentPlan: order.paymentPlan,
    // The card a PIN plan names, for "Pay with Visa •••• 4242" (D-134, D-156): brand and last 4.
    ...(order.paymentPlan.walletCents > 0 && order.savedCard !== undefined
      ? { savedCard: { brand: order.savedCard.brand, last4: order.savedCard.last4 } }
      : {}),
    summaryHash: order.summaryHash,
    summaryExpiresAt: new Date(
      order.summaryShownAt.getTime() + settings.summaryTtlMin * MINUTE,
    ).toISOString(),
    ...(order.etaAt === undefined ? {} : { etaAt: order.etaAt.toISOString() }),
  };
}

/**
 * Inserts the new order under a short ref no other order holds: D or P, then 4 digits (5, then 6,
 * when they run short). The insert itself says whether the ref is taken, since under the
 * customer's RLS another customer's order is not visible to a lookup.
 */
async function insertWithRef(tx: Tx, order: OrderRow): Promise<void> {
  const prefix = order.fulfilment === "delivery" ? "D" : "P";
  for (let digits = 4; digits <= 6; digits++) {
    for (let attempt = 0; attempt < 8; attempt++) {
      const n = crypto.getRandomValues(new Uint32Array(1))[0] ?? 0;
      order.ref = prefix + String(n % 10 ** digits).padStart(digits, "0");
      if (await tx.insertOrder(order)) return;
    }
  }
  throw new Error("no free order ref");
}

export const userActor = (userId: string): Actor => ({ kind: "user", userId });
const userMover: Mover = { kind: "user" };

export async function createDraft(deps: Deps, input: In<"createDraft">, correlationId: string) {
  return keyed(deps, userActor(input.userId), "createDraft", input, async (k) => {
    const priced = await price(deps, correlationId, input);
    const now = deps.now();
    return deps.store.tx(
      userActor(input.userId),
      async (tx) => {
        await claimKey(tx, k);
        const order: OrderRow = {
          id: uuidv7(now),
          ref: "",
          userId: input.userId,
          vendorId: input.vendorId,
          fulfilment: input.fulfilment,
          status: "DRAFT",
          addressId: input.fulfilment === "delivery" ? input.addressId : undefined,
          paidByLink: false,
          courierPending: false,
          pickupCodeTries: 0,
          pointsUsed: 0,
          settlements: [],
          idempotencyKey: input.idempotencyKey,
          correlationId,
          createdAt: new Date(now),
        } as unknown as OrderRow;
        applyPriced(order, priced, now);
        await insertWithRef(tx, order);
        await tx.addStatusEvent({
          refType: "order",
          refId: order.id,
          from: null,
          to: "DRAFT",
          actorKind: "user",
          at: new Date(now),
        });
        // The summary goes to the customer with this answer.
        await transition(tx, deps.now, order, "SUMMARY_SHOWN", userMover);
        await tx.saveOrder(order);
        await emit(tx, deps.now, orderBookingEvents["order.draft_created"], {
          data: {
            orderId: order.id,
            ref: order.ref,
            userId: order.userId,
            vendorId: order.vendorId,
            fulfilment: order.fulfilment,
            totals: order.totals,
          },
          actor: { kind: "user", id: order.userId },
          correlationId,
          key: `${order.id}:draft_created`,
        });
        return recordKey(tx, k, await draftOf(deps, order));
      },
      "write",
    );
  });
}

/** Re-prices an open draft (new items, address or fulfilment): a new summary replaces the old. */
async function redraft(
  deps: Deps,
  method: string,
  input: { draftId: string; idempotencyKey: string } & Record<string, unknown>,
  change: (order: OrderRow) => {
    fulfilment: "delivery" | "pickup";
    items: { productId: string; qty: number }[];
    addressId?: string | undefined;
  },
  correlationId: string,
) {
  return keyed(deps, SYSTEM, method, input, async (k) => {
    const current = await deps.store.tx(SYSTEM, (tx) => tx.order(input.draftId));
    if (current === undefined) throw refuse("NOT_FOUND");
    if (current.status !== "DRAFT" && current.status !== "SUMMARY_SHOWN") {
      throw refuse("INVALID_TRANSITION");
    }
    const next = change(current);
    const priced = await price(deps, correlationId, {
      userId: current.userId,
      vendorId: current.vendorId,
      locationId: current.locationId,
      ...next,
    });
    return withOrder(
      deps,
      SYSTEM,
      input.draftId,
      async (tx, order) => {
        if (order.status !== "DRAFT" && order.status !== "SUMMARY_SHOWN") {
          throw refuse("INVALID_TRANSITION");
        }
        order.fulfilment = next.fulfilment;
        order.addressId = next.fulfilment === "delivery" ? next.addressId : undefined;
        applyPriced(order, priced, deps.now());
        if (order.status === "DRAFT") {
          await transition(tx, deps.now, order, "SUMMARY_SHOWN", userMover);
        }
        return recordKey(tx, k, await draftOf(deps, order));
      },
      { key: k },
    );
  });
}

const itemsOf = (order: OrderRow) =>
  order.lines.map((l) => ({ productId: l.productId, qty: l.qty }));

export const updateDraft = (deps: Deps, input: In<"updateDraft">, correlationId: string) =>
  redraft(
    deps,
    "updateDraft",
    input,
    (order) => ({
      fulfilment: order.fulfilment,
      items: input.items ?? itemsOf(order),
      addressId: input.addressId ?? order.addressId,
    }),
    correlationId,
  );

/** Allowed only before the payment step (§5); the over-cap pickup is chooseOverCapOption. */
export const switchFulfilment = (
  deps: Deps,
  input: In<"switchFulfilment">,
  correlationId: string,
) =>
  redraft(
    deps,
    "switchFulfilment",
    input,
    (order) => ({
      fulfilment: input.fulfilment,
      items: itemsOf(order),
      addressId: input.addressId,
    }),
    correlationId,
  );

/** A PIN or payment link as minted: its URL carries a live bearer token, so it is never stored. */
export interface Links {
  pinLinkUrl?: string;
  payLinkUrl?: string;
  expiresAt: string;
}

/** The answer of a YES (packages/contracts `AwaitingPayment`). */
export type AwaitingPayment = {
  status: "AWAITING_PAYMENT";
  paymentPlan: OrderRow["paymentPlan"];
} & Links;

/** auth-security's refusals of a PIN link, as the confirm methods answer them. */
const PIN_REFUSALS = {
  PIN_LOCKED: "PIN_LOCKED",
  PIN_RESET_HOLD: "PIN_RESET_REQUIRED",
  ACCOUNT_FROZEN: "ACCOUNT_FROZEN",
};

/**
 * Asks for the PIN link (a saved card) or the payment link for an amount, bound to its summary.
 * The one place the request is built: a YES and a repeat of its key (D-164) send exactly the same
 * input under the same key, which auth-security and the wallet require to mint it again. A remote
 * refusal is passed on as it came; each caller maps it. One try, bounded by MINT_TIMEOUT_MS, which
 * the mint lease's length is worked out from (src/lease.ts).
 */
async function mintLinks(
  deps: Deps,
  ref: { id: string; userId: string; slotEnd?: Date },
  plan: OrderRow["paymentPlan"],
  hash: string,
  part: "order" | "delivery_extra",
  correlationId: string,
  refType: "order" | "booking",
): Promise<Links> {
  // One try, never retried inside the call (D-164 amended): a try that timed out could still land
  // after a retry was answered and re-key the link just answered. Its outcome is then unknown, and
  // the key's mint lease is held to its end (src/lease.ts).
  const call = { correlationId, retry: "never" as const, timeoutMs: MINT_TIMEOUT_MS };
  if (plan.walletCents > 0) {
    const link = await deps.clients.auth.createSecureLink(
      {
        purpose: "pin_approve",
        userId: ref.userId,
        refType,
        refId: ref.id,
        amountCents: plan.walletCents,
        summaryHash: hash,
        idempotencyKey: `${ref.id}:${part}:pin:${hash}`,
      },
      call,
    );
    return { pinLinkUrl: link.url, expiresAt: link.expiresAt };
  }
  // A booking's link without its slot's end would skip the wallet's 5-day rule: fail closed.
  if (refType === "booking" && ref.slotEnd === undefined) {
    throw new Error("a booking's payment link needs its slot end");
  }
  const link = await deps.clients.wallet.createPaymentLink(
    {
      userId: ref.userId,
      refType,
      refId: ref.id,
      amountCents: plan.linkCents,
      part,
      // D-152: the wallet binds it into the `pay_link` link, so the pay page shows this summary.
      summaryHash: hash,
      // D-152 (amended): a booking's slot end, for the wallet's 5-day rule; never on an order.
      ...(refType === "booking" && ref.slotEnd !== undefined
        ? { slotEndsAt: ref.slotEnd.toISOString() }
        : {}),
      idempotencyKey: `${ref.id}:${part}:link:${hash}`,
    },
    call,
  );
  return { payLinkUrl: link.url, expiresAt: link.expiresAt };
}

/**
 * The YES's link (`mintLinks`). A link under the summary's key that can no longer be minted is
 * terminal for that key, which is fixed by the ref, part and summary: the wallet's LINK_EXPIRED
 * (D-152, amended 2026-12-05), and auth-security's IDEMPOTENCY_KEY_REUSED for the PIN link (D-164,
 * amended 2026-12-07, "Yes, same as pay links": an earlier attempt that never committed made it,
 * and it has since been voided or has expired; its URL never reached the customer, so it cannot
 * have been used). Either answers SUMMARY_CHANGED, after
 * `onLinkExpired` closed that summary, so only a new one (a new draft, so a new key) is asked for
 * again. auth-security's other PIN refusals keep their own codes.
 */
export async function paymentLinks(
  deps: Deps,
  ref: { id: string; userId: string; slotEnd?: Date },
  plan: OrderRow["paymentPlan"],
  hash: string,
  part: "order" | "delivery_extra",
  correlationId: string,
  refType: "order" | "booking" = "order",
  onLinkExpired?: () => Promise<void>,
): Promise<Links> {
  const pin = plan.walletCents > 0;
  return mintLinks(deps, ref, plan, hash, part, correlationId, refType).catch(
    async (error: unknown) => {
      if (remoteCode(error) === (pin ? "IDEMPOTENCY_KEY_REUSED" : "LINK_EXPIRED")) {
        await onLinkExpired?.();
        throw refuse("SUMMARY_CHANGED");
      }
      if (pin) return mapRemote(error, PIN_REFUSALS);
      throw error;
    },
  );
}

/**
 * A repeat of a YES's key (D-164): the same link minted again (`mintLinks`, the same input and
 * downstream key), never anything changed here. auth-security re-keys a live PIN link (a new
 * token, the same expiry) and refuses one used, voided or expired (IDEMPOTENCY_KEY_REUSED); the
 * wallet re-mints its `pay_link` or answers its Checkout URL, and says LINK_EXPIRED once auth-
 * security refuses. Either refusal means the payment has moved on: INVALID_TRANSITION, and unlike
 * a first YES nothing is expired (the summary was already answered, its link texted).
 */
async function remintLinks(
  deps: Deps,
  ref: { id: string; userId: string; slotEnd?: Date },
  plan: OrderRow["paymentPlan"],
  hash: string,
  part: "order" | "delivery_extra",
  correlationId: string,
  refType: "order" | "booking" = "order",
): Promise<Links> {
  const pin = plan.walletCents > 0;
  return mintLinks(deps, ref, plan, hash, part, correlationId, refType).catch((error: unknown) => {
    const code = remoteCode(error);
    if (code === (pin ? "IDEMPOTENCY_KEY_REUSED" : "LINK_EXPIRED")) {
      throw refuse("INVALID_TRANSITION");
    }
    if (pin) return mapRemote(error, PIN_REFUSALS);
    throw error;
  });
}

/**
 * Records a YES's answer without its link (D-164: a bearer token is never kept at rest) and answers
 * it whole to this call; a repeat mints the link again (`replayLinks`).
 */
export async function recordLinks<A extends Links>(tx: Tx, k: Key, answer: A): Promise<A> {
  const { pinLinkUrl: _pin, payLinkUrl: _pay, ...kept } = answer;
  await recordKey(tx, k, kept);
  return answer;
}

/**
 * A repeat's answer (D-164): the stored answer with the link just minted, in the same field and
 * with its expiry. Any link an older stored answer still holds is dropped, never answered (those
 * are purged by the retention, src/privacy.ts).
 */
function withLinks(stored: unknown, minted: Links): AwaitingPayment {
  const {
    pinLinkUrl: _pin,
    payLinkUrl: _pay,
    ...kept
  } = stored as AwaitingPayment & Record<string, unknown>;
  return { ...kept, ...minted };
}

/**
 * The replay of a YES (D-164; `keyed`'s `replay`): `current` reads the ref's row and answers what
 * to mint, or refuses (the payment has moved on: INVALID_TRANSITION). Nothing is written but the
 * link's mint lease (D-164 amended, src/lease.ts), held around the mint: another call minting the
 * same link meanwhile, under any confirm key, makes this one UNAVAILABLE with nothing minted.
 */
export function replayLinks(
  deps: Deps,
  correlationId: string,
  current: () => Promise<{
    ref: { id: string; userId: string; slotEnd?: Date };
    plan: OrderRow["paymentPlan"];
    hash: string;
    part: "order" | "delivery_extra";
    refType: "order" | "booking";
  }>,
): (stored: unknown, k: Key) => Promise<AwaitingPayment> {
  return async (stored, k) => {
    const { ref, plan, hash, part, refType } = await current();
    const minted = await underLease(deps, k, { link: linkKey(ref.id, part, hash) }, () =>
      remintLinks(deps, ref, plan, hash, part, correlationId, refType),
    );
    return withLinks(stored, minted);
  };
}

/**
 * The YES (§4): the hash must match the current draft, shown less than `summaryTtlMin` ago, and
 * live prices, stock, the store, the courier fee (§19 step 2) and the payment plan unchanged;
 * otherwise SUMMARY_CHANGED and the agent shows a new summary. Then the PIN or payment link.
 */
export async function requestConfirmation(
  deps: Deps,
  input: In<"requestConfirmation">,
  correlationId: string,
  door: { markedOnly?: boolean } = {},
): Promise<AwaitingPayment> {
  // A repeat (D-164): the link of the order still awaiting this summary's payment, minted again.
  const replay = replayLinks(deps, correlationId, async () => {
    const order = await deps.store.tx(SYSTEM, (tx) => tx.order(input.draftId));
    if (order === undefined) throw refuse("NOT_FOUND");
    if (
      order.status !== "AWAITING_PAYMENT" ||
      order.summaryHash !== input.summaryHash ||
      (order.paymentExpiresAt?.getTime() ?? 0) <= deps.now()
    ) {
      throw refuse("INVALID_TRANSITION");
    }
    return {
      ref: order,
      plan: order.paymentPlan,
      hash: order.summaryHash,
      part: "order",
      refType: "order",
    };
  });
  return keyed(
    deps,
    SYSTEM,
    "requestConfirmation",
    input,
    async (k) => {
      const order = await deps.store.tx(SYSTEM, (tx) => tx.order(input.draftId));
      if (order === undefined) throw refuse("NOT_FOUND");
      if (order.status !== "SUMMARY_SHOWN") throw refuse("INVALID_TRANSITION");
      const settings = await deps.settings();
      if (
        order.summaryHash !== input.summaryHash ||
        deps.now() > order.summaryShownAt.getTime() + settings.summaryTtlMin * MINUTE ||
        (door.markedOnly === true && !markedShown(order))
      ) {
        throw refuse("SUMMARY_CHANGED");
      }
      // D-129: the courier needs the customer's first name; Dovo asks for it before payment and
      // saves it to the profile, then asks again with this summary. Never invented; pickup never asks.
      if (
        order.fulfilment === "delivery" &&
        !(await hasFirstName(deps, order.userId, correlationId))
      ) {
        throw refuse("FIRST_NAME_REQUIRED");
      }
      const fresh = await price(deps, correlationId, {
        userId: order.userId,
        vendorId: order.vendorId,
        locationId: order.locationId,
        items: itemsOf(order),
        fulfilment: order.fulfilment,
        addressId: order.addressId,
        requote: (order.quoteExpiresAt?.getTime() ?? 0) <= deps.now(),
      });
      const samePrices = fresh.lines.every(
        (l, i) => l.unitPriceCents === order.lines[i]?.unitPriceCents,
      );
      let quote: { quoteId: string; feeCents: number; expiresAt: Date } | undefined;
      if (order.fulfilment === "delivery" && fresh.quote !== undefined) {
        const expired = (order.quoteExpiresAt?.getTime() ?? 0) <= deps.now();
        if (expired) {
          const { changed } = quoteAtConfirmation(
            order.totals.deliveryFeeCents,
            fresh.totals.deliveryFeeCents,
            settings,
          );
          if (changed) throw refuse("SUMMARY_CHANGED");
          quote = fresh.quote;
        }
      }
      // A PIN reset since the summary changes how it is paid, and so does a default card changed or
      // removed in the Vault (the approve page charges the card the summary named): a new summary
      // (§7, D-089 item 4, D-156).
      const { plan, card } = await cardPlan(
        deps,
        order.userId,
        order.totals.totalCents,
        correlationId,
        // A summary that named a card is checked strictly; one paid by link goes ahead whatever
        // the Vault says, as it would have when priced.
        { atYes: order.paymentPlan.walletCents > 0 },
      );
      const samePlan =
        plan.walletCents === order.paymentPlan.walletCents &&
        plan.linkCents === order.paymentPlan.linkCents &&
        card?.cardId === order.savedCard?.cardId;
      if (!samePrices || !samePlan) throw refuse("SUMMARY_CHANGED");

      // The link's mint lease (D-164 amended) from before the mint until the answer is recorded;
      // under it, the order must still be waiting for this summary's first answer.
      const lease = {
        link: linkKey(order.id, "order", order.summaryHash),
        first: async (tx: Tx) => {
          const now = await tx.order(order.id);
          if (now?.status !== "SUMMARY_SHOWN") throw refuse("INVALID_TRANSITION");
          if (now.summaryHash !== order.summaryHash) throw refuse("SUMMARY_CHANGED");
        },
      };
      return underLease(deps, k, lease, async () => {
        const links = await paymentLinks(
          deps,
          order,
          order.paymentPlan,
          order.summaryHash,
          "order",
          correlationId,
          "order",
          () =>
            withOrder(deps, SYSTEM, order.id, async (tx, locked) => {
              // Only the summary whose link it was, if nothing moved it meanwhile.
              if (locked.status === "SUMMARY_SHOWN" && locked.summaryHash === order.summaryHash) {
                await transition(
                  tx,
                  deps.now,
                  locked,
                  "EXPIRED",
                  { kind: "system" },
                  "link_expired",
                );
              }
            }),
        );
        return withOrder(
          deps,
          SYSTEM,
          order.id,
          async (tx, locked) => {
            if (
              locked.status !== "SUMMARY_SHOWN" ||
              locked.summaryHash !== input.summaryHash ||
              deps.now() > locked.summaryShownAt.getTime() + settings.summaryTtlMin * MINUTE ||
              (door.markedOnly === true && !markedShown(locked))
            ) {
              throw refuse("SUMMARY_CHANGED");
            }
            // A fresh quote within the cap keeps the fee shown (§19 step 2); its id is what is booked.
            if (quote !== undefined) {
              locked.quoteId = quote.quoteId;
              locked.quoteFeeCents = quote.feeCents;
              locked.quoteExpiresAt = quote.expiresAt;
            }
            locked.paymentExpiresAt = new Date(links.expiresAt);
            await transition(tx, deps.now, locked, "AWAITING_PAYMENT", userMover);
            await emit(tx, deps.now, orderBookingEvents["order.awaiting_payment"], {
              data: {
                orderId: locked.id,
                ref: locked.ref,
                method: locked.paymentPlan.walletCents > 0 ? "wallet" : "link",
              },
              actor: { kind: "user", id: locked.userId },
              correlationId,
              key: `${locked.id}:awaiting_payment`,
            });
            return recordLinks(tx, k, {
              status: "AWAITING_PAYMENT" as const,
              paymentPlan: locked.paymentPlan,
              ...links,
            });
          },
          { key: k },
        );
      });
    },
    replay,
  );
}

/** Whether user-service holds a first name (not blank) for the customer (D-129, D-131 item 1). */
async function hasFirstName(deps: Deps, userId: string, correlationId: string): Promise<boolean> {
  const contact = await deps.clients.users.getCourierContact({ userId }, { correlationId });
  return (contact.firstName?.trim() ?? "") !== "";
}

/**
 * Whether the agent's code marked the current summary shown (D-131 item 2): pricing sets
 * `summaryShownAt` and `updatedAt` together and a mark moves only `summaryShownAt`, always past
 * `updatedAt`; a new summary (updateDraft, switchFulfilment) sets both again, so an old mark never
 * counts for it. Its 30 minutes are the usual window on `summaryShownAt`.
 */
export const markedShown = (draft: { summaryShownAt: Date; updatedAt: Date }) =>
  draft.summaryShownAt.getTime() > draft.updatedAt.getTime();

/**
 * The agent's code sent the summary (D-128 item 2): its `summaryTtlMin` counts from now (§4), so
 * requestConfirmation's "shown less than 30 minutes ago" is checked against when it was sent. Only
 * the current summary, and only while it lives: an expired one is never brought back. An order's
 * or a trades booking's draft (D-131): the draft id says which.
 */
export async function markSummaryShown(
  deps: Deps,
  input: In<"markSummaryShown">,
  _correlationId: string,
) {
  return keyed(deps, SYSTEM, "markSummaryShown", input, async (k) => {
    const settings = await deps.settings();
    const isOrder = (await deps.store.tx(SYSTEM, (tx) => tx.order(input.draftId))) !== undefined;
    if (isOrder) {
      return withOrder(
        deps,
        SYSTEM,
        input.draftId,
        (tx, order) => recordKey(tx, k, markShown(deps, order, input.summaryHash, settings)),
        { key: k },
      );
    }
    return withBooking(
      deps,
      input.draftId,
      (tx, booking) => recordKey(tx, k, markShown(deps, booking, input.summaryHash, settings)),
      k,
    );
  });
}

/** The mark itself, on a locked draft (an order's or a booking's). */
function markShown(
  deps: Deps,
  draft: { id: string; status: string; summaryHash: string; summaryShownAt: Date; updatedAt: Date },
  summaryHash: string,
  settings: { summaryTtlMin: number },
) {
  if (draft.status !== "SUMMARY_SHOWN") throw refuse("INVALID_TRANSITION");
  // Marked only within `summaryTtlMin` of being priced (`updatedAt`: the draft's last change,
  // which a mark leaves alone), so a summary never lives more than twice that, however often
  // it is marked; and only while it lives.
  const ttl = settings.summaryTtlMin * MINUTE;
  if (
    draft.summaryHash !== summaryHash ||
    deps.now() > draft.summaryShownAt.getTime() + ttl ||
    deps.now() > draft.updatedAt.getTime() + ttl
  ) {
    throw refuse("SUMMARY_CHANGED");
  }
  // Always past `updatedAt`, so the mark is seen even within the millisecond of pricing.
  draft.summaryShownAt = new Date(Math.max(deps.now(), draft.updatedAt.getTime() + 1));
  return {
    draftId: draft.id,
    summaryHash: draft.summaryHash,
    summaryExpiresAt: new Date(draft.summaryShownAt.getTime() + ttl).toISOString(),
  };
}

/**
 * Runs `work` on the locked booking and saves it, the keyed call's claim first; NOT_FOUND when
 * absent. As system: the agent's and Meta Muse's doors act for the customer (as orders' `withOrder`).
 */
export async function withBooking<T>(
  deps: Deps,
  bookingId: string,
  work: (tx: Tx, booking: BookingRow) => T | Promise<T>,
  key?: Key,
  eventId?: string,
): Promise<T> {
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (key !== undefined) await claimKey(tx, key);
      if (eventId !== undefined && !(await tx.recordEvent(eventId))) throw new Replay(undefined);
      const booking = await tx.booking(bookingId, true);
      if (booking === undefined) throw refuse("NOT_FOUND");
      const result = await work(tx, booking);
      await tx.saveBooking(booking);
      return result;
    },
    "write",
  );
}

/** Never the pickup code, nor anything that would let someone collect the order (§16). */
export async function getStatus(
  deps: Deps,
  input: In<"getStatus">,
  _correlationId?: string,
  door: { linkOwner?: boolean } = {},
) {
  // The secure pages (D-142 item 1): the link's own order or booking, for the link's own person,
  // both from the verified link; without either nothing is shown.
  if (door.linkOwner === true && (input.refId === undefined || input.userId === undefined)) {
    throw refuse("NOT_FOUND");
  }
  return deps.store.tx(SYSTEM, async (tx) => {
    const order =
      input.refId !== undefined
        ? await tx.order(input.refId)
        : await tx.orderByRef(input.ref ?? "");
    if (order === undefined) return bookingStatus(tx, input);
    if (input.userId !== undefined && order.userId !== input.userId) throw refuse("NOT_FOUND");
    const timeline = (await tx.statusEvents("order", order.id)).slice(-40);
    return {
      refType: "order" as const,
      refId: order.id,
      ref: order.ref,
      status: order.status,
      vendorName: order.vendorName,
      fulfilment: order.fulfilment,
      lines: order.lines
        .filter((l) => l.status !== "refunded")
        .map((l) => ({
          productId: l.productId,
          name: l.name,
          qty: l.qty,
          unitPriceCents: l.unitPriceCents,
        })),
      totals: order.totals,
      ...(order.etaAt === undefined ? {} : { etaAt: order.etaAt.toISOString() }),
      ...(order.trackingUrl === undefined ? {} : { courierTrackingUrl: order.trackingUrl }),
      timeline: timeline.map((e) => ({
        status: e.to as OrderRow["status"],
        at: e.at.toISOString(),
      })),
    };
  });
}

/**
 * The short `track` link agent-orchestrator texts when the courier picks the order up (D-153), in
 * place of the courier's raw URL: only for the user's own delivery order (else NOT_FOUND), made by
 * auth-security (7 days, multi-use, read-only). Kept nowhere here and never logged. The caller's
 * key goes to auth-security, hashed into this method's own namespace there: a retry gets the same
 * link (with a new token); any failure there is UNAVAILABLE (handlers.ts).
 */
export async function getTrackLink(deps: Deps, input: In<"getTrackLink">, correlationId: string) {
  const ref = await deps.store.tx(SYSTEM, async (tx) => {
    const order = await tx.order(input.refId);
    if (order !== undefined) {
      return order.userId === input.userId && order.fulfilment === "delivery"
        ? { refType: "order" as const, userId: order.userId, refId: order.id }
        : undefined;
    }
    // A booking once paid (D-187): its tracking page shows the pro on the way and the final price.
    const booking = await tx.booking(input.refId);
    return booking?.userId === input.userId && !UNPAID_BOOKING.has(booking.status)
      ? { refType: "booking" as const, userId: booking.userId, refId: booking.id }
      : undefined;
  });
  if (ref === undefined) throw refuse("NOT_FOUND");
  const link = await deps.clients.auth.createSecureLink(
    { purpose: "track", ...ref, idempotencyKey: `track:${await sha256Hex(input.idempotencyKey)}` },
    { correlationId, retry: "same-key-once" },
  );
  return { url: link.url, expiresAt: link.expiresAt };
}

/** A booking never paid has nothing to track (D-187). */
const UNPAID_BOOKING = new Set(["DRAFT", "SUMMARY_SHOWN", "AWAITING_PAYMENT", "EXPIRED", "FAILED"]);

/** A trades booking's status (a `B` ref or a booking's id): no address, notes or photos. */
async function bookingStatus(tx: Tx, input: In<"getStatus">) {
  const booking =
    input.refId !== undefined
      ? await tx.booking(input.refId)
      : await tx.bookingByRef(input.ref ?? "");
  if (booking === undefined || (input.userId !== undefined && booking.userId !== input.userId)) {
    throw refuse("NOT_FOUND");
  }
  const events = await tx.statusEvents("booking", booking.id);
  const setOff = events.filter((e) => e.to === "ON_THE_WAY").at(-1)?.at;
  const q = booking.finalQuote;
  return {
    refType: "booking" as const,
    refId: booking.id,
    ref: booking.ref,
    status: booking.status as OrderRow["status"],
    vendorName: booking.vendorName,
    totals: booking.totals,
    // The booking pages' view (D-125 item 2; D-186 review H1).
    booking: {
      serviceName: booking.serviceName,
      slotStart: booking.slotStart.toISOString(),
      slotEnd: booking.slotEnd.toISOString(),
      emergency: booking.emergency,
      calloutFeeCents: booking.calloutFeeCents,
      ...(setOff === undefined ? {} : { setOffAt: setOff.toISOString() }),
      ...(q === undefined
        ? {}
        : {
            finalQuote: {
              totals: finalTotals(booking, q),
              approvedCents: booking.totals.totalCents,
              state: q.state,
              revision: q.revision,
            },
          }),
    },
    timeline: events
      .slice(-40)
      .map((e) => ({ status: e.to as OrderRow["status"], at: e.at.toISOString() })),
  };
}

/**
 * Cancels with the refund of §12 and records the wallet steps: a smaller hold or a refund, the
 * kept part charged with its splits, and a courier booked, or perhaps booked, cancelled. Shared by
 * `cancel`, the vendor's decline and the timeouts.
 */
export async function cancelOrder(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  options: {
    to: "CANCELLED" | "DECLINED" | "AUTO_CANCELLED" | "UNCLAIMED";
    by: Mover;
    reasonKind: "customer_cancelled" | "vendor_declined" | "auto_cancelled";
    reason: string;
    actor: EnvelopeActor;
    cancelledBy: "user" | "vendor" | "staff" | "system";
    correlationId: string;
  },
): Promise<number> {
  const refund = cancelRefund({
    status: order.status,
    totals: order.totals,
    deliveryFeeTaxCents: order.deliveryFeeTaxCents,
    courierBooked: order.deliveryId !== undefined,
  });
  if (refund === undefined) throw refuse("INVALID_TRANSITION");
  // Nothing kept (before the store accepted, or every item removed with no courier booked):
  // everything left goes back.
  const steps: Settlement[] = giveBack(
    order,
    refund.keptCents === 0 && refund.refundCents === order.totals.totalCents
      ? "all"
      : refund.refundCents,
    options.reasonKind,
    options.reason,
    "cancel",
  );
  if (refund.keptCents > 0 && (order.holdId !== undefined || order.paidByLink)) {
    // The hold (a card hold made smaller, or a link payment's hold after its refund, §6) now holds
    // only the kept part: charged to the vendor (and courier) at once.
    steps.push({
      key: `${order.id}:capture-kept`,
      kind: "capture",
      holdId: order.holdId,
      part: "order",
      splits: splitsOf(order, {
        items: true,
        service: false,
        delivery: order.deliveryId !== undefined,
      }),
    });
  }
  // The customer's money first: the courier's cancel comes last.
  steps.push(...giveBackExtra(order, options.reasonKind, options.reason));
  const courier = { key: `${order.id}:cancel-delivery`, kind: "cancel_delivery" } as const;
  if (order.deliveryId !== undefined) {
    steps.push({ ...courier, deliveryId: order.deliveryId });
  } else if (order.bookingQuoteId !== undefined) {
    // Asked for and not known to be booked: found first, then cancelled (src/settle.ts, D-239).
    steps.push({ ...courier, quoteId: order.bookingQuoteId });
  }
  await transition(tx, deps.now, order, options.to, options.by, options.reason);
  order.settlements.push(...steps);
  order.courierPending = false;
  order.bookingQuoteId = undefined;
  // The code is good only at the counter (§16; 0029 `orders_pickup_code`).
  order.pickupCodeHash = undefined;
  if (options.to === "DECLINED") {
    await emit(tx, deps.now, orderBookingEvents["order.declined"], {
      data: { orderId: order.id, ref: order.ref, vendorId: order.vendorId },
      actor: options.actor,
      correlationId: options.correlationId,
      key: `${order.id}:declined`,
    });
  } else {
    await emit(tx, deps.now, orderBookingEvents["order.cancelled"], {
      data: {
        orderId: order.id,
        ref: order.ref,
        by: options.cancelledBy,
        reason: options.reason,
        refundCents: cardShare(order, refund.refundCents),
      },
      actor: options.actor,
      correlationId: options.correlationId,
      key: `${order.id}:cancelled`,
    });
  }
  return cardShare(order, refund.refundCents);
}

/**
 * Not collected within `pickupHoldMinutes` (§5): UNCLAIMED, refunded per §12's rule after accept:
 * the prepared items are charged to the vendor's split and the rest given back (decision 11). The
 * sweep's unclaimed timeout (src/jobs.ts), and the hold deadline for a pickup the customer never
 * collected (src/deadline.ts, D-165).
 * shortcut: the one reminder (`order.unclaimed_reminder`) is not sent yet; `order.ready` already
 * tells the customer when the hold ends.
 */
export async function unclaim(tx: Tx, deps: Deps, order: OrderRow, correlationId: string) {
  await cancelOrder(tx, deps, order, {
    to: "UNCLAIMED",
    by: { kind: "system" },
    reasonKind: "auto_cancelled",
    reason: "not picked up in time",
    actor: { kind: "system" },
    cancelledBy: "system",
    correlationId,
  });
}

export async function cancel(deps: Deps, input: In<"cancel">, correlationId: string) {
  // Staff's "no courier" cancel (D-241; the contract takes the cause from staff only): never taken
  // for the ordinary cancel below, which keeps the prepared items' price from the customer.
  if (input.cause !== undefined && !deps.noCourierOffer) throw refuse("UNAVAILABLE");
  // A booking's id: its own rules (§12 trades; src/bookings.ts).
  const isBooking = await deps.store.tx(
    SYSTEM,
    async (tx) =>
      (await tx.order(input.refId)) === undefined && (await tx.booking(input.refId)) !== undefined,
  );
  if (isBooking && input.cause !== undefined) throw refuse("INVALID_TRANSITION");
  // BOOKINGS_LIFECYCLE_ENABLED off: NOT_FOUND below, as before the flag (D-173).
  if (isBooking && deps.bookingsLifecycle) {
    if (!input.confirm) return cancelBooking(deps, input, correlationId);
    try {
      return await keyed(deps, SYSTEM, "cancel", input, (k) =>
        cancelBooking(deps, input, correlationId, k),
      );
    } catch (error) {
      if (!(error instanceof LateCancel)) throw error;
      // A late cancel (D-166 item 17, D-169 item 8): nothing cancelled, nothing kept under the key
      // (D-164: a link is never stored); the `late_cancel` page's link, bound to the booking, the
      // amount kept and its summary, for the customer's PIN. A retry mints it again under the
      // caller's key hashed into this purpose's own namespace.
      const { booking, keptCents } = error;
      const link = await deps.clients.auth.createSecureLink(
        {
          purpose: "late_cancel",
          userId: booking.userId,
          refType: "booking",
          refId: booking.id,
          amountCents: keptCents,
          summaryHash: booking.summaryHash,
          idempotencyKey: `late_cancel:${await sha256Hex(input.idempotencyKey)}`,
        },
        { correlationId, retry: "same-key-once" },
      );
      return { cancelled: false, refundCents: 0, keptCents, cancelUrl: link.url };
    }
  }
  const work = async (k?: Key) => {
    const result = await withOrder(
      deps,
      SYSTEM,
      input.refId,
      async (tx, order) => {
        if (input.cause !== undefined) {
          if (openOffer(deps, order) === undefined) throw refuse("INVALID_TRANSITION");
          const all = { refundCents: everythingBack(order), keptCents: 0 };
          if (!input.confirm) return { cancelled: false, ...all };
          await noCourierCancel(tx, deps, order, "staff", correlationId);
          const done = { cancelled: true, ...all };
          return k === undefined ? done : recordKey(tx, k, done);
        }
        const refund = cancelRefund({
          status: order.status,
          totals: order.totals,
          deliveryFeeTaxCents: order.deliveryFeeTaxCents,
          courierBooked: order.deliveryId !== undefined,
        });
        if (refund === undefined) throw refuse("INVALID_TRANSITION");
        // A cancellation that costs the customer money is made on the PIN page (D-079), not by an
        // RPC from the chat: refused here until that page exists (step 14).
        if (input.by === "user" && refund.keptCents > 0 && input.confirm) {
          throw refuse("INVALID_TRANSITION");
        }
        // What the customer is told: the card's amounts (D-159), what goes back and what is kept.
        const shown = {
          refundCents: cardShare(order, refund.refundCents),
          keptCents: cardShare(order, refund.keptCents),
        };
        if (!input.confirm) return { cancelled: false, ...shown };
        await cancelOrder(tx, deps, order, {
          to: "CANCELLED",
          by: { kind: input.by === "vendor" ? "vendor" : input.by },
          reasonKind: input.by === "vendor" ? "vendor_declined" : "customer_cancelled",
          reason: input.reason,
          actor: { kind: input.by === "user" ? "user" : "system" },
          cancelledBy: input.by,
          correlationId,
        });
        const out = { cancelled: true, ...shown };
        return k === undefined ? out : recordKey(tx, k, out);
      },
      { key: k },
    );
    if (result.cancelled) await settle(deps, input.refId, correlationId);
    return result;
  };
  // A preview changes nothing and is not kept under the key.
  return input.confirm ? keyed(deps, SYSTEM, "cancel", input, work) : work();
}

/**
 * DELIVERED or COLLECTED → COMPLETED, and the charge with its splits (§5, §6). `by` is whoever's
 * transaction this is: a hand-over at the counter completes as the vendor's change, since RLS lets
 * a vendor record only its own changes (0029 `status_events_insert`).
 */
export async function complete(
  tx: Tx,
  deps: Deps,
  order: OrderRow,
  correlationId: string,
  by: Mover = { kind: "system" },
): Promise<void> {
  await transition(tx, deps.now, order, "COMPLETED", by);
  order.settlements.push(...captureAll(order));
  await emit(tx, deps.now, orderBookingEvents["order.completed"], {
    data: { orderId: order.id, ref: order.ref },
    actor: { kind: "system" },
    correlationId,
    key: `${order.id}:completed`,
  });
}
