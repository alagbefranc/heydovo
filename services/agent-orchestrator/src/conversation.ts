import { DurableObject } from "cloudflare:workers";

import { agentOrchestratorEvents, envelopeFor, EVENTS } from "@heydovo/contracts";
import { RpcError, SUMMARY_TTL_MS, writeEvent } from "@heydovo/sdk";
import type { SqlDb } from "@heydovo/sdk";

import { Config } from "./config";
import {
  detachEarlierOwner,
  hyperdriveConnect,
  insertLog,
  insertRoute,
  postgresDb,
  touchConversation,
} from "./db";
import { loadEnv, serviceNameOf } from "./lib/env";
import { uuidv7 } from "./lib/ids";
import { createLogger } from "./lib/logger";
import type { Logger } from "./lib/logger";
import {
  answered,
  ERROR_TEXT_EVERY_MS,
  firstInWindow,
  isDue,
  marked,
  markOf,
  noReplies,
} from "./limits";
import type { Replies } from "./limits";
import { fromTemplate, sendKeyFor } from "./messages";
import type { Outgoing } from "./messages";
import { PROMPT_VERSION, systemPrompt } from "./prompt";
import { outbox, publish } from "./publisher";
import { relayFrom, servicesFrom } from "./services";
import {
  capOnly,
  expiresMinutes,
  linkKeyBase,
  linkUsable,
  RESET_CAP_CENTS,
  resetHoldVars,
  resetLinkRefusal,
} from "./notices";
import type { NoticeEvent } from "./notices";
import { asksAboutGetting, choose, closeOffer, dropOverdue, READING_MS, saidSince } from "./offers";
import type { OpenOffer } from "./offers";
import { commitHistory, newState, RETAIN_MS, withOurText } from "./state";
import type { ConversationState } from "./state";
import { pickupAddress, zoneOf } from "./tools";
import { runTurn } from "./turn";
import type { Inbound, TurnOutcome } from "./turn";
import { linkKeyFor, linkWanted, readyHoldEnd, updateFor } from "./updates";
import type { StatusFacts, UpdateEvent, UpdateType } from "./updates";
import type { VerifiedEvent } from "./vault";

/**
 * One conversation per sender (key = E.164). Messages for one number run one at a time, in order
 * (a chain, since a model call can outlast `blockConcurrencyWhile`'s limit). The state is stored
 * after every turn; a redelivered message (same provider id) is a no-op.
 * - Each turn is logged in `agent.agent_logs` (names and codes only, src/db.ts) with the routes of
 *   the orders it learned about, and a handoff's event, in one transaction. A handoff whose event
 *   cannot be written is not started (no one would be told). Logging never stops a reply.
 * - How often the number is answered (src/limits.ts) is kept under `replies`, apart from the state:
 *   it is the number's, not the person's. Each answer is written down before it is sent, by its
 *   turn, so a turn run again is one answer and a storage failure sends nothing (the safety text
 *   excepted). `notify`, `notice` and `offerVault` are no answers: never counted, never stopped.
 * - `notify` sends one status update (src/updates.ts) as a template; no model. A `payment.failed`
 *   text joins the model's history (our own words, no vendor text), and any summary still waiting
 *   is withdrawn before it goes, so no reply can approve one (D-158 item 3).
 *   An `order.ready` text carries the pickup code, which is kept nowhere here (D-250).
 *   `delivery.no_courier` is an offer (src/offers.ts): kept open in the state for its answer, and it
 *   withdraws a waiting summary or cancel offer as a `payment.failed` text does.
 * - `optedOut` answers every open offer "cancel" after an opt-out (D-060, D-111); it texts nothing.
 * - `notice` sends one PIN notice (src/notices.ts): `pin.locked` with a `pin_reset` link our code
 *   makes (its URL stored nowhere), `pin.reset` with the cap's end in the customer's time zone; no
 *   model, not in history.
 * - Retention (§22): every message or update sets the alarm 12 months ahead; the alarm, or `erase`
 *   (`user.closed`), deletes everything this object holds. History older than 12 months is dropped
 *   at each turn (src/state.ts `commitHistory`).
 * The sender's number is kept in this object's own storage (it is its name), never in Postgres.
 */

const MessageSend = envelopeFor(EVENTS["message.send"]);
const RECENT_IDS = 50;
/** How long a sent update with a secure link stays marked: past a `track` link's 7 days. */
const TRACK_SENT_MS = 8 * 24 * 60 * 60 * 1000;
/** How long those are remembered: a day, past a payment event's staleness and an offer's 2 hours. */
const ONCE_PER_ORDER_MS = 24 * 60 * 60 * 1000;
/** "No courier" offers kept open at once, the latest: far more than one person ever has. */
const MAX_OFFERS = 5;
/** What an order is told only once whatever its events say, and its mark (by the order's id). */
const ONCE_PER_ORDER: Partial<Record<UpdateType, string>> = {
  "payment.failed": "failed-sent:",
  "delivery.no_courier": "offer-sent:",
};
/** How long an `order.ready` text is remembered (`ready-sent:`): a day, past the 2-hour hold. */
const READY_SENT_MS = 24 * 60 * 60 * 1000;

