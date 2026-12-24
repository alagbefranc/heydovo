import { ALL_EVENTS, EVENTS, render, TEMPLATES } from "@heydovo/contracts";
import type { Envelope, Locale } from "@heydovo/contracts";
import { parseEvent, stepKey } from "@heydovo/sdk";
import type { z } from "zod";

import type { Deps } from "./deps";
import { emit } from "./deps";
import { DELIVERIES, RetryBefore } from "./queue";
import type { Outcome } from "./queue";
import { pinResetEmail } from "./security-email";
import { textStaff } from "./staff-text";
import { SYSTEM } from "./store";
import type { AlertRow, PrefKind } from "./store";

/**
 * What our inbox's events do, and the timed jobs (services/notification-service/CLAUDE.md, Events).
 * Built: `order.confirmed` (the vendor's new-order alert, §17), its reminder at half the accept
 * time and what ends it (`order.accepted`, `order.declined`, `order.cancelled`), `consent.changed`
 * (the CASL marketing copy the send policy reads) and `user.closed` (§22). Every other event this
 * service consumes is parsed and acknowledged until its step builds it ("ignored").
 *
 * A queue delivers late, twice and out of order. So:
 * - whatever can reach a person has an age past which it does not ("stale"), below. What must be
 *   recorded (a consent, an erasure, the end of an order) is applied whatever its age;
 * - everything about one order runs under one lock (`order:<id>`), so an alert, its reminder and
 *   what ends them never miss each other; the texts themselves are src/staff-text.ts. A person's
 *   consent and closing take turns the same way (`user:<id>`).
 * Nothing logged names a person, a number or text.
 */

/**
 * How old an event may be and still reach a person. Every one is behind a flag that is off.
 * - The new-order alert: until the store's time to accept is over (the event's own deadline), for
 *   after it the order is cancelled and the text would ask for something impossible. An hour at
 *   most, whatever the deadline says: the longest accept time the settings allow
 *   (`acceptTimeoutMin`, packages/contracts).
 * - The reminder: the same deadline (`dueAlerts`).
 * - The ready prompt: 30 minutes after the store accepted; by then the food is made, and "tell me
 *   when it's ready" would only confuse. The owner's limit for late texts (D-158 item 4).
 * - The PIN-reset email: the same 30 minutes (src/security-email.ts).
 */
const NEW_ORDER_MAX_AGE_MS = 60 * 60_000;
const READY_PROMPT_MAX_AGE_MS = 30 * 60_000;

/**
 * An event dated in the future would pass every one of those limits. Two clocks may differ by a few
 * minutes; past this the date is wrong or forged, and by kind:
 * - what would only reach a person (`order.confirmed`, `pin.reset`) is invalid, and dead-lettered;
 * - the end of an order is recorded, for without it the reminder would still go out; its ready
 *   prompt is not sent;
 * - a closing is applied: its date is not used, and keeping a closed person's data is the worse
 *   mistake;
 * - a consent is applied, as if given now: a withdrawal must count, and a choice dated ahead must
 *   not outlast the person's next one.
 */
const MAX_AHEAD_MS = 5 * 60_000;
const fromFuture = (deps: Deps, occurredAt: string) =>
  Date.parse(occurredAt) - deps.now() > MAX_AHEAD_MS;

const RETENTION_MS = 365 * 86_400_000;
const ME = "notification-service" as const;
const MINUTE = 60_000;

const ITEMS_IN_DASHBOARD: Record<Locale, string> = {
  en: "items in your dashboard",
  fr: "articles dans votre tableau de bord",
};

const minutesLeft = (deadline: number, now: number) =>
  Math.min(60, Math.max(1, Math.ceil((deadline - now) / MINUTE)));

/**
 * The new-order alert at one of its deliveries. A failed one is tried again before the store's time
 * is over (`RetryBefore`), and an alert that is lost all the same says so with the order's id
 * (`new_order_unseen`): too late after a try before it, or the last delivery failed or found the
 * work held by one that stopped. A backlog's old order, too late at its first delivery, does not.
 */
