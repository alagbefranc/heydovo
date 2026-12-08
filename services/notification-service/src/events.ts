import { ALL_EVENTS, EVENTS, render, TEMPLATES } from "@heydovo/contracts";
import type { Envelope, Locale } from "@heydovo/contracts";
import { parseEvent, stepKey } from "@heydovo/sdk";

import type { Deps, Recipient } from "./deps";
import { emit } from "./deps";
import { uuidv7 } from "./lib/ids";
import { pinResetEmail } from "./security-email";
import { SYSTEM } from "./store";
import type { PrefKind, Tx } from "./store";

/**
 * The queue consumer and the timed jobs (services/notification-service/CLAUDE.md, Events).
 * Built: `order.confirmed` (the vendor's new-order alert, §17), its reminder at half the accept
 * time and what ends it (`order.accepted`, `order.declined`, `order.cancelled`), `consent.changed`
 * (the CASL marketing copy the send policy reads) and `user.closed` (§22). Every other event this
 * service consumes is parsed and acknowledged until its step builds it ("ignored").
 *
 * An order's alert, reminder and settling run under one advisory lock per order (`order:<id>`),
 * so none of them misses another's write. The alert and the reminder ask for their recipients and
 * button tokens inside that transaction, after the lock and the check that the event is new or the
 * reminder still due, so two deliveries or two cron runs at once never issue a second token (a new
 * token voids the one already sent). Their keys derive from the event id (`stepKey`): a rolled-back
 * try re-issues under the same key, and only its replacement's texts are sent. Nothing logged names
 * a person, a number or text.
 */

type Outcome = "processed" | "duplicate" | "ignored" | "invalid";

const CONSUMED = new Set(
  ALL_EVENTS.filter((def) => def.consumers.includes("notification-service")).map((d) => d.type),
);

const RETENTION_MS = 365 * 86_400_000;
const ME = "notification-service" as const;
const MINUTE = 60_000;

const ITEMS_IN_DASHBOARD: Record<Locale, string> = {
  en: "items in your dashboard",
  fr: "articles dans votre tableau de bord",
};

const minutesLeft = (deadline: number, now: number) =>
  Math.min(60, Math.max(1, Math.ceil((deadline - now) / MINUTE)));

/** The action a button's tap answers, where its kind is not already the action's name. */
const BUTTON_ACTION: Record<string, string> = { mark_ready: "ready" };

/** The staff member's id without dashes: a step name `stepKey` accepts. */
const short = (id: string) => id.replaceAll("-", "");

interface Prepared {
  recipient: Recipient;
  token: string;
}

/** One action record per recipient (§17); a frozen staff phone is skipped, never retried. */
async function issueTokens(
  deps: Deps,
  orderId: string,
  recipients: Recipient[],
  keyOf: (staffId: string) => string,
  correlationId: string,
  actions: ("accept" | "decline" | "ready")[] = ["accept", "decline"],
): Promise<Prepared[]> {
  const out: Prepared[] = [];
  for (const recipient of recipients) {
    const answer = await deps.actions.issue(
      {
        phoneE164: recipient.phoneE164,
        staffId: recipient.staffId,
        actions,
        refType: "order",
        refId: orderId,
        idempotencyKey: keyOf(recipient.staffId),
      },
      correlationId,
    );
    if (answer === "blocked") {
      deps.logger(correlationId).info("recipient skipped", { reason: "blocked" });
      continue;
    }
    out.push({ recipient, token: answer.buttonToken });
  }
  return out;
}

/** Writes one vendor text per recipient to the outbox, with its log row. */
async function queueTexts(
  deps: Deps,
  tx: Tx,
  event: { correlationId: string; step: (staffId: string) => string },
  templateKey: "vendor.new_order" | "vendor.order_reminder" | "vendor.accepted_ready_prompt",
  prepared: Prepared[],
  build: (locale: Locale) => {
    text: string;
    buttons: { kind: string; label: string }[];
    templateVars: Record<string, string | number>;
  },
) {
  for (const { recipient, token } of prepared) {
    const locale = recipient.locale ?? "en";
    const message = build(locale);
    const envelope = await emit(tx, deps.now, EVENTS["message.send"], {
      data: {
        toE164: recipient.phoneE164,
        text: message.text,
        buttons: message.buttons.map((b) => ({
          id: `va:${token}:${BUTTON_ACTION[b.kind] ?? b.kind}`,
          label: b.label,
        })),
        templateKey,
        templateVars: message.templateVars,
        locale,
        priority: "high",
      },
      actor: { kind: "system", via: "system" },
      correlationId: event.correlationId,
      idempotencyKey: event.step(recipient.staffId),
    });
    await tx.insertLog({
      id: uuidv7(deps.now()),
      recipientType: "vendor_staff",
      recipientId: recipient.staffId,
      channel: "text",
      templateKey,
      status: "queued",
      providerId: envelope.id,
      createdAt: new Date(deps.now()),
    });
  }
}