export interface ReceiveInput {
  phoneE164: string;
  inbound: Inbound;
  correlationId: string;
}

export type ReceiveResult = Omit<TurnOutcome, "path"> & { path: TurnOutcome["path"] | "duplicate" };

export interface NotifyInput {
  event: UpdateEvent;
  ref: string;
  facts: StatusFacts | undefined;
  /** The order's person (order-booking's getStatus found it for them). */
  ownerId: string;
}

export type NotifyResult = "sent" | "duplicate" | "nothing_to_send" | "no_number" | "not_owner";

export interface OptedOutInput {
  eventId: string;
  correlationId: string;
  occurredAt: string;
}

/** `cancelled`: at least one open offer's order; `nothing_open`: none was, or order-booking closed it. */
export type OptedOutResult = "cancelled" | "nothing_open";

export interface NoticeInput {
  event: NoticeEvent;
}

/** `no_link`: auth-security made no `pin_reset` link (a live one already, frozen, the cap). */
export type NoticeResult = NotifyResult | "no_link";

/**
 * The Vault offer's outcome. `busy`: a summary or a cancel offer waits for a yes, which the offer
 * would make ambiguous; `not_offered`: user-service did not move the person to VAULT_OFFERED (it
 * refuses that step until its own PR, step 8, or the person is past it) or the flag is off.
 */
export type OfferResult = "sent" | "duplicate" | "no_number" | "not_owner" | "busy" | "not_offered";

/** A key-safe digest of the provider's message id (any characters) for idempotency keys. */
export async function keyBaseFor(providerMessageId: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(providerMessageId));
  const hex = Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
  return `ao-${hex.slice(0, 40)}`;
}

const promptSha = new Map<boolean, Promise<string>>();
/** The SHA-256 of the system prompt's fixed text (agent.prompt_versions), as the flag shapes it. */
function promptSha256(bookings: boolean): Promise<string> {
  const fixed = (l: "en" | "fr"): string =>
    systemPrompt(l, undefined, undefined, undefined, bookings);
  let sha = promptSha.get(bookings);
  if (sha === undefined) {
    sha = crypto.subtle
      .digest("SHA-256", new TextEncoder().encode(fixed("en") + fixed("fr")))
      .then((d) => Array.from(new Uint8Array(d), (b) => b.toString(16).padStart(2, "0")).join(""));
    promptSha.set(bookings, sha);
  }
  return sha;
}

/**
 * An event after which its order's "no courier" offer is over (src/offers.ts): cancelled, ready to be
 * picked up, or with a driver after all. True when an offer closed.
 */
function movesOn(state: ConversationState, event: UpdateEvent, at: number): boolean {
  switch (event.type) {
    case "order.cancelled":
      return closeOffer(state, event.refId, { choice: "cancel", at });
    case "order.ready":
      return closeOffer(state, event.refId, { choice: "pickup", at });
    case "delivery.picked_up":
    case "order.delivered":
      return closeOffer(state, event.refId);
    default:
      return false;
  }
}

/**
 * Before a "no courier" offer goes: another one is open, a cancel offer waits, or Dovo's last words
 * asked something about picking up, delivery or cancelling within the half hour.
 */
function somethingElseAsked(state: ConversationState, now: number): boolean {
  if (state.pending !== undefined || state.pendingCancel !== undefined) return true;
  if (state.offers?.some((o) => o.answered === undefined) === true) return true;
  const last = state.history.at(-1);
  const recent = now - (state.historyAt?.at(-1) ?? 0) < SUMMARY_TTL_MS;
  return (
    recent &&
    last?.role === "assistant" &&
    typeof last.content === "string" &&
    asksAboutGetting(last.content)
  );
}

export class ConversationDO extends DurableObject<Env> {
  private chain: Promise<unknown> = Promise.resolve();

  private queued<T>(work: () => Promise<T>): Promise<T> {
    const run = this.chain.then(work);
    this.chain = run.catch(() => undefined);
    return run;
  }

  async receive(input: ReceiveInput): Promise<ReceiveResult> {
    return this.queued(() => this.turn(input));
  }

  /** One status update (src/updates.ts), at most once per event. */
  async notify(input: NotifyInput): Promise<NotifyResult> {
    return this.queued(() => this.update(input));
  }

  /** An opt-out (`messaging.opted_out`): the answer "cancel" to the offers open then. */
  async optedOut(input: OptedOutInput): Promise<OptedOutResult> {
    return this.queued(() => this.cancelOffers(input));
  }

  /** One PIN notice (src/notices.ts), at most once per event. */
  async notice(input: NoticeInput): Promise<NoticeResult> {
    return this.queued(() => this.tell(input));
  }

  /** The Vault offer after sign-up (D-158 item 1), at most once per event. */
  async offerVault(input: { event: VerifiedEvent }): Promise<OfferResult> {
    return this.queued(() => this.offer(input.event));
  }

  /** Erasure (`user.closed`, §22): everything this object holds, and its alarm. */
  async erase(): Promise<void> {
    return this.queued(async () => {
      await this.ctx.storage.deleteAlarm();
      await this.ctx.storage.deleteAll();
    });
  }