async function newOrderAlert(deps: Deps, event: Envelope, attempts: number): Promise<Outcome> {
  const parsed = parseEvent(EVENTS["order.confirmed"], event);
  if (!parsed.ok || fromFuture(deps, parsed.event.occurredAt)) return "invalid";
  // Off: acknowledged like an event not built yet; no recipient asked, no token, no reminder.
  if (!deps.flags.newOrderAlerts) return "ignored";
  const { correlationId, occurredAt, data } = parsed.event;
  const until = Math.min(
    Date.parse(data.acceptDeadline),
    Date.parse(occurredAt) + NEW_ORDER_MAX_AGE_MS,
  );
  /** Said unless the alert is known to have gone out: a database that is down cannot tell. */
  const lost = async () => {
    const alert = await deps.store
      .tx(SYSTEM, (tx) => tx.alertFor(data.orderId))
      .catch(() => undefined);
    if (alert === undefined) {
      deps.logger(correlationId).warn("new_order_unseen", { orderId: data.orderId });
    }
  };
  const last = attempts >= DELIVERIES;
  try {
    const outcome = await alertStore(deps, parsed.event, until);
    if ((outcome === "stale" && attempts > 1) || (outcome === "busy" && last)) await lost();
    return outcome;
  } catch (error) {
    if (last) await lost();
    throw new RetryBefore(until, error);
  }
}

async function alertStore(
  deps: Deps,
  event: Envelope & { data: z.output<(typeof EVENTS)["order.confirmed"]["data"]> },
  until: number,
): Promise<Outcome> {
  if (deps.now() >= until) return "stale";
  const { id, correlationId, data } = event;
  let pushTo: string[] = [];
  const outcome = await textStaff(deps, {
    template: "vendor.new_order",
    orderId: data.orderId,
    locationId: data.locationId,
    correlationId,
    actions: ["accept", "decline"],
    eventId: id,
    steps: { token: "a", text: "s" },
    // An order already alerted (a second order.confirmed) or already settled (its order.accepted,
    // declined or cancelled processed first) gets no alert and no token.
    wanted: async (tx) => deps.now() < until && !(await tx.orderKnown(data.orderId)),
    // New-order alerts ignore quiet hours while the location is open (§17): no deferral here.
    message: (locale) => {
      const templateVars = {
        ref: data.ref,
        items: data.itemsLine ?? ITEMS_IN_DASHBOARD[locale],
        subtotalCents: data.totals.itemsSubtotalCents,
        fulfilment: data.fulfilment,
        acceptMinutes: minutesLeft(until, deps.now()),
      };
      return { ...render(TEMPLATES["vendor.new_order"], locale, templateVars), templateVars };
    },
    done: async (tx, onDuty, texted) => {
      pushTo = onDuty.map((person) => person.staffId);
      if (texted === 0) {
        // Nobody on duty can be reached: the paid order would wait unseen until its timeout.
        deps.logger(correlationId).warn("new_order_unseen", { orderId: data.orderId });
      }
      // Half the time the store has left. Counted from now, not from the event: an alert that is
      // late must not have its reminder right behind it.
      const from = deps.now();
      await tx.insertAlert({
        orderId: data.orderId,
        ref: data.ref,
        locationId: data.locationId,
        eventId: id,
        acceptDeadline: new Date(until),
        remindAt: new Date(from + (until - from) / 2),
        vendorId: data.vendorId,
        fulfilment: data.fulfilment,
      });
      await tx.recordEvent(id);
    },
  });
  if (outcome === "unwanted") {
    if (deps.now() >= until) return "stale";
    const first = await deps.store.tx(SYSTEM, (tx) => tx.recordEvent(id), "write");
    return first ? "processed" : "duplicate";
  }
  // The portal's push (with its sound) after the texts are committed; best effort, never retried.
  if (outcome === "processed" && pushTo.length > 0) {
    await sendPushes(
      deps,
      pushTo,
      "new_order",
      { kind: "new_order", ref: data.ref },
      correlationId,
    );
  }
  return outcome;
}

/**
 * Web Push to these staff members' portals (src/web-push.ts), skipping anyone who turned this kind
 * off. The message names the kind and the order's short ref only: no customer, item or link. A
 * subscription the push service says is gone is forgotten. Never throws: a push is a convenience
 * beside the text, and the event is not retried for it.
 */
