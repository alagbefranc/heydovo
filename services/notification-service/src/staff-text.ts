import { EVENTS } from "@heydovo/contracts";
import type { Locale, render } from "@heydovo/contracts";
import { stepKey } from "@heydovo/sdk";

import type { Deps, Recipient } from "./deps";
import { emit, requestHash } from "./deps";
import { uuidv7 } from "./lib/ids";
import { SYSTEM } from "./store";
import type { LogRow, Tx } from "./store";

/**
 * One text about an order to everyone on duty at its store: the new-order alert, its reminder and
 * the ready prompt (src/events.ts). Each goes to a person once per order.
 *
 * vendor-service (who is on duty) and auth-security (a button token each) are asked with no
 * transaction open: this service has five database connections, and a slow answer must not hold one
 * (D-227). What the open transaction used to promise is kept by a claim instead, one
 * `notification_log` row per person with status `sending`:
 * 1. ask who is on duty;
 * 2. under the order's lock (`order:<id>`): still wanted? Then claim each person's text. A fresh
 *    claim is another delivery (or cron run) at the same work: "busy", so nobody asks for a second
 *    token, which would void the one in the text already sent;
 * 3. ask for the tokens;
 * 4. under the lock again: still wanted, and are the claims still ours? Then the claims become the
 *    texts, in the transaction that records why (`done`). All of it is kept, or none.
 * A failure gives the claims back and the caller tries again. A Worker that stops half way leaves
 * them behind: after CLAIM_MS the next try takes them over, and should the first one wake up it finds
 * they are not its own and writes nothing.
 */

/**
 * Longer than steps 3 and 4 can take: a token is given or refused within 10 seconds. A `busy`
 * message comes back just after it (src/queue.ts).
 */
export const CLAIM_MS = 60_000;

/** The action a button's tap answers, where its kind is not already the action's name. */
const BUTTON_ACTION: Record<string, string> = { mark_ready: "ready" };

/** The staff member's id without dashes: a step name `stepKey` accepts. */
const short = (id: string) => id.replaceAll("-", "");

export interface StaffText {
  template: "vendor.new_order" | "vendor.order_reminder" | "vendor.accepted_ready_prompt";
  orderId: string;
  locationId: string;
  correlationId: string;
  /** What each button's token allows. */
  actions: ("accept" | "decline" | "ready")[];
  /** The event the keys derive from, and the step names of a token and of a text (`stepKey`). */
  eventId: string;
  steps: { token: string; text: string };
  /** Under the order's lock: is this text still to be sent? */
  wanted(tx: Tx): Promise<boolean>;
  /** The template rendered in one language, and what it was rendered with. */
  message(
    locale: Locale,
  ): ReturnType<typeof render> & { templateVars: Record<string, string | number> };
  /** What else becomes true with the texts: who was on duty, and how many of them are texted. */
  done(tx: Tx, onDuty: Recipient[], texted: number): Promise<void>;
}

export async function textStaff(
  deps: Deps,
  text: StaffText,
): Promise<"processed" | "busy" | "unwanted"> {
  const { orderId, correlationId } = text;
  const locked = <T>(work: (tx: Tx) => Promise<T>) =>
    deps.store.tx(
      SYSTEM,
      async (tx) => {
        await tx.lockKey(`order:${orderId}`);
        return work(tx);
      },
      "write",
    );
  const onDuty = await deps.recipients.list(text.locationId, "new_order", correlationId);

  // Two staff entries with one phone get one text: always the same entry's, however the list comes,
  // or a second try would claim under another key and ask for another token.
  const people = [...onDuty]
    .sort((a, b) => (a.staffId < b.staffId ? -1 : 1))
    .filter((person, i, all) => all.findIndex((p) => p.phoneE164 === person.phoneE164) === i);

  const claims: { person: Recipient; row: LogRow & { idempotencyKey: string } }[] = [];
  for (const person of people) {
    const { staffId } = person;
    claims.push({
      person,
      row: {
        id: uuidv7(deps.now()),
        recipientType: "vendor_staff",
        recipientId: staffId,
        channel: "text",
        templateKey: text.template,
        status: "sending",
        idempotencyKey: `${text.template}:${orderId}:${staffId}`,
        requestHash: await requestHash({ template: text.template, orderId, staffId }),
        createdAt: new Date(deps.now()),
      },
    });
  }
  const claimed = await locked(async (tx) => {
    if (!(await text.wanted(tx))) return "unwanted";
    for (const { row } of claims) {
      const held = await tx.logByKey(row.idempotencyKey);
      if (held !== undefined && deps.now() - held.createdAt.getTime() < CLAIM_MS) return "busy";
    }
    for (const { row } of claims) {
      await tx.dropClaim(row.idempotencyKey);
      await tx.insertLog(row);
    }
    return "claimed";
  });
  if (claimed !== "claimed") return claimed;

  /** Gives up the claims that are still ours; true when all of them were. */
  const release = async (tx: Tx) => {
    let ours = true;
    for (const { row } of claims) {
      if ((await tx.logByKey(row.idempotencyKey))?.id === row.id) {
        await tx.dropClaim(row.idempotencyKey);
      } else ours = false;
    }
    return ours;
  };

  try {
    const asked = claims.map(({ person }) =>
      deps.actions.issue(
        {
          phoneE164: person.phoneE164,
          staffId: person.staffId,
          actions: text.actions,
          refType: "order",
          refId: orderId,
          idempotencyKey: stepKey(text.eventId, `${text.steps.token}_${short(person.staffId)}`),
        },
        correlationId,
      ),
    );
    // Every answer is in before a failure gives the claims back: none lands during the next try.
    await Promise.allSettled(asked);
    const answers = await Promise.all(asked);
    return await locked(async (tx) => {
      const ours = await release(tx);
      if (!(await text.wanted(tx))) return "unwanted";
      if (!ours) return "busy";
      let texted = 0;
      for (const [i, { person, row }] of claims.entries()) {
        const answer = answers[i];
        if (answer === undefined || answer === "blocked") {
          // A frozen staff phone is skipped, never retried.
          deps.logger(correlationId).info("recipient skipped", { reason: "blocked" });
          continue;
        }
        await writeText(deps, tx, text, person, answer.buttonToken, row);
        texted += 1;
      }
      await text.done(tx, onDuty, texted);
      return "processed";
    });
  } catch (error) {
    await locked(release).catch(() => undefined);
    throw error;
  }
}

/** The text to the outbox, and its log row under the claim's key: one per person and order. */
async function writeText(
  deps: Deps,
  tx: Tx,
  text: StaffText,
  person: Recipient,
  token: string,
  claim: LogRow,
): Promise<void> {
  const locale = person.locale ?? "en";
  const message = text.message(locale);
  const envelope = await emit(tx, deps.now, EVENTS["message.send"], {
    data: {
      toE164: person.phoneE164,
      text: message.text,
      buttons: (message.rich?.buttons ?? []).map((b) => ({
        id: `va:${token}:${BUTTON_ACTION[b.kind] ?? b.kind}`,
        label: b.label,
      })),
      templateKey: text.template,
      templateVars: message.templateVars,
      locale,
      priority: "high",
    },
    actor: { kind: "system", via: "system" },
    correlationId: text.correlationId,
    idempotencyKey: stepKey(text.eventId, `${text.steps.text}_${short(person.staffId)}`),
  });
  await tx.insertLog({
    ...claim,
    id: uuidv7(deps.now()),
    status: "queued",
    providerId: envelope.id,
    createdAt: new Date(deps.now()),
  });
}