  /** 12 months without a message or an update: everything goes (§22). */
  override async alarm(): Promise<void> {
    await this.ctx.storage.deleteAll();
  }

  private config(correlationId: string) {
    return loadEnv(
      Config,
      this.env,
      createLogger({ service: serviceNameOf(this.env), correlationId }),
    );
  }

  private logger(correlationId: string): Logger {
    const config = this.config(correlationId);
    return createLogger({ service: config.SERVICE_NAME, correlationId, level: config.LOG_LEVEL });
  }

  private db(): SqlDb {
    return postgresDb(hyperdriveConnect(this.env.HYPERDRIVE));
  }

  private async conversationId(): Promise<string> {
    const known = await this.ctx.storage.get<string>("conversationId");
    if (known !== undefined) return known;
    const id = uuidv7();
    await this.ctx.storage.put("conversationId", id);
    return id;
  }

  private async turn(input: ReceiveInput): Promise<ReceiveResult> {
    const config = this.config(input.correlationId);
    const log = this.logger(input.correlationId);
    const started = Date.now();
    const state = (await this.ctx.storage.get<ConversationState>("state")) ?? newState();
    if (state.recent.includes(input.inbound.providerMessageId)) {
      return { path: "duplicate", outgoing: [], modelCalls: 0 };
    }
    if ((await this.ctx.storage.get<string>("phone")) !== input.phoneE164) {
      await this.ctx.storage.put("phone", input.phoneE164);
    }
    const keyBase = await keyBaseFor(input.inbound.providerMessageId);
    const replies = (await this.ctx.storage.get<Replies>("replies")) ?? noReplies();
    const handoffBefore = { since: state.handoffSince, userId: state.handoffUserId };
    const outcome = await runTurn(state, input.inbound, {
      relay: relayFrom(this.env.MESSAGING_GATEWAY),
      services: servicesFrom(this.env),
      phoneE164: input.phoneE164,
      ourNumber: config.HEYDOVO_NUMBER_E164,
      now: () => Date.now(),
      log,
      correlationId: input.correlationId,
      keyBase,
      bookings: config.BOOKINGS_ENABLED === "true",
      replies,
    });
    const recorded = await this.record(outcome, input.correlationId, keyBase, started, log);
    if (!recorded && outcome.log?.handoff !== undefined) {
      // Nobody would be told: no human mode, and no "a person will reply" message.
      state.handoff = false;
      delete state.handoffSince;
      delete state.handoffUserId;
      outcome.outgoing = [fromTemplate("error.generic", state.locale, {})];
    }
    if (!recorded && outcome.log?.handoffEnded?.reason === "user_ended") {
      // Staff would never learn it ended (D-150): the handoff stays, and asking again retries it.
      state.handoff = true;
      if (handoffBefore.since !== undefined) state.handoffSince = handoffBefore.since;
      if (handoffBefore.userId !== undefined) state.handoffUserId = handoffBefore.userId;
      outcome.outgoing = [fromTemplate("error.generic", state.locale, {})];
    }
    // A Vault link, or a late cancel's PIN page (D-188), withdraws a summary or cancel offer still
    // waiting (src/tools.ts `show_vault`, `cancel`): that is stored before the text goes, so a turn
    // run again after a failed write, which may text no link, never leaves them approvable behind a
    // link text the customer already holds.
    if (outcome.outgoing.some((m) => m.source === "vault.link" || m.withdraws === true)) {
      const before = await this.ctx.storage.get<ConversationState>("state");
      if (
        before !== undefined &&
        (before.pending !== undefined || before.pendingCancel !== undefined)
      ) {
        delete before.pending;
        delete before.pendingCancel;
        await this.ctx.storage.put("state", before);
      }
    }
    await this.countAnswer(replies, outcome, keyBase, log);
    // Sent before the state is stored: if a send fails, the event is retried and the turn runs
    // again. A repeated send of the same reply is a no-op under its key; a message carrying a link
    // the run again re-keys goes under a key naming the new link (`sendKey`), so it is sent.
    await this.send(input.phoneE164, input.correlationId, outcome.outgoing, keyBase, state.locale);
    state.recent = [...state.recent, input.inbound.providerMessageId].slice(-RECENT_IDS);
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + RETAIN_MS);
    log.info("turn", {
      path: outcome.path,
      modelCalls: outcome.modelCalls,
      sent: outcome.outgoing.length,
    });
    return outcome;
  }

  /**
   * What this turn may still send, and its count, stored before anything goes (src/limits.ts):
   * - past a limit nothing goes: the limit is reported to ops once per window, by its name only;
   * - the fixed error text is dropped when another turn sent it within the hour, unless this turn
   *   answers an explicit yes, which is never left unanswered;
   * - HELP past a limit has its own mark, and is not one of the counted answers;
   * - the safety text goes even when its mark cannot be stored; any other answer then does not
   *   (the event is retried), so a storage failure never opens the limit.
   */
  private async countAnswer(
    replies: Replies,
    outcome: TurnOutcome,
    turn: string,
    log: Logger,
  ): Promise<void> {
    const now = Date.now();
    if (outcome.limit !== undefined) {
      if (!firstInWindow(replies, outcome.limit, now)) return;
      replies.told = { ...replies.told, [outcome.limit]: now };
      await this.ctx.storage.put("replies", replies);
      log.error("reply_limit", { window: outcome.limit });
      return;
    }
    if (outcome.path === "emergency") {
      replies.emergencies = marked(replies.emergencies ?? [], turn, now);
      await this.ctx.storage.put("replies", replies).catch(() => {
        log.warn("reply_mark_failed");
      });
      return;
    }
    if (outcome.helpPastLimit === true) {
      await this.ctx.storage.put("replies", { ...replies, help: markOf(replies.help, turn, now) });
      return;
    }
    const isErrorText = (m: Outgoing) => m.source === "error.generic";
    if (outcome.approved !== true && !isDue(replies.errorText, turn, now, ERROR_TEXT_EVERY_MS)) {
      outcome.outgoing = outcome.outgoing.filter((m) => !isErrorText(m));
    }
    if (outcome.outgoing.length === 0) return;
    if (outcome.outgoing.some(isErrorText)) {
      replies.errorText = markOf(replies.errorText, turn, now);
    }
    await this.ctx.storage.put("replies", answered(replies, turn, now));
  }

  /**
   * The turn's log, its routes and any handoff event, in one transaction; then the outbox is
   * published. False when it could not be written (the turn still answers).
   */
  private async record(
    outcome: TurnOutcome,
    correlationId: string,
    keyBase: string,
    started: number,
    log: Logger,
  ): Promise<boolean> {
    const facts = outcome.log;
    if (facts === undefined) return true;
    let conversationId = await this.conversationId();
    const db = this.db();
    try {
      const sha = await promptSha256(this.config(correlationId).BOOKINGS_ENABLED === "true");
      const events = await db.transaction(async (tx) => {
        const at = new Date();
        // A new person on this number (D-135 item 3): the earlier one's row goes (with its logs
        // and routes), on every turn that knows the person, so a turn whose record failed is
        // caught up by the next; this conversation then gets a row of its own.
        if (
          facts.userId !== undefined &&
          (await detachEarlierOwner(tx, this.ctx.id.toString(), facts.userId))
        ) {
          conversationId = uuidv7();
        }
        // The row's id wins: after an alarm or a failed erase the DO may hold a newer one.
        const rowId = await touchConversation(tx, {
          id: conversationId,
          doKey: this.ctx.id.toString(),
          ...(facts.userId === undefined ? {} : { userId: facts.userId }),
          at,
        });
        if (rowId !== conversationId) {
          conversationId = rowId;
          await this.ctx.storage.put("conversationId", rowId);
        }
        await insertLog(tx, conversationId, {
          id: uuidv7(),
          at,
          path: outcome.path,
          promptVersion: PROMPT_VERSION,
          promptSha256: sha,
          ...(facts.model === undefined ? {} : { model: facts.model }),
          modelCalls: outcome.modelCalls,
          toolCalls: facts.tools,
          filterBlocks: facts.blocks,
          ...(outcome.modelCalls > 0
            ? { promptTokens: facts.promptTokens, completionTokens: facts.completionTokens }
            : {}),
          latencyMs: Date.now() - started,
        });
        for (const route of facts.routes) {
          await insertRoute(tx, { ...route, conversationId, at });
        }
        let written = 0;
        const actor = { kind: "agent" as const };
        if (facts.handoffEnded !== undefined) {
          await writeEvent(tx, outbox, agentOrchestratorEvents["handoff.ended"], {
            data: {
              userId: facts.handoffEnded.userId,
              conversationId,
              reason: facts.handoffEnded.reason,
            },
            actor,
            correlationId,
            idempotencyKey: `${keyBase}:handoff_ended`,
          });
          written++;
        }
        if (facts.handoff !== undefined) {
          await writeEvent(tx, outbox, agentOrchestratorEvents["handoff.requested"], {
            data: { userId: facts.handoff.userId, conversationId, reason: facts.handoff.reason },
            actor,
            correlationId,
            idempotencyKey: `${keyBase}:handoff`,
          });
          written++;
        }
        return written;
      });
      if (events > 0) {
        await publish(db, this.env as unknown as Record<string, unknown>).catch(() => {
          log.warn("outbox_publish_failed");
        });
      }
      return true;
    } catch (error) {
      log.warn("agent_log_failed", { errorType: error instanceof Error ? error.name : "unknown" });
      return false;
    }
  }

  private async update(input: NotifyInput): Promise<NotifyResult> {
    const state = await this.ctx.storage.get<ConversationState>("state");
    const phone = await this.ctx.storage.get<string>("phone");
    if (state === undefined || phone === undefined) return "no_number";
    const mark = `ev:${input.event.id}`;
    if (state.recent.includes(mark)) return "duplicate";
    // Marked only when it carried a link our code minted (src/updates.ts `linkWanted`), or a
    // pickup code.
    for (const sent of ["track-sent:", "ready-sent:"]) {
      if ((await this.ctx.storage.get(`${sent}${input.event.id}`)) !== undefined) {
        return "duplicate";
      }
    }
    if (
      state.recent.includes(`cancelled:${input.event.refId}`) &&
      input.event.type === "order.cancelled"
    ) {
      return "duplicate";
    }
    // An order fails once: a second payment.failed for it (another event) is not told again. Its
    // own mark, as a pick-up's, outlives the rolling `recent`. The "no courier" offer likewise: one
    // per order (D-241).
    const perOrder = ONCE_PER_ORDER[input.event.type];
    if (
      perOrder !== undefined &&
      (await this.ctx.storage.get(`${perOrder}${input.event.refId}`)) !== undefined
    ) {
      return "duplicate";
    }
    const linkKey = `track:${input.event.id}`;
    if (!(await this.stillHeldBy(phone, input.ownerId, input.event.correlationId))) {
      await this.ctx.storage.delete(linkKey);
      return "not_owner";
    }
    // The order moved on: its "no courier" offer is over, whether this event is told or not.
    if (movesOn(state, input.event, Date.now())) await this.ctx.storage.put("state", state);
    // A booking's service and time zone, kept when our code texted its link (src/tools.ts).
    const kept = state.refs?.find((r) => r.refId === input.event.refId);
    const facts =
      input.facts === undefined
        ? undefined
        : {
            ...input.facts,
            ...(kept?.service === undefined ? {} : { service: kept.service }),
            ...(kept?.zone === undefined ? {} : { zone: kept.zone }),
          };
    const now = Date.now();
    const wanted = facts === undefined ? undefined : linkWanted(input.event, facts, now);
    if (facts !== undefined && wanted !== undefined) {
      const link = await this.secureLink(input, facts, wanted, linkKey);
      if (link !== undefined && wanted === "track") facts.trackUrl = link.url;
      else if (link !== undefined) facts.finalLink = link;
    }
    if (facts !== undefined && readyHoldEnd(input.event, facts, now) !== undefined) {
      const place = await this.pickupPlace(input.event, kept?.locationId);
      if (place !== undefined) facts.pickup = place;
    }
    const update = updateFor(input.event, facts, input.ref, now, state.locale);
    if (update === undefined) {
      await this.ctx.storage.delete(linkKey);
      return "nothing_to_send";
    }
    const message = fromTemplate(update.key, state.locale, update.vars, update.buttons);
    // What a bare "pickup" or "cancel it" could be about besides this offer: then it must name it.
    const unsure = update.key === "delivery.no_courier" && somethingElseAsked(state, now);
    if (
      (update.key === "payment.failed" || update.key === "delivery.no_courier") &&
      (state.pending !== undefined || state.pendingCancel !== undefined)
    ) {
      // D-158 item 3: a summary still waiting is withdrawn before the text goes, so no reply to it,
      // nor a later "yes" after the model's question about it, can approve one, even when the text
      // goes out and the write after it fails; only a summary sent after it can be. A cancel offer
      // lapses once anything is sent between (its `seq`), but that `seq` is stored only after the
      // send, so it is withdrawn here too. The same for a "no courier" offer: a yes to it is no yes
      // to a summary.
      delete state.pending;
      delete state.pendingCancel;
      await this.ctx.storage.put("state", state);
    }
    const keyBase = `ao-ev-${input.event.id}`;
    await this.send(phone, input.event.correlationId, [message], keyBase, state.locale);
    // Other updates are not added to the model's history: they carry vendor-written text (the
    // store's name), which would read as Dovo's own words; the model asks `track` instead.
    state.seq += 1;
    state.recent = [...state.recent, mark].slice(-RECENT_IDS);
    saidSince(state, [message], update.key === "order.cancelled" ? input.event.refId : undefined);
    if (update.key === "delivery.no_courier") {
      const d = input.event.data;
      const offer: OpenOffer = {
        refId: input.event.refId,
        ref: input.ref,
        userId: input.ownerId,
        vendorName: facts?.vendorName ?? "",
        pickupRefundCents: d["pickupRefundCents"] as number,
        cancelRefundCents: d["cancelRefundCents"] as number,
        replyBy: Date.parse(d["replyBy"] as string),
        sentAt: now,
        readFrom: now + READING_MS,
        seq: state.seq,
        correlationId: input.event.correlationId,
        ...(unsure ? { unsure: true } : {}),
      };
      state.offers = [...(state.offers ?? []), offer].slice(-MAX_OFFERS);
    }
    if (update.key === "payment.failed") {
      // Our own words only (the ref, no vendor text): the model reads "yes please" next as "set it
      // up again" (prompt rule 17).
      commitHistory(state, withOurText(state.history, message.text), now);
    }
    // A pick-up's own mark outlives the rolling `recent` (the link lives 7 days): a redelivery
    // after 50 other messages must not call getTrackLink again and kill the texted link. An
    // order's payment.failed mark likewise, for a day. Old marks go in the same write.
    const sentMark =
      wanted !== undefined
        ? { key: `track-sent:${input.event.id}`, prefix: "track-sent:", keepMs: TRACK_SENT_MS }
        : perOrder !== undefined
          ? {
              key: `${perOrder}${input.event.refId}`,
              prefix: perOrder,
              keepMs: ONCE_PER_ORDER_MS,
            }
          : update.key === "order.ready_pickup"
            ? {
                key: `ready-sent:${input.event.id}`,
                prefix: "ready-sent:",
                keepMs: READY_SENT_MS,
              }
            : undefined;
    const stale =
      sentMark === undefined
        ? []
        : [...(await this.ctx.storage.list<number>({ prefix: sentMark.prefix }))]
            .filter(([, at]) => at < now - sentMark.keepMs)
            .map(([key]) => key);
    // One write (no await between): the event marked and its kept link gone together.
    const stored = [
      this.ctx.storage.put("state", state),
      this.ctx.storage.delete([linkKey, ...stale]),
      ...(sentMark === undefined ? [] : [this.ctx.storage.put(sentMark.key, now)]),
    ];
    await Promise.all(stored);
    await this.ctx.storage.setAlarm(Date.now() + RETAIN_MS);
    return "sent";
  }

  /**
   * An opt-out while an offer waits for its answer: Telnyx's one reply told the customer that any
   * order waiting for it is cancelled (D-060, D-111), so each such order is, by the same call as a
   * typed answer and under this event's key; nothing is texted, and `order.cancelled` is marked as
   * told. Offers texted after the opt-out are not answered by it, nor is one whose own text Telnyx
   * refused (messaging-gateway publishes that refusal as an opt-out, with the text's correlation
   * id): that customer never read it. A summary or cancel offer still waiting is withdrawn.
   * order-booking or user-service failing throws, with what was done kept: the event is retried.
   */
  private async cancelOffers(input: OptedOutInput): Promise<OptedOutResult> {
    const state = await this.ctx.storage.get<ConversationState>("state");
    const phone = await this.ctx.storage.get<string>("phone");
    const orders = servicesFrom(this.env).orders;
    if (state === undefined || phone === undefined) return "nothing_open";
    const now = Date.now();
    const at = Date.parse(input.occurredAt);
    dropOverdue(state, now);
    delete state.pending;
    delete state.pendingCancel;
    let result: OptedOutResult = "nothing_open";
    try {
      for (const offer of [...(state.offers ?? [])]) {
        if (offer.answered !== undefined || offer.sentAt > at || orders === undefined) continue;
        if (offer.correlationId === input.correlationId) continue;
        if (!(await this.stillHeldBy(phone, offer.userId, input.correlationId))) {
          closeOffer(state, offer.refId);
          continue;
        }
        const key = `ao-ev-${input.eventId}`;
        const out = await choose(orders, state, offer, "cancel", key, input.correlationId, now);
        if (out !== "over") result = "cancelled";
      }
    } finally {
      await this.ctx.storage.put("state", state);
    }
    return result;
  }

  /**
   * Where an order waits for pickup (D-250): the store's address and time zone, from the location
   * its summary was made for. None known (an order this conversation did not make), or one
   * vendor-service does not find: nothing can be texted, and ops is told which order, since its
   * customer has no code. vendor-service's other failures throw (the event is retried).
   */
  private async pickupPlace(event: UpdateEvent, locationId: string | undefined) {
    const meta = { correlationId: event.correlationId };
    const place =
      locationId === undefined
        ? undefined
        : await servicesFrom(this.env)
            .vendor?.getPickupLocation({ locationId }, meta)
            .catch((error: unknown) => {
              if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
              throw error;
            });
    const zone = place === undefined ? undefined : zoneOf(place.address.province);
    if (place === undefined || zone === undefined) {
      this.logger(event.correlationId).error("pickup_ready_no_address", { orderId: event.refId });
      return undefined;
    }
    return { address: pickupAddress(place.address), zone };
  }

  /**
   * The number may have changed hands (D-135 item 3): it must still be that person's, and open.
   * user-service unbound: nobody can be checked, so no one is texted. Its failures throw (retried).
   */
  private async stillHeldBy(phone: string, userId: string, correlationId: string) {
    const user = servicesFrom(this.env).user;
    if (user === undefined) return false;
    const holder = await user
      .getByPhone({ phoneE164: phone }, { correlationId })
      .catch((error: unknown) => {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
        throw error;
      });
    return holder?.userId === userId && holder.status !== "closed";
  }

  /**
   * One PIN notice. `pin.locked`: a `pin_reset` link from auth-security (none made: nothing is
   * texted), its URL stored nowhere; a retry after a failed send texts a fresh token of the same
   * link under a key of its own (`linkKeyBase`), the earlier URL then dead.
   * `pin.reset`: the cap and its end in the customer's own time (their default address's
   * province); no address, no end in the future, no cap, or a hold longer than the cap
   * (`capOnly`): nothing to send.
   */
  private async tell(input: NoticeInput): Promise<NoticeResult> {
    const { event } = input;
    const state = await this.ctx.storage.get<ConversationState>("state");
    const phone = await this.ctx.storage.get<string>("phone");
    if (state === undefined || phone === undefined) return "no_number";
    const mark = `ev:${event.id}`;
    if (state.recent.includes(mark)) return "duplicate";
    const now = Date.now();
    if (!(await this.stillHeldBy(phone, event.userId, event.correlationId))) return "not_owner";
    let message: Outgoing;
    let keyBase = `ao-ev-${event.id}`;
    if (event.type === "pin.locked") {
      const link = await this.resetLink(event, now);
      if (link === undefined) return "no_link";
      message = fromTemplate("pin.locked", state.locale, {
        resetUrl: link.url,
        expiresMinutes: expiresMinutes(link.expiresAt, now),
      });
      keyBase = await linkKeyBase(event.id, link.url);
    } else {
      const until = event.data["spendHoldUntil"] as string | undefined;
      if (!capOnly(event.occurredAt, until)) {
        // A SIM change's block first: the text would call it a limit (docs/PENDING.md).
        this.logger(event.correlationId).info("reset_hold_not_told", { reason: "not_cap_only" });
        return "nothing_to_send";
      }
      const zone = await this.zoneFor(event.userId, event.correlationId);
      const vars = resetHoldVars(until, zone, state.locale, now, RESET_CAP_CENTS);
      if (vars === undefined) return "nothing_to_send";
      message = fromTemplate("pin.reset_hold", state.locale, vars);
    }
    await this.send(phone, event.correlationId, [message], keyBase, state.locale);
    // Not added to the model's history: the model needs none of it, and a link never goes there.
    state.seq += 1;
    state.recent = [...state.recent, mark].slice(-RECENT_IDS);
    await this.ctx.storage.put("state", state);
    await this.ctx.storage.setAlarm(Date.now() + RETAIN_MS);
    return "sent";
  }

  /**
   * `onboarding.vault_offer` (D-158 item 1, D-091 item 3): only while nothing waits for a yes and no
   * person has the conversation (a handoff), to the person still holding this number, just verified
   * (step VERIFIED), and only once user-service has moved them to
   * VAULT_OFFERED (so the step and the text go together; refused today, step 8). The text joins the
   * model's history (our own words), so a "yes" next is read as "show my Vault" (prompt rule 18).
   */
  private async offer(event: VerifiedEvent): Promise<OfferResult> {
    const state = await this.ctx.storage.get<ConversationState>("state");
    const phone = await this.ctx.storage.get<string>("phone");
    if (state === undefined || phone === undefined) return "no_number";
    if (this.env.VAULT_ENABLED !== "true") return "not_offered";
    const mark = `ev:${event.id}`;
    if (state.recent.includes(mark)) return "duplicate";
    if (state.pending !== undefined || state.pendingCancel !== undefined || state.handoff) {
      return "busy";
    }
    const user = servicesFrom(this.env).user;
    if (user === undefined) return "not_offered";
    // The number's holder is still this person, just verified: VERIFIED is the step the offer
    // follows (§10), so a replayed or late event offers nothing to someone already past it.
    const holder = await user
      .getByPhone({ phoneE164: phone }, { correlationId: event.correlationId })
      .catch((error: unknown) => {
        if (error instanceof RpcError && error.code === "NOT_FOUND") return undefined;
        throw error;
      });
    if (holder?.userId !== event.userId || holder.status === "closed") return "not_owner";
    // This event's own retry after the step moved (a send or a write failed): the step is then
    // VAULT_OFFERED, set by this event, and the same-key call below answers as the first did.
    const resuming =
      holder.onboardingStep === "VAULT_OFFERED" &&
      (await this.ctx.storage.get<string>("vault-offer")) === event.id;
    if (
      holder.verifiedAt === undefined ||
      holder.status !== "active" ||
      (holder.onboardingStep !== "VERIFIED" && !resuming)
    ) {
      return "not_offered";
    }
    // Noted before the step moves, and cleared with the event's mark once the text has gone.
    await this.ctx.storage.put("vault-offer", event.id);
    try {
      await user.setOnboardingStep(
        {
          userId: event.userId,
          step: "VAULT_OFFERED",
          idempotencyKey: `ao-ev-${event.id}:vault_offered`,
        },
        { correlationId: event.correlationId },
      );
    } catch (error) {
      if (error instanceof RpcError && error.code === "INVALID_TRANSITION") {
        await this.ctx.storage.delete("vault-offer");
        return "not_offered";
      }
      throw error;
    }
    const message = fromTemplate("onboarding.vault_offer", state.locale, {});
    await this.send(phone, event.correlationId, [message], `ao-ev-${event.id}`, state.locale);
    commitHistory(state, withOurText(state.history, message.text), Date.now());
    state.seq += 1;
    state.recent = [...state.recent, mark].slice(-RECENT_IDS);
    // One write (no await between): the event marked and its offer note gone together.
    await Promise.all([
      this.ctx.storage.put("state", state),
      this.ctx.storage.delete("vault-offer"),
    ]);
    await this.ctx.storage.setAlarm(Date.now() + RETAIN_MS);
    return "sent";
  }

  /**
   * auth-security's `pin_reset` link for a locked PIN, stored nowhere (link tokens are hashed at
   * rest, docs/SECURITY.md): a retry asks again with the same key and gets the same link with a
   * fresh token and its first expiry (`linkKeyBase`). Undefined when auth-security makes none now
   * (`resetLinkRefusal`: logged with the code only, never the URL), is not bound, or the link has
   * under a minute left. Any other failure throws and the queue retries the event.
   */
  private async resetLink(
    event: NoticeEvent,
    now: number,
  ): Promise<{ url: string; expiresAt: string } | undefined> {
    const log = this.logger(event.correlationId);
    const auth = servicesFrom(this.env).auth;
    if (auth === undefined) {
      log.error("reset_link_failed", { code: "unbound" });
      return undefined;
    }
    const out = await auth
      .createSecureLink(
        {
          purpose: "pin_reset",
          userId: event.userId,
          idempotencyKey: `ao-ev-${event.id}:pin_reset`,
        },
        { correlationId: event.correlationId },
      )
      .catch((error: unknown) => {
        const code = error instanceof RpcError ? error.code : "unknown";
        const level = resetLinkRefusal(code);
        log[level ?? "warn"]("reset_link_failed", { code });
        if (level !== undefined) return undefined;
        throw error;
      });
    if (out === undefined) return undefined;
    if (!linkUsable(out.expiresAt, now)) {
      log.warn("reset_link_expired");
      return undefined;
    }
    return { url: out.url, expiresAt: out.expiresAt };
  }

  /** The customer's time zone: their default (or first) address's province; none: undefined. */
  private async zoneFor(userId: string, correlationId: string): Promise<string | undefined> {
    const user = servicesFrom(this.env).user;
    if (user === undefined) return undefined;
    const page = await user.listAddresses({ userId, page: { limit: 50 } }, { correlationId });
    const home = page.items.find((a) => a.isDefault) ?? page.items[0];
    return home === undefined ? undefined : zoneOf(home.address.province);
  }

  /**
   * The secure link an update carries (src/updates.ts `linkWanted`): our `track` link for a pick-up
   * (D-153) or a pro on the way (D-188) from `getTrackLink`, or a booking's final-price page or
   * difference's pay link from `getFinalQuoteLink` (D-184). Undefined on NOT_FOUND (not this
   * person's, or nothing to answer or pay now), a link of the other purpose, or ORDER_BOOKING
   * unbound: then the text goes without it (a pro on the way) or not at all, never with another
   * URL; other failures throw (the event is retried). A same-key call makes a new token and kills
   * the earlier URL (order-booking's CLAUDE.md, D-187), so the link is kept here until the event is
   * marked sent: a retry after a failed send texts the same link, whose idempotency key makes a
   * repeat a no-op at the gateway. Kept only until then (and erased with everything else, §22);
   * never logged.
   */
  private async secureLink(
    input: NotifyInput,
    facts: StatusFacts,
    purpose: "track" | "final_price" | "pay_link",
    linkKey: string,
  ): Promise<{ url: string; expiresAt: string } | undefined> {
    // A string: kept by the version before D-188 (a pick-up's link, no expiry kept).
    const kept = await this.ctx.storage.get<string | { url: string; expiresAt: string }>(linkKey);
    if (typeof kept === "string") return { url: kept, expiresAt: "" };
    if (kept !== undefined) return kept;
    const orders = servicesFrom(this.env).orders;
    if (orders === undefined) return undefined;
    const { event } = input;
    const call = {
      refId: event.refId,
      userId: input.ownerId,
      idempotencyKey: linkKeyFor(event, facts),
    };
    const meta = { correlationId: event.correlationId };
    const minted =
      purpose === "track"
        ? orders.getTrackLink(call, meta)
        : orders.getFinalQuoteLink(call, meta).then((out) => {
            if (out.purpose === purpose) return out;
            // Not the link this text is for (the price was answered meanwhile): no text.
            this.logger(event.correlationId).warn("final_link_other_purpose");
            return undefined;
          });
    const out = await minted.catch((error: unknown) => {
      const code = error instanceof RpcError ? error.code : "unknown";
      this.logger(event.correlationId).warn(
        purpose === "track" ? "track_link_failed" : "final_link_failed",
        { code },
      );
      // Not this person's, or nothing to answer or pay now: no link. Anything else is retried by
      // the queue: no text has gone out, so a same-key call only replaces a token nobody holds.
      if (code === "NOT_FOUND") return undefined;
      throw error;
    });
    if (out === undefined) return undefined;
    const link = { url: out.url, expiresAt: out.expiresAt };
    await this.ctx.storage.put(linkKey, link);
    return link;
  }

  /** Each reply as `message.send` to messaging-gateway's inbox, checked against the contract. */
  private async send(
    phoneE164: string,
    correlationId: string,
    outgoing: readonly Outgoing[],
    keyBase: string,
    locale: "en" | "fr",
  ): Promise<void> {
    for (const [index, message] of outgoing.entries()) {
      const envelope = MessageSend.parse({
        id: uuidv7(),
        type: "message.send",
        version: 1,
        occurredAt: new Date().toISOString(),
        correlationId,
        idempotencyKey: sendKeyFor(message, keyBase, index),
        actor: { kind: "agent" },
        data: {
          toE164: phoneE164,
          text: message.text,
          ...(message.buttons === undefined ? {} : { buttons: message.buttons }),
          ...(message.linkButton === undefined ? {} : { linkButton: message.linkButton }),
          locale,
          priority: "normal",
        },
      });
      await this.env.TO_MESSAGING_GATEWAY.send(envelope);
    }
  }
}