export async function sendPushes(
  deps: Deps,
  staffIds: string[],
  kind: PrefKind,
  message: Record<string, string>,
  correlationId: string,
): Promise<void> {
  const log = deps.logger(correlationId);
  const push = deps.push;
  if (push === undefined) return;
  try {
    const targets = await deps.store.tx(SYSTEM, (tx) => tx.pushTargets(staffIds, kind));
    let sent = 0;
    let failed = 0;
    for (const target of targets) {
      const result = await push.send(target, message);
      if (result === "sent") sent += 1;
      else if (result === "gone") {
        await deps.store.tx(SYSTEM, (tx) => tx.forgetPushSubscription(target.id), "write");
      } else failed += 1;
    }
    log.info("push", { kind, sent, failed });
  } catch (error) {
    log.warn("push_failed", {
      kind,
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
}

async function settle(deps: Deps, event: Envelope): Promise<Outcome> {
  const parsed =
    event.type === "order.accepted"
      ? parseEvent(EVENTS["order.accepted"], event)
      : event.type === "order.declined"
        ? parseEvent(EVENTS["order.declined"], event)
        : parseEvent(EVENTS["order.cancelled"], event);
  if (!parsed.ok) return "invalid";
  const { id, data } = parsed.event;
  const outcome = await deps.store.tx(
    SYSTEM,
    async (tx): Promise<Outcome> => {
      await tx.lockKey(`order:${data.orderId}`);
      if (!(await tx.recordEvent(id))) return "duplicate";
      await tx.settleAlert(data.orderId, new Date(deps.now()));
      // Over for good: an acceptance delivered after it must not ask for the order to be made ready.
      if (event.type !== "order.accepted") {
        await tx.markReadyPrompted(data.orderId, new Date(deps.now()));
      }
      await tx.addTombstone("order", data.orderId, new Date(deps.now()));
      return "processed";
    },
    "write",
  );
  // Settled first and committed, so a failing prompt never holds back the end of the reminder; the
  // prompt has its own guard (`ready_prompted_at`), and a failure retries the event for it alone.
  if (event.type === "order.accepted" && "vendorId" in data && deps.flags.readyPrompts) {
    const prompt = await readyPrompt(deps, {
      id,
      correlationId: parsed.event.correlationId,
      occurredAt: parsed.event.occurredAt,
      orderId: data.orderId,
      vendorId: data.vendorId,
    });
    // Written now, though the order's end was recorded at an earlier delivery: published now too.
    if (prompt !== "unwanted") return prompt;
  }
  return outcome;
}

/**
 * "D4821 accepted. When it's ready, just tell me." with a Mark ready button (§14, §17), to the same
 * people the new-order alert went to, once per order (READY_PROMPTS). Pickup orders only for now:
 * ready on a delivery order books the courier, so its text must carry the one-tap ready link
 * (D-074), and that waits for auth-security's `createVendorActionLink` here and the store's display
 * name (CLAUDE.md, Open); a delivery order gets no prompt (`ready_prompt_skipped`), and the
 * dashboard's Mark ready stays.
 */
async function readyPrompt(
  deps: Deps,
  event: {
    id: string;
    correlationId: string;
    occurredAt: string;
    orderId: string;
    vendorId: string;
  },
): Promise<"processed" | "busy" | "unwanted"> {
  const skipped = (reason: string) => {
    deps.logger(event.correlationId).info("ready_prompt_skipped", { reason });
    return "unwanted" as const;
  };
  const until = Date.parse(event.occurredAt) + READY_PROMPT_MAX_AGE_MS;
  if (deps.now() >= until) return skipped("late");
  if (fromFuture(deps, event.occurredAt)) return skipped("future");
  const alert = await deps.store.tx(SYSTEM, (tx) => tx.alertFor(event.orderId));
  // Never alerted here, another vendor's, or prompted already: nothing to say.
  if (alert?.vendorId !== event.vendorId || alert.readyPromptedAt !== undefined) return "unwanted";
  if (alert.fulfilment === "delivery") return skipped("delivery");
  return textStaff(deps, {
    template: "vendor.accepted_ready_prompt",
    orderId: event.orderId,
    locationId: alert.locationId,
    correlationId: event.correlationId,
    actions: ["ready"],
    eventId: event.id,
    steps: { token: "y", text: "ys" },
    wanted: async (tx) => {
      const now = await tx.alertFor(event.orderId);
      return now !== undefined && now.readyPromptedAt === undefined && deps.now() < until;
    },
    message: (locale) => {
      const templateVars = { ref: alert.ref };
      const def = TEMPLATES["vendor.accepted_ready_prompt"];
      return { ...render(def, locale, templateVars), templateVars };
    },
    done: async (tx) => {
      await tx.markReadyPrompted(event.orderId, new Date(deps.now()));
    },
  });
}

async function consentChanged(deps: Deps, event: Envelope): Promise<Outcome> {
  const parsed = parseEvent(EVENTS["consent.changed"], event);
  if (!parsed.ok) return "invalid";
  const { id, occurredAt, data } = parsed.event;
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(`user:${data.userId}`);
      if (!(await tx.recordEvent(id))) return "duplicate";
      if (data.kind === "marketing_casl" && !(await tx.hasTombstone("user", data.userId))) {
        const at = fromFuture(deps, occurredAt) ? deps.now() : Date.parse(occurredAt);
        await tx.saveMarketingConsent(data.userId, data.granted, new Date(at));
      }
      return "processed";
    },
    "write",
  );
}

async function userClosed(deps: Deps, event: Envelope): Promise<Outcome> {
  const parsed = parseEvent(EVENTS["user.closed"], event);
  if (!parsed.ok) return "invalid";
  const { id, correlationId, data } = parsed.event;
  const outcome = await deps.store.tx(
    SYSTEM,
    async (tx): Promise<Outcome> => {
      await tx.lockKey(`user:${data.userId}`);
      if (!(await tx.recordEvent(id))) return "duplicate";
      await tx.eraseUser(data.userId);
      await tx.addTombstone("user", data.userId, new Date(deps.now()));
      await emit(tx, deps.now, EVENTS["privacy.erasure_completed"], {
        data: { userId: data.userId, service: ME },
        actor: { kind: "system", via: "system" },
        correlationId,
        idempotencyKey: stepKey(id, "erased"),
      });
      return "processed";
    },
    "write",
  );
  if (outcome === "processed") {
    deps.logger(correlationId).info("user_erased", { eventId: id });
  }
  return outcome;
}

/** One message of ours; where it may come from was checked before (src/lanes.ts). */
export async function handleEvent(deps: Deps, body: unknown, attempts = 1): Promise<Outcome> {
  if (body === null || typeof body !== "object") return "invalid";
  const event = body as Envelope;
  switch (event.type) {
    case "order.confirmed":
      return newOrderAlert(deps, event, attempts);
    case "order.accepted":
    case "order.declined":
    case "order.cancelled":
      return settle(deps, event);
    case "consent.changed":
      return consentChanged(deps, event);
    case "pin.reset": {
      const parsed = parseEvent(EVENTS["pin.reset"], event);
      if (!parsed.ok || fromFuture(deps, parsed.event.occurredAt)) return "invalid";
      const { id, correlationId, occurredAt, data } = parsed.event;
      return pinResetEmail(deps, { id, correlationId, occurredAt, userId: data.userId });
    }
    case "user.closed":
      return userClosed(deps, event);
    default: {
      const def = ALL_EVENTS.find((d) => d.type === event.type);
      return def !== undefined && parseEvent(def, event).ok ? "ignored" : "invalid";
    }
  }
}

/** The new-order reminders that are due (§17): the same list, fresh tokens, the minutes left. */
export async function sendDueReminders(deps: Deps, correlationId: string): Promise<number> {
  if (!deps.flags.newOrderAlerts) return 0;
  const due = await deps.store.tx(SYSTEM, (tx) => tx.dueAlerts(new Date(deps.now())));
  let sent = 0;
  for (const alert of due) {
    try {
      if ((await remind(deps, alert, correlationId)) === "processed") sent += 1;
    } catch (error) {
      // One order's failure never stops the others; the next run tries it again while due.
      deps.logger(correlationId).warn("reminder failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return sent;
}

const remind = (deps: Deps, alert: AlertRow, correlationId: string) =>
  textStaff(deps, {
    template: "vendor.order_reminder",
    orderId: alert.orderId,
    locationId: alert.locationId,
    correlationId,
    actions: ["accept", "decline"],
    eventId: alert.eventId,
    steps: { token: "r", text: "rs" },
    wanted: async (tx) => {
      const now = await tx.alertFor(alert.orderId);
      return (
        now !== undefined &&
        now.settledAt === undefined &&
        now.remindedAt === undefined &&
        now.acceptDeadline.getTime() > deps.now()
      );
    },
    message: (locale) => {
      const templateVars = {
        ref: alert.ref,
        minutesLeft: minutesLeft(alert.acceptDeadline.getTime(), deps.now()),
      };
      return { ...render(TEMPLATES["vendor.order_reminder"], locale, templateVars), templateVars };
    },
    done: (tx) => tx.markReminded(alert.orderId, new Date(deps.now())),
  });

/** Retention (§22): log entries, alerts, tombstones and processed event ids older than 12 months. */
export async function runDaily(deps: Deps, correlationId: string): Promise<void> {
  const purged = await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.pruneProcessed(RETENTION_MS);
      return tx.purge(new Date(deps.now() - RETENTION_MS));
    },
    "write",
  );
  deps.logger(correlationId).info("retention", { purged });
}