async function newOrderAlert(deps: Deps, event: Envelope): Promise<Outcome> {
  const parsed = parseEvent(EVENTS["order.confirmed"], event);
  if (!parsed.ok) return "invalid";
  // Off: acknowledged like an event not built yet; no recipient asked, no token, no reminder.
  if (!deps.flags.newOrderAlerts) return "ignored";
  const { id, correlationId, occurredAt, data } = parsed.event;
  const deadline = Date.parse(data.acceptDeadline);
  const now = deps.now();
  const def = TEMPLATES["vendor.new_order"];
  let pushTo: string[] = [];
  const outcome = await deps.store.tx(
    SYSTEM,
    async (tx): Promise<Outcome> => {
      await tx.lockKey(`order:${data.orderId}`);
      if (!(await tx.recordEvent(id))) return "duplicate";
      // An order already alerted (a second order.confirmed) or already settled (its order.accepted,
      // declined or cancelled processed first) gets no alert and no token.
      if (deadline <= now || (await tx.orderKnown(data.orderId))) return "processed";
      const recipients = await deps.recipients.list(data.locationId, "new_order", correlationId);
      const prepared = await issueTokens(
        deps,
        data.orderId,
        recipients,
        (staffId) => stepKey(id, `a_${short(staffId)}`),
        correlationId,
      );
      pushTo = recipients.map((r) => r.staffId);
      if (prepared.length === 0) {
        // Nobody on duty can be reached: the paid order would wait unseen until its timeout.
        deps.logger(correlationId).warn("new_order_unseen", { orderId: data.orderId });
      }
      // New-order alerts ignore quiet hours while the location is open (§17): no deferral here.
      await queueTexts(
        deps,
        tx,
        { correlationId, step: (staffId) => stepKey(id, `s_${short(staffId)}`) },
        "vendor.new_order",
        prepared,
        (locale) => {
          const vars = {
            ref: data.ref,
            items: data.itemsLine ?? ITEMS_IN_DASHBOARD[locale],
            subtotalCents: data.totals.itemsSubtotalCents,
            fulfilment: data.fulfilment,
            acceptMinutes: minutesLeft(deadline, now),
          };
          const out = render(def, locale, vars);
          return {
            text: out.text,
            buttons: out.rich?.buttons ?? [],
            templateVars: vars,
          };
        },
      );
      // Half the accept time, counted from no later than now, so it stays before the deadline.
      const from = Math.min(Date.parse(occurredAt), now);
      await tx.insertAlert({
        orderId: data.orderId,
        ref: data.ref,
        locationId: data.locationId,
        eventId: id,
        acceptDeadline: new Date(deadline),
        remindAt: new Date(from + (deadline - from) / 2),
        vendorId: data.vendorId,
        fulfilment: data.fulfilment,
      });
      return "processed";
    },
    "write",
  );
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
      await tx.addTombstone("order", data.orderId, new Date(deps.now()));
      return "processed";
    },
    "write",
  );
  // Settled first and committed, so a failing prompt never holds back the end of the reminder; the
  // prompt has its own guard (`ready_prompted_at`), and a failure retries the event for it alone.
  if (event.type === "order.accepted" && "vendorId" in data && deps.flags.readyPrompts) {
    await readyPrompt(deps, {
      id,
      correlationId: parsed.event.correlationId,
      orderId: data.orderId,
      vendorId: data.vendorId,
    });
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
  event: { id: string; correlationId: string; orderId: string; vendorId: string },
): Promise<void> {
  const def = TEMPLATES["vendor.accepted_ready_prompt"];
  await deps.store.tx(
    SYSTEM,
    async (tx) => {
      await tx.lockKey(`order:${event.orderId}`);
      const alert = await tx.alertFor(event.orderId);
      // Never alerted here, another vendor's, or prompted already: nothing to say.
      if (alert?.vendorId !== event.vendorId) return;
      if (alert.readyPromptedAt !== undefined) return;
      if (alert.fulfilment === "delivery") {
        deps.logger(event.correlationId).info("ready_prompt_skipped", { reason: "delivery" });
        return;
      }
      const prepared = await issueTokens(
        deps,
        event.orderId,
        await deps.recipients.list(alert.locationId, "new_order", event.correlationId),
        (staffId) => stepKey(event.id, `y_${short(staffId)}`),
        event.correlationId,
        ["ready"],
      );
      await queueTexts(
        deps,
        tx,
        {
          correlationId: event.correlationId,
          step: (staffId) => stepKey(event.id, `ys_${short(staffId)}`),
        },
        "vendor.accepted_ready_prompt",
        prepared,
        (locale) => {
          const vars = { ref: alert.ref };
          const out = render(def, locale, vars);
          return { text: out.text, buttons: out.rich?.buttons ?? [], templateVars: vars };
        },
      );
      await tx.markReadyPrompted(event.orderId, new Date(deps.now()));
    },
    "write",
  );
}

