import type { Envelope } from "@heydovo/contracts";

import { paged } from "./alerts";
import { openOverCap, overCapCancel } from "./courier";
import { remoteCode, SYSTEM } from "./deps";
import type { Deps } from "./deps";
import { noCourierCancel, offeredAt, openOffer } from "./no-courier";
import { withOrder } from "./orders";
import { refuse } from "./refuse";
import { settle } from "./settle";
import type { OrderRow } from "./store";

/**
 * An opt-out word while a choice waits for the customer's answer (D-112, the owner: any opt-out word)
 * cancels that order as their own "cancel" would: the over-cap choice, and the no-courier offer
 * while NO_COURIER_OFFER_ENABLED is on. Nothing else of theirs is touched.
 *
 * The event carries the number and orders carry the customer, so the number of each customer with an
 * open choice (a few at any time) is read from user-service, compared here and kept nowhere.
 */
export async function optedOut(
  deps: Deps,
  { phoneE164 }: { phoneE164: string },
  event: Envelope,
): Promise<void> {
  // messaging-gateway names the channel (`via`) of a word the customer sent. Without one, a provider
  // refused our own text because of an earlier STOP: the customer answered nothing now, and may not
  // know of the choice, so its no-reply rule decides.
  if (event.actor.via === undefined) return;
  const { correlationId } = event;
  const { overCapReplyMinutes } = await deps.settings();
  const saidAt = Date.parse(event.occurredAt);
  /** An open choice, unless it opened after the word was sent (an event that came late). */
  const answers = (order: OrderRow): boolean => {
    const offer = openOffer(deps, order);
    if (offer !== undefined) return saidAt >= offeredAt(offer);
    const choice = openOverCap(order);
    if (choice === undefined) return false;
    return saidAt >= choice.replyBy.getTime() - overCapReplyMinutes * 60_000;
  };
  const open = new Map<string, string[]>();
  for await (const order of paged((n, after) =>
    deps.store.tx(SYSTEM, (tx) => tx.openOrders(n, after)),
  )) {
    if (answers(order)) open.set(order.userId, [...(open.get(order.userId) ?? []), order.id]);
  }
  let unknown = false;
  for (const [userId, orderIds] of open) {
    let theirs: string;
    try {
      const contact = await deps.clients.users.getCourierContact({ userId }, { correlationId });
      theirs = contact.phoneE164;
    } catch (error) {
      // NOT_FOUND: closed, or no number. Anything else may pass: the queue sends the event again.
      if (remoteCode(error) !== "NOT_FOUND") unknown = true;
      continue;
    }
    if (theirs !== phoneE164) continue;
    for (const orderId of orderIds) {
      const actor = { kind: "user", userId } as const;
      const ended = await withOrder(deps, actor, orderId, async (tx, order) => {
        if (!answers(order)) return false; // answered, booked or ended meanwhile
        if (openOffer(deps, order) === undefined) {
          await overCapCancel(tx, deps, order, "user", correlationId);
        } else await noCourierCancel(tx, deps, order, "user", correlationId);
        return true;
      });
      if (ended) await settle(deps, orderId, correlationId);
    }
    return; // a number is one customer's
  }
  if (unknown) throw refuse("UNAVAILABLE");
}