async function consentChanged(deps: Deps, event: Envelope): Promise<Outcome> {
  const parsed = parseEvent(EVENTS["consent.changed"], event);
  if (!parsed.ok) return "invalid";
  const { id, occurredAt, data } = parsed.event;
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
      if (!(await tx.recordEvent(id))) return "duplicate";
      if (data.kind === "marketing_casl" && !(await tx.hasTombstone("user", data.userId))) {
        await tx.saveMarketingConsent(data.userId, data.granted, new Date(occurredAt));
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
  return deps.store.tx(
    SYSTEM,
    async (tx) => {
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
}

export async function handleEvent(deps: Deps, body: unknown): Promise<Outcome> {
  if (body === null || typeof body !== "object") return "invalid";
  const type = (body as { type?: unknown }).type;
  if (typeof type !== "string" || !CONSUMED.has(type)) return "invalid";
  const event = body as Envelope;
  switch (type) {
    case "order.confirmed":
      return newOrderAlert(deps, event);
    case "order.accepted":
    case "order.declined":
    case "order.cancelled":
      return settle(deps, event);
    case "consent.changed":
      return consentChanged(deps, event);
    case "pin.reset": {
      const parsed = parseEvent(EVENTS["pin.reset"], event);
      if (!parsed.ok) return "invalid";
      const { id, correlationId, data } = parsed.event;
      return pinResetEmail(deps, { id, correlationId, userId: data.userId });
    }
    case "user.closed":
      return userClosed(deps, event);
    default: {
      const def = ALL_EVENTS.find((d) => d.type === type);
      return def !== undefined && parseEvent(def, event).ok ? "ignored" : "invalid";
    }
  }
}

/** The new-order reminders that are due (§17): the same list, fresh tokens, the minutes left. */
export async function sendDueReminders(deps: Deps, correlationId: string): Promise<number> {
  if (!deps.flags.newOrderAlerts) return 0;
  const now = deps.now();
  const due = await deps.store.tx(SYSTEM, (tx) => tx.dueAlerts(new Date(now)));
  const def = TEMPLATES["vendor.order_reminder"];
  let sent = 0;
  for (const alert of due) {
    try {
      await deps.store.tx(
        SYSTEM,
        async (tx) => {
          await tx.lockKey(`order:${alert.orderId}`);
          const still = (await tx.dueAlerts(new Date(now))).some(
            (a) => a.orderId === alert.orderId,
          );
          if (!still) return;
          const prepared = await issueTokens(
            deps,
            alert.orderId,
            await deps.recipients.list(alert.locationId, "new_order", correlationId),
            (staffId) => stepKey(alert.eventId, `r_${short(staffId)}`),
            correlationId,
          );
          await queueTexts(
            deps,
            tx,
            {
              correlationId,
              step: (staffId) => stepKey(alert.eventId, `rs_${short(staffId)}`),
            },
            "vendor.order_reminder",
            prepared,
            (locale) => {
              const vars = {
                ref: alert.ref,
                minutesLeft: minutesLeft(alert.acceptDeadline.getTime(), now),
              };
              const out = render(def, locale, vars);
              return {
                text: out.text,
                buttons: out.rich?.buttons ?? [],
                templateVars: vars,
              };
            },
          );
          await tx.markReminded(alert.orderId, new Date(now));
          sent += 1;
        },
        "write",
      );
    } catch (error) {
      // One order's failure never stops the others; the next run tries it again while due.
      deps.logger(correlationId).warn("reminder failed", {
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  return sent;
}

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
